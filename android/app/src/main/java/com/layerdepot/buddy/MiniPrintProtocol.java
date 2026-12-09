package com.layerdepot.buddy;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Objects;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class MiniPrintProtocol implements AutoCloseable {
    public interface Transport extends AutoCloseable {
        // Return zero if the read times out.
        int read(byte[] bytes, int timeoutMs) throws IOException;
        void write(byte[] bytes) throws IOException;
        @Override void close();
    }

    public interface Listener {
        default void onLog(boolean incoming, String line) {}
        default void onProgress(int acknowledged, int total) {}
        default void onPaused(boolean paused) {}
    }

    private static final int FRAME_LIMIT = 95;
    private static final int POLL_TIMEOUT = 250;
    private static final int MAX_RESENDS = 3;
    private static final Pattern MINI_ID = pattern("\\bMACHINE_TYPE:(?:Prusa[\\s-]+)?MINI(?:\\+|[\\s-]PLUS)?(?:\\s|$)");
    private static final Pattern FIRMWARE = pattern("\\bFIRMWARE_NAME:");
    private static final Pattern ACK = pattern("^ok(?:\\s|$)");
    private static final Pattern ADVANCED_ACK = pattern("^ok\\s+N\\s*(\\d+)\\b");
    private static final Pattern KEEPALIVE = pattern("^(?:echo:\\s*)?(?:busy:|wait$)");
    private static final Pattern RESEND = pattern("^(?:resend:\\s*|rs\\s+)N?\\s*(\\d+)\\b");
    private static final Pattern LINE_ERROR = pattern("^error:.*(?:line number is not last line number|checksum mismatch|no checksum).*last line:");
    private static final Pattern PRINT_ERROR = pattern("^(?:error:|echo:\\s*(?:unknown command|line too long))");
    private static final Pattern HOST_ACTION = pattern("^(?:echo:\\s*)?//\\s*action:(pause|paused|resume|resumed|cancel)\\b");
    private static final Pattern LONG_COMMAND = pattern("^(?:G *(?:4|28|29)|M *(?:0|1|109|190|303|400|600|601))(?=\\D|$)");
    private static final String INPUT_SHAPER_FEATURE = "M *862\\.6[ \\t]*P[ \\t]*\"Input Shaper\"";
    private static final Pattern INPUT_SHAPER_REQUIREMENT = pattern("^" + INPUT_SHAPER_FEATURE + "$");
    private static final Pattern INPUT_SHAPER_REPORT = pattern("^(?:echo:[ \\t]*)?" + INPUT_SHAPER_FEATURE + "$");
    private static final Pattern NUMBERED_INPUT = Pattern.compile("^(N[+-]?\\d+ *(.*))\\*(\\d+)$");
    private static final Pattern COMMAND = Pattern.compile("^[GMT] *\\d+");
    private static final Pattern RESET_INPUT = Pattern.compile("^M +110(?:\\D|$)");

    private final Transport transport;
    private final Listener listener;
    private final ReentrantLock operation = new ReentrantLock();
    private final Object writerLock = new Object();
    private final int commandTimeout;
    private final int longTimeout;
    private final int handshakeTimeout;
    private final byte[] incoming = new byte[512];
    private final ByteArrayOutputStream reply = new ByteArrayOutputStream();
    private int cursor;
    private int limit;
    private volatile boolean closed;
    private volatile boolean stopping;
    private String firmware;
    private boolean printing;
    private boolean paused;

    public MiniPrintProtocol(Transport transport, Listener listener) {
        this(transport, listener, 30_000, 180_000, 8_000);
    }

    MiniPrintProtocol(Transport transport, Listener listener, int commandTimeout, int longTimeout, int handshakeTimeout) {
        this.transport = Objects.requireNonNull(transport);
        this.listener = Objects.requireNonNull(listener);
        this.commandTimeout = commandTimeout;
        this.longTimeout = longTimeout;
        this.handshakeTimeout = handshakeTimeout;
    }

    public String identify() throws IOException {
        enter();
        try {
            Response result = exchange("M115", -1, handshakeTimeout, FIRMWARE, false);
            if (!MINI_ID.matcher(result.matchedLine).find()) throw new IOException("The USB device did not identify as a Prusa MINI or MINI+.");
            firmware = result.matchedLine;
            return firmware;
        } catch (IOException error) {
            close();
            throw error;
        } finally {
            operation.unlock();
        }
    }

    public static int validate(String gcode) throws IOException {
        return validateJob(gcode).total;
    }

    private static Validation validateJob(String gcode) throws IOException {
        GcodeCursor source = new GcodeCursor(gcode);
        boolean needsInputShaper = false;
        for (Frame line; (line = source.next()) != null;) {
            if (!needsInputShaper && INPUT_SHAPER_REQUIREMENT.matcher(line.command).matches()) needsInputShaper = true;
        }
        if (source.number == 0) throw new IOException("This job has no G-code commands.");
        return new Validation(source.number, needsInputShaper);
    }

    public void print(String gcode) throws IOException {
        enter();
        try {
            checkOpen();
            if (firmware == null) throw new IOException("Identify a Prusa MINI over USB first.");
            Validation validation = validateJob(gcode);
            if (validation.needsInputShaper) verifyInputShaper();
            int total = validation.total;
            printing = true;
            exchange(frame("M110 N0", 0, 0), 0, commandTimeout, null, false);
            listener.onProgress(0, total);
            GcodeCursor source = new GcodeCursor(gcode);
            for (Frame line; (line = source.next()) != null;) {
                sendNumbered(line);
                listener.onProgress(line.number, total);
            }
            sendNumbered(new Frame("M400", total + 1, 0));
        } catch (IOException error) {
            if (printing) close();
            throw error;
        } finally {
            printing = false;
            try { setPaused(false); }
            finally { operation.unlock(); }
        }
    }

    public void emergencyStop() throws IOException {
        synchronized (writerLock) {
            if (closed) throw new IOException("USB is disconnected. Use the printer's controls to stop it.");
            stopping = true;
            try {
                // Finish any partially delivered line before sending the raw emergency command.
                transport.write("\nM112\n".getBytes(StandardCharsets.UTF_8));
                listener.onLog(false, "M112");
            } finally {
                closeLocked();
            }
        }
    }

    @Override public void close() {
        synchronized (writerLock) {
            closeLocked();
        }
    }

    private void closeLocked() {
        if (!closed) {
            closed = true;
            transport.close();
        }
    }

    private void enter() throws IOException {
        if (operation.isHeldByCurrentThread() || !operation.tryLock()) throw new IOException("The USB connection is busy.");
    }

    private void checkOpen() throws IOException {
        if (stopping) throw new IOException("Emergency stop requested.");
        if (closed) throw new IOException("The USB connection was closed.");
    }

    private void verifyInputShaper() throws IOException {
        try {
            exchange("M862.6 Q", -1, handshakeTimeout, INPUT_SHAPER_REPORT, false);
        } catch (IOException error) {
            if (stopping || closed) throw error;
            // An acknowledgment may still arrive after a timeout. Reconnect before sending another job.
            close();
            throw new IOException("The printer did not confirm Input Shaper support. "
                + "Slice with the Standard Prusa MINI profile or update the printer firmware.", error);
        }
    }

    private void sendNumbered(Frame line) throws IOException {
        int timeout = LONG_COMMAND.matcher(line.command).find() ? longTimeout : commandTimeout;
        for (int retry = 0; retry <= MAX_RESENDS; retry++) {
            awaitResume();
            Response response = exchange(line.wire, line.number, timeout, null, true);
            if (response.resend < 0) return;
            if (response.resend != line.number) {
                throw new IOException("Printer requested line " + response.resend + " while receiving line " + line.number
                    + ". Streaming stopped to avoid replaying moves.");
            }
            if (retry == MAX_RESENDS) throw new IOException("Printer repeatedly rejected line " + line.number + ".");
            // Buddy can append a bare ok to a resend request. Identify the reply
            // to an unnumbered M115 before retrying the rejected numbered frame.
            awaitResume();
            exchange("M115", -1, handshakeTimeout, FIRMWARE, false);
        }
    }

    private void awaitResume() throws IOException {
        for (String line; (line = bufferedLine()) != null;) consumeHostEvent(line);
        while (paused) {
            String line = readLine(deadline(POLL_TIMEOUT));
            if (line != null) consumeHostEvent(line);
        }
    }

    private Response exchange(String wire, int number, int timeout, Pattern expectedResponse, boolean canResend) throws IOException {
        synchronized (writerLock) {
            checkOpen();
            transport.write((wire + "\n").getBytes(StandardCharsets.UTF_8));
        }
        listener.onLog(false, wire);
        long expiry = deadline(timeout);
        boolean featureQuery = expectedResponse == INPUT_SHAPER_REPORT;
        String detected = null;
        for (;;) {
            String line = readLine(paused ? deadline(POLL_TIMEOUT) : expiry);
            if (line == null) {
                if (paused) continue;
                throw new IOException("Printer did not acknowledge " + (number < 0 ? wire : "line " + number) + ".");
            }
            if (consumeHostEvent(line)) {
                expiry = deadline(timeout);
                continue;
            }
            if (expectedResponse != null && expectedResponse.matcher(line).find()) detected = line;
            if (KEEPALIVE.matcher(line).find()) {
                if (!featureQuery) expiry = deadline(timeout);
                continue;
            }
            Matcher resend = RESEND.matcher(line);
            if (resend.find()) {
                if (!canResend) throw new IOException("Printer returned " + line);
                return new Response(null, parseNumber(resend.group(1), "Invalid resend line number."));
            }
            if (PRINT_ERROR.matcher(line).find() && !(canResend && LINE_ERROR.matcher(line).find())) {
                throw new IOException("Printer reported " + line);
            }
            if (!ACK.matcher(line).find() || (expectedResponse != null && detected == null)) continue;
            Matcher advanced = ADVANCED_ACK.matcher(line);
            if (number >= 0 && advanced.find() && parseNumber(advanced.group(1), "Invalid acknowledgment number.") != number) continue;
            return new Response(detected, -1);
        }
    }

    private boolean consumeHostEvent(String line) throws IOException {
        if (firmware != null && line.equalsIgnoreCase("start")) throw new IOException("The printer restarted. USB streaming stopped.");
        if (!printing) return false;
        Matcher action = HOST_ACTION.matcher(line);
        if (!action.find()) return false;
        switch (action.group(1).toLowerCase(Locale.ROOT)) {
            case "cancel": throw new IOException("The printer canceled the serial print.");
            case "pause":
            case "paused": setPaused(true); break;
            default: setPaused(false);
        }
        return true;
    }

    private void setPaused(boolean value) {
        if (paused == value) return;
        paused = value;
        listener.onPaused(value);
    }

    private String readLine(long expiry) throws IOException {
        for (;;) {
            checkOpen();
            String line = bufferedLine();
            if (line != null) return line;
            long remaining = expiry - System.nanoTime();
            if (remaining <= 0) return null;
            cursor = 0;
            int timeout = (int) Math.max(1, Math.min(POLL_TIMEOUT, TimeUnit.NANOSECONDS.toMillis(remaining)));
            try { limit = transport.read(incoming, timeout); }
            catch (IOException error) { checkOpen(); throw error; }
            checkOpen();
            if (limit < 0) throw new IOException("The printer's USB connection was lost.");
        }
    }

    private String bufferedLine() throws IOException {
        while (cursor < limit) {
            int value = incoming[cursor++] & 0xff;
            if (value == '\n' || value == '\r') {
                String line = new String(reply.toByteArray(), StandardCharsets.UTF_8).trim();
                reply.reset();
                if (!line.isEmpty()) {
                    listener.onLog(true, line);
                    return line;
                }
            } else {
                if (reply.size() == 16_384) throw new IOException("Printer returned an oversized serial message.");
                reply.write(value);
            }
        }
        return null;
    }

    private static int parseNumber(String text, String error) throws IOException {
        try { return Integer.parseInt(text); }
        catch (NumberFormatException invalid) { throw new IOException(error, invalid); }
    }

    private static long deadline(int timeout) {
        return System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeout);
    }

    private static Pattern pattern(String text) {
        return Pattern.compile(text, Pattern.CASE_INSENSITIVE);
    }

    private static int checksum(byte[] bytes) {
        int result = 0;
        for (byte value : bytes) result ^= value & 0xff;
        return result;
    }

    private static String frame(String command, int number, int sourceLine) throws IOException {
        String payload = "N" + number + " " + command;
        byte[] bytes = payload.getBytes(StandardCharsets.UTF_8);
        String suffix = "*" + checksum(bytes);
        if (bytes.length + suffix.length() > FRAME_LIMIT) {
            throw new IOException("G-code line " + sourceLine + " exceeds the MINI's " + FRAME_LIMIT + "-byte serial frame limit.");
        }
        return payload + suffix;
    }

    private static final class Response {
        final String matchedLine;
        final int resend;

        Response(String matchedLine, int resend) { this.matchedLine = matchedLine; this.resend = resend; }
    }

    private static final class Validation {
        final int total;
        final boolean needsInputShaper;

        Validation(int total, boolean needsInputShaper) {
            this.total = total;
            this.needsInputShaper = needsInputShaper;
        }
    }

    private static final class Frame {
        final String command;
        final String wire;
        final int number;

        Frame(String command, int number, int sourceLine) throws IOException {
            this.command = command;
            this.number = number;
            this.wire = frame(command, number, sourceLine);
        }
    }

    private static final class GcodeCursor {
        private final String gcode;
        private int offset;
        private int sourceLine;
        int number;

        GcodeCursor(String gcode) throws IOException {
            if (gcode == null) throw new IOException("Use a plain-text G-code file.");
            this.gcode = gcode;
            if (gcode.startsWith("\ufeff")) offset = 1;
        }

        Frame next() throws IOException {
            while (offset < gcode.length()) {
                int start = offset;
                int end = start;
                boolean comment = false;
                while (offset < gcode.length()) {
                    char value = gcode.charAt(offset++);
                    if (value == '\n' || value == '\r') {
                        if (value == '\r' && offset < gcode.length() && gcode.charAt(offset) == '\n') offset++;
                        break;
                    }
                    if (value == ';') comment = true;
                    if (!comment) end = offset;
                }
                sourceLine++;
                String command = cleanCommand(start, end);
                if (!command.isEmpty()) return new Frame(command, ++number, sourceLine);
            }
            return null;
        }

        private String cleanCommand(int start, int end) throws IOException {
            while (start < end && blank(gcode.charAt(start))) start++;
            while (end > start && blank(gcode.charAt(end - 1))) end--;
            if (start == end) return "";
            String raw = gcode.substring(start, end);
            Matcher numbered = NUMBERED_INPUT.matcher(raw);
            if (numbered.matches()) {
                String checksumError = "G-code line " + sourceLine + " has an invalid checksum.";
                int supplied = parseNumber(numbered.group(3), checksumError);
                if (checksum(numbered.group(1).getBytes(StandardCharsets.UTF_8)) != supplied) throw new IOException(checksumError);
                raw = numbered.group(2);
            }
            StringBuilder command = new StringBuilder(raw.length());
            boolean quoted = false;
            int comments = 0;
            for (int index = 0; index < raw.length(); index++) {
                char value = raw.charAt(index);
                if (!quoted && value == '(') comments++;
                else if (!quoted && value == ')' && comments > 0) comments--;
                else if (comments == 0) {
                    if (value == '"') quoted = !quoted;
                    if (value == '*' || value == '\\' || (value < ' ' && value != '\t') || value == 0x7f) throw invalidCommand();
                    command.append(value);
                }
            }
            if (comments != 0 || quoted) throw invalidCommand();
            String text = command.toString().trim();
            if (text.isEmpty()) return text;
            if (!COMMAND.matcher(text).find()) throw invalidCommand();
            if (text.contains("M110") || RESET_INPUT.matcher(text).find()) {
                throw new IOException("G-code line " + sourceLine + " contains an M110 line-number reset.");
            }
            return text;
        }

        private boolean blank(char value) {
            return value == ' ' || value == '\t';
        }

        private IOException invalidCommand() {
            return new IOException("G-code line " + sourceLine + " is not a supported plain-text command.");
        }
    }
}
