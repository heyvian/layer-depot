package com.layerdepot.buddy;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BiConsumer;
import org.junit.Test;

public final class MiniPrintProtocolTest {
    private static final String MINI = "FIRMWARE_NAME:Prusa-Firmware-Buddy 6.1.3 MACHINE_TYPE:Prusa-MINI";

    @Test public void validatesChecksumsCommentsAndByteLengthBeforeStreaming() throws IOException {
        String original = "N24 G1 X3 Y4";
        assertEquals(3, MiniPrintProtocol.validate("\ufeff; Thumbnail data\r\nG28\r" + original + "*" + checksum(original)
            + "\n(note)\nM117 \"Tête (sample)\""));
        assertEquals(20_000, MiniPrintProtocol.validate("G1 X15 Z0.2\n".repeat(20_000)));
        assertTrue(assertThrows(IOException.class, () -> MiniPrintProtocol.validate("G28\n" + original + "*999")).getMessage().contains("invalid checksum"));
        assertTrue(assertThrows(IOException.class, () -> MiniPrintProtocol.validate("M117 " + "é".repeat(50))).getMessage().contains("95-byte"));
        assertTrue(assertThrows(IOException.class, () -> MiniPrintProtocol.validate("\0G28")).getMessage().contains("plain-text"));
        assertTrue(assertThrows(IOException.class, () -> MiniPrintProtocol.validate("M110 N5")).getMessage().contains("reset"));
    }

    @Test public void identifiesBeforeMotionAndRefusesOtherPrinterModels() {
        FakeTransport transport = new FakeTransport((line, fake) -> fake.reply("ok\nFIRMWARE_NAME:Buddy MACHINE_TYPE:Prusa-MK4\nok\n"));
        MiniPrintProtocol printer = protocol(transport);
        assertThrows(IOException.class, () -> printer.print("G28"));
        assertTrue(transport.sent.isEmpty());
        assertTrue(assertThrows(IOException.class, printer::identify).getMessage().contains("did not identify"));
        assertEquals(List.of("M115"), transport.sent);
        assertTrue(transport.closed);
    }

    @Test public void queriesInputShaperBeforeSendingAnyNumberedCommands() throws IOException {
        String numbered = "N17 M862.6 p\"iNpUt sHaPeR\"";
        String job = numbered + "*" + checksum(numbered) + " ; requires Input Shaper\r\nG28";
        for (String feature : List.of("Input shaper", "Input Shaper")) {
            FakeTransport transport = new FakeTransport((line, fake) -> {
                if (line.equals("M862.6 Q")) fake.reply("echo:  M862.6 P\"" + feature + "\"\r\nok\r\n");
                else fake.ack(line);
            });
            try (MiniPrintProtocol printer = protocol(transport)) {
                printer.identify();
                assertThrows(IOException.class, () -> printer.print(job + "\nnot G-code"));
                assertEquals(List.of("M115"), transport.sent);
                printer.print(job);
                assertEquals(List.of("M115", "M862.6 Q"), transport.sent.subList(0, 2));
                assertTrue(transport.sent.get(2).startsWith("N0 M110 N0*"));
                assertTrue(transport.sent.get(3).startsWith("N1 M862.6 p\"iNpUt sHaPeR\"*"));
                assertTrue(transport.sent.get(4).startsWith("N2 G28*"));
                assertTrue(transport.sent.get(5).startsWith("N3 M400*"));
            }
        }
    }

    @Test public void requiresBothTheExactInputShaperReportAndAnAcknowledgment() throws IOException {
        for (String reply : List.of(
            "ok\n",
            "echo:Unknown command: \"M862.6 Q\"\nok\n",
            "echo:  M862.6 P\"Input Shaper Disabled\"\nok\n",
            "ok\necho:  M862.6 P\"Input Shaper\"\n"
        )) {
            FakeTransport transport = new FakeTransport((line, fake) -> {
                if (line.equals("M862.6 Q")) fake.reply(reply);
                else fake.ack(line);
            });
            try (MiniPrintProtocol printer = new MiniPrintProtocol(transport, new MiniPrintProtocol.Listener() {}, 1000, 1000, 80)) {
                printer.identify();
                String error = assertThrows(IOException.class, () -> printer.print("M862.6 P\"Input Shaper\"\nG28")).getMessage();
                assertTrue(error.contains("Standard Prusa MINI profile"));
                assertTrue(error.contains("update the printer firmware"));
                assertEquals(List.of("M115", "M862.6 Q"), transport.sent);
                assertTrue(transport.closed);
            }
        }
    }

    @Test public void standardJobsIgnoreInputShaperMentionsAndDifferentFeatures() throws IOException {
        FakeTransport transport = new FakeTransport((line, fake) -> fake.ack(line));
        try (MiniPrintProtocol printer = protocol(transport)) {
            printer.identify();
            printer.print("; M862.6 P\"Input Shaper\"\n(M862.6 P\"Input Shaper\")\n"
                + "M862.6 P\"Input Shaper Disabled\"\nM862.60 P\"Input Shaper\"\nG28");
            assertTrue(transport.sent.get(1).startsWith("N0 M110 N0*"));
            assertFalse(transport.sent.contains("M862.6 Q"));
        }
    }

    @Test public void acknowledgesOneNumberedCommandAtATimeAndDrainsMotion() throws Exception {
        CountDownLatch planner = new CountDownLatch(1);
        FakeTransport transport = new FakeTransport((line, fake) -> {
            if (line.startsWith("N1 ")) {
                fake.reply("echo:busy: processing\r\nok N18 P5 B2\no");
                fake.reply("k N1 P5 B2\r\n");
            } else if (line.contains("M400")) {
                planner.countDown();
            } else fake.ack(line);
        });
        List<String> progress = new ArrayList<>();
        MiniPrintProtocol printer = new MiniPrintProtocol(transport, new MiniPrintProtocol.Listener() {
            @Override public void onProgress(int acknowledged, int total) { progress.add(acknowledged + "/" + total); }
        });
        assertEquals(MINI, printer.identify());
        assertThrows(IOException.class, () -> printer.print("G28\nnot G-code"));
        assertEquals(List.of("M115"), transport.sent);
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try {
            Future<?> printed = executor.submit(() -> { printer.print("G28\nG1 X12 Y10"); return null; });
            assertTrue(planner.await(2, TimeUnit.SECONDS));
            assertFalse(printed.isDone());
            assertEquals(List.of("0/2", "1/2", "2/2"), progress);
            assertTrue(transport.sent.get(1).startsWith("N0 M110 N0*"));
            assertTrue(transport.sent.get(4).startsWith("N3 M400*"));
            for (String line : transport.sent.subList(1, 5)) {
                int delimiter = line.lastIndexOf('*');
                assertEquals(checksum(line.substring(0, delimiter)), Integer.parseInt(line.substring(delimiter + 1)));
            }
            transport.reply("ok N3\n");
            printed.get(2, TimeUnit.SECONDS);
            assertFalse(transport.closed);
        } finally {
            printer.close();
            executor.shutdownNow();
        }
    }

    @Test public void retriesOnlyTheCurrentExplicitlyRejectedFrame() throws IOException {
        AtomicInteger attempts = new AtomicInteger();
        AtomicInteger handshakes = new AtomicInteger();
        FakeTransport transport = new FakeTransport((line, fake) -> {
            if (line.startsWith("N1 ") && attempts.incrementAndGet() == 1) {
                fake.reply("Error:checksum mismatch, Last Line: 0\r\nResend: 1\n");
            } else if (line.equals("M115") && handshakes.incrementAndGet() == 2) {
                fake.reply("ok\n");
                fake.ack(line);
            } else fake.ack(line);
        });
        try (MiniPrintProtocol printer = protocol(transport)) {
            printer.identify();
            printer.print("G28");
            assertEquals(2, attempts.get());
            assertEquals(2, handshakes.get());
            assertEquals(transport.sent.get(2), transport.sent.get(4));
        }
        FakeTransport unsafe = new FakeTransport((line, fake) -> {
            if (line.startsWith("N2 ")) fake.reply("Resend: 1\nok\n");
            else fake.ack(line);
        });
        MiniPrintProtocol printer = protocol(unsafe);
        printer.identify();
        assertTrue(assertThrows(IOException.class, () -> printer.print("G28\nG1 X10")).getMessage().contains("avoid replaying"));
        assertTrue(unsafe.closed);
        assertEquals(4, unsafe.sent.size());
    }

    @Test public void neverRetriesAnUnacknowledgedMoveWithoutExplicitResend() throws IOException {
        FakeTransport transport = new FakeTransport((line, fake) -> { if (!line.startsWith("N1 ")) fake.ack(line); });
        MiniPrintProtocol printer = new MiniPrintProtocol(transport, new MiniPrintProtocol.Listener() {}, 80, 80, 1000);
        printer.identify();
        assertTrue(assertThrows(IOException.class, () -> printer.print("G1 X10")).getMessage().contains("did not acknowledge line 1"));
        assertEquals(3, transport.sent.size());
        assertTrue(transport.closed);
    }

    @Test public void honorsDisplayPauseResumeAndCancel() throws Exception {
        CountDownLatch paused = new CountDownLatch(1);
        CountDownLatch moved = new CountDownLatch(1);
        FakeTransport transport = new FakeTransport((line, fake) -> {
            if (line.startsWith("N1 ")) fake.reply("ok\r\n// action:pause\r\n");
            else if (line.startsWith("N2 ")) moved.countDown();
            else fake.ack(line);
        });
        MiniPrintProtocol printer = new MiniPrintProtocol(transport, new MiniPrintProtocol.Listener() {
            @Override public void onPaused(boolean value) { if (value) paused.countDown(); }
        });
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try {
            printer.identify();
            Future<IOException> printing = executor.submit(() -> assertThrows(IOException.class, () -> printer.print("G28\nG1 X1\nG1 X2")));
            assertTrue(paused.await(2, TimeUnit.SECONDS));
            assertEquals(3, transport.sent.size());
            transport.reply("// action:resume\n");
            assertTrue(moved.await(2, TimeUnit.SECONDS));
            transport.reply("// action:cancel\n");
            assertTrue(printing.get(2, TimeUnit.SECONDS).getMessage().contains("printer canceled"));
            assertEquals(4, transport.sent.size());
            assertTrue(transport.closed);
        } finally {
            printer.close();
            executor.shutdownNow();
        }
    }

    @Test public void emergencyStopsWhileACommandIsPending() throws Exception {
        CountDownLatch waiting = new CountDownLatch(1);
        FakeTransport transport = new FakeTransport((line, fake) -> {
            if (line.startsWith("N1 ")) waiting.countDown();
            else if (!line.equals("M112")) fake.ack(line);
        });
        MiniPrintProtocol printer = protocol(transport);
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try {
            printer.identify();
            Future<IOException> printing = executor.submit(() -> assertThrows(IOException.class, () -> printer.print("G28\nG1 X1")));
            assertTrue(waiting.await(2, TimeUnit.SECONDS));
            printer.emergencyStop();
            IOException stopped = printing.get(2, TimeUnit.SECONDS);
            assertNotNull(stopped);
            assertTrue(stopped.getMessage().contains("Emergency stop"));
            assertEquals("M112", transport.sent.get(3));
            assertEquals(4, transport.sent.size());
            assertTrue(transport.closed);
        } finally {
            printer.close();
            executor.shutdownNow();
        }
    }

    private static MiniPrintProtocol protocol(FakeTransport transport) {
        return new MiniPrintProtocol(transport, new MiniPrintProtocol.Listener() {}, 1000, 1000, 1000);
    }

    private static int checksum(String payload) {
        int result = 0;
        for (byte value : payload.getBytes(StandardCharsets.UTF_8)) result ^= value & 0xff;
        return result;
    }

    private static final class FakeTransport implements MiniPrintProtocol.Transport {
        final List<String> sent = Collections.synchronizedList(new ArrayList<>());
        final BlockingQueue<byte[]> replies = new LinkedBlockingQueue<>();
        final BiConsumer<String, FakeTransport> respond;
        volatile boolean closed;

        FakeTransport(BiConsumer<String, FakeTransport> respond) { this.respond = respond; }

        void reply(String text) { replies.add(text.getBytes(StandardCharsets.UTF_8)); }

        void ack(String line) {
            if (line.equals("M115")) reply(MINI + "\r\nCap:EMERGENCY_PARSER:0\r\nok\r\n");
            else reply("ok\r\n");
        }

        @Override public int read(byte[] bytes, int timeoutMs) throws IOException {
            try {
                byte[] next = replies.poll(timeoutMs, TimeUnit.MILLISECONDS);
                if (closed) return -1;
                if (next == null) return 0;
                System.arraycopy(next, 0, bytes, 0, next.length);
                return next.length;
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IOException("Test interrupted", interrupted);
            }
        }

        @Override public void write(byte[] bytes) {
            String line = new String(bytes, StandardCharsets.UTF_8).trim();
            sent.add(line);
            respond.accept(line, this);
        }

        @Override public void close() { closed = true; }
    }
}
