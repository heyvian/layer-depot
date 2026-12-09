package com.layerdepot.buddy;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.Principal;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.Semaphore;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

import javax.net.ssl.KeyManager;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.X509ExtendedKeyManager;
import javax.security.auth.x500.X500Principal;

public final class BuddyServer implements Closeable {
    public static final int MAX_JOB_BYTES = 20 * 1024 * 1024;
    private static final int MAX_HEADER_BYTES = 8192;
    private static final int SOCKET_TIMEOUT_MS = 8000;
    private static final int BASE64_FLAGS = Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING;
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String IDENTITY = "layerdepot.buddy.tls.rsa.v1";
    private static final long DAY_MS = TimeUnit.DAYS.toMillis(1);
    private static final Object IDENTITY_LOCK = new Object();

    public interface Handler {
        JSONObject status() throws Exception;
        void stage(String filename, File stagedFile) throws Exception;
        void remoteStart() throws Exception;
        void remoteStop() throws Exception;
    }

    public static final class Pairing {
        public final String address;
        public final int port;
        public final String code;

        private Pairing(Inet4Address address, int port, String code) {
            this.address = address.getHostAddress();
            this.port = port;
            this.code = code;
        }
    }

    public static final class HttpError extends Exception {
        public final int status;

        public HttpError(int status, String message) {
            super(message);
            this.status = status;
        }
    }

    private final Context context;
    private final Handler handler;
    private volatile Session session;
    private volatile boolean remoteStartAllowed;

    public BuddyServer(Context context, Handler handler) {
        this.context = context.getApplicationContext();
        this.handler = handler;
    }

    public synchronized Pairing start(Inet4Address wifiAddress) throws Exception {
        if (session != null) throw new IllegalStateException("Buddy is already listening.");
        if (wifiAddress == null || !wifiAddress.isSiteLocalAddress()) {
            throw new IllegalArgumentException("Join a Wi-Fi network with a private IPv4 address.");
        }
        NetworkInterface network = NetworkInterface.getByInetAddress(wifiAddress);
        if (network == null) throw new IOException("The Wi-Fi address is no longer available.");

        Identity identity = loadIdentity();
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(new KeyManager[] { identity }, null, null);
        SSLServerSocket listener = (SSLServerSocket) tls.getServerSocketFactory().createServerSocket();
        try {
            ArrayList<String> protocols = new ArrayList<>();
            for (String protocol : listener.getSupportedProtocols()) {
                if (protocol.equals("TLSv1.2") || protocol.equals("TLSv1.3")) protocols.add(protocol);
            }
            if (protocols.isEmpty()) throw new IOException("This Android device does not support TLS 1.2.");
            listener.setEnabledProtocols(protocols.toArray(new String[0]));
            listener.bind(new InetSocketAddress(wifiAddress, 0), 8);

            byte[] random = new byte[32];
            new SecureRandom().nextBytes(random);
            String token = Base64.encodeToString(random, BASE64_FLAGS);
            String host = wifiAddress.getHostAddress();
            int port = listener.getLocalPort();
            JSONObject data = new JSONObject()
                    .put("host", host).put("port", port).put("token", token)
                    .put("fingerprint", fingerprint(identity.certificate));
            String code = "LDB1." + Base64.encodeToString(data.toString().getBytes(StandardCharsets.UTF_8), BASE64_FLAGS);
            int prefix = -1;
            for (InterfaceAddress candidate : network.getInterfaceAddresses()) {
                if (wifiAddress.equals(candidate.getAddress())) prefix = candidate.getNetworkPrefixLength();
            }
            Session current = new Session(listener, wifiAddress, prefix, host + ":" + port, token);
            session = current;
            Thread acceptor = new Thread(() -> accept(current), "buddy-lan-listener");
            acceptor.setDaemon(true);
            acceptor.start();
            return new Pairing(wifiAddress, port, code);
        } catch (Exception error) {
            closeQuietly(listener);
            throw error;
        }
    }

    public void setRemoteStartAllowed(boolean allowed) {
        remoteStartAllowed = allowed;
    }

    @Override public synchronized void close() {
        Session current = session;
        session = null;
        remoteStartAllowed = false;
        if (current == null) return;
        closeQuietly(current.listener);
        for (Socket socket : current.sockets) closeQuietly(socket);
        current.workers.shutdownNow();
    }

    private void accept(Session current) {
        while (!current.listener.isClosed()) {
            try {
                SSLSocket socket = (SSLSocket) current.listener.accept();
                if (!(socket.getInetAddress() instanceof Inet4Address)
                        || !socket.getInetAddress().isSiteLocalAddress()
                        || !sameNetwork(current.address, socket.getInetAddress(), current.prefix)) {
                    closeQuietly(socket);
                    continue;
                }
                current.sockets.add(socket);
                try {
                    current.workers.execute(() -> serve(current, socket));
                } catch (RejectedExecutionException busy) {
                    current.sockets.remove(socket);
                    closeQuietly(socket);
                }
            } catch (IOException closed) {
                break;
            }
        }
    }

    private void serve(Session current, SSLSocket socket) {
        try {
            socket.setSoTimeout(SOCKET_TIMEOUT_MS);
            socket.startHandshake();
            InputStream input = new BufferedInputStream(socket.getInputStream());
            OutputStream output = new BufferedOutputStream(socket.getOutputStream());
            try {
                Request request = readRequest(input);
                verifyRequest(request, current.authority, current.token);
                route(current, request, input, output);
            } catch (HttpError error) {
                writeError(output, error.status, error.getMessage());
            } catch (SocketTimeoutException timeout) {
                writeError(output, 408, "Request timed out.");
            } catch (Exception failure) {
                writeError(output, 500, "Buddy could not complete the request.");
            }
        } catch (IOException disconnected) {
            // Clients may close the connection or reject our new certificate before the request.
        } finally {
            current.sockets.remove(socket);
            closeQuietly(socket);
        }
    }

    private void route(Session current, Request request, InputStream input, OutputStream output) throws Exception {
        if (current != session) throw new HttpError(503, "This Buddy session has ended.");
        switch (request.method + " " + request.path) {
            case "GET /v1/status":
                requireEmpty(request);
                JSONObject state = handler.status()
                        .put("protocol", 1).put("remoteStartAllowed", remoteStartAllowed);
                writeJson(output, 200, state);
                break;
            case "POST /v1/jobs":
                upload(current, request, input);
                writeJson(output, 201, new JSONObject().put("accepted", true));
                break;
            case "POST /v1/start":
                requireEmpty(request);
                if (!remoteStartAllowed) throw new HttpError(403, "Enable remote start on the phone first.");
                handler.remoteStart();
                writeJson(output, 200, new JSONObject().put("accepted", true));
                break;
            case "POST /v1/stop":
                requireEmpty(request);
                handler.remoteStop();
                writeJson(output, 200, new JSONObject().put("accepted", true));
                break;
            default:
                throw new HttpError(404, "Unknown Buddy request.");
        }
    }

    private void upload(Session current, Request request, InputStream input) throws Exception {
        if (request.length == -1) throw new HttpError(411, "Upload requires a Content-Length.");
        if (request.length < 1 || request.length > MAX_JOB_BYTES) {
            throw new HttpError(413, "Choose a G-code file between 1 byte and 20 MiB.");
        }
        String content = request.headers.get("content-type");
        String media = content == null ? "" : content.split(";", 2)[0].trim();
        if (!media.equalsIgnoreCase("application/octet-stream") && !media.equalsIgnoreCase("text/plain")) {
            throw new HttpError(415, "Send a plain-text G-code file.");
        }
        String filename = readJobName(request.headers.get("x-job-name"));
        if (!current.upload.tryAcquire()) throw new HttpError(409, "Another file is uploading.");
        File staged = null;
        try {
            staged = File.createTempFile("buddy-upload-", ".gcode", context.getCacheDir());
            try (OutputStream file = new BufferedOutputStream(new FileOutputStream(staged))) {
                byte[] buffer = new byte[32 * 1024];
                long deadline = deadline(90);
                long remaining = request.length;
                while (remaining > 0) {
                    checkDeadline(deadline);
                    int bytes = input.read(buffer, 0, (int) Math.min(buffer.length, remaining));
                    if (bytes < 0) throw new HttpError(400, "G-code upload ended early.");
                    file.write(buffer, 0, bytes);
                    remaining -= bytes;
                }
            }
            if (current != session) throw new HttpError(503, "This Buddy session has ended.");
            handler.stage(filename, staged);
        } finally {
            if (staged != null) staged.delete();
            current.upload.release();
        }
    }

    private static void requireEmpty(Request request) throws HttpError {
        if (request.length > 0) throw new HttpError(400, "This request does not accept a body.");
    }

    static final class Request {
        final String method;
        final String path;
        final Map<String, String> headers;
        final long length;

        Request(String method, String path, Map<String, String> headers, long length) {
            this.method = method;
            this.path = path;
            this.headers = headers;
            this.length = length;
        }
    }

    static Request readRequest(InputStream input) throws IOException, HttpError {
        long deadline = deadline(12);
        String requestLine = readLine(input, 512, deadline);
        String[] parts = requestLine.split(" ", -1);
        if (parts.length != 3 || !parts[2].equals("HTTP/1.1")
                || (!parts[0].equals("GET") && !parts[0].equals("POST"))
                || !parts[1].matches("/[a-z0-9/]{1,80}")) {
            throw new HttpError(400, "Invalid Buddy request line.");
        }
        Map<String, String> headers = new LinkedHashMap<>();
        int remaining = MAX_HEADER_BYTES - requestLine.length() - 2;
        while (true) {
            String line = readLine(input, remaining, deadline);
            remaining -= line.length() + 2;
            if (line.isEmpty()) break;
            int colon = line.indexOf(':');
            if (colon < 1 || !line.substring(0, colon).matches("[A-Za-z0-9-]+")) {
                throw new HttpError(400, "Invalid Buddy header.");
            }
            String name = line.substring(0, colon).toLowerCase(Locale.ROOT);
            if (headers.putIfAbsent(name, line.substring(colon + 1).trim()) != null) {
                throw new HttpError(400, "Duplicate Buddy header.");
            }
        }
        if (headers.containsKey("transfer-encoding")) {
            throw new HttpError(400, "Chunked uploads are unsupported.");
        }
        if (headers.containsKey("expect")) {
            throw new HttpError(417, "Expect requests are unsupported.");
        }
        String contentLength = headers.get("content-length");
        if (contentLength != null && !contentLength.matches("[0-9]{1,10}")) {
            throw new HttpError(400, "Invalid Content-Length.");
        }
        return new Request(parts[0], parts[1], headers, contentLength == null ? -1 : Long.parseLong(contentLength));
    }

    static void verifyRequest(Request request, String authority, String token) throws HttpError {
        if (!authority.equals(request.headers.get("host")) || request.headers.containsKey("origin")) {
            throw new HttpError(403, "This receiver accepts direct connections from the paired desktop app.");
        }
        String authorization = request.headers.get("authorization");
        if (authorization == null || !MessageDigest.isEqual(
                ("Bearer " + token).getBytes(StandardCharsets.US_ASCII),
                authorization.getBytes(StandardCharsets.US_ASCII))) {
            throw new HttpError(401, "Pair this desktop again from the phone.");
        }
    }

    static String readJobName(String encoded) throws IOException, HttpError {
        if (encoded == null || encoded.length() > 1024) throw new HttpError(400, "Missing or invalid G-code filename.");
        String filename;
        try {
            filename = URLDecoder.decode(encoded, "UTF-8");
        } catch (IllegalArgumentException invalid) {
            throw new HttpError(400, "Invalid G-code filename encoding.");
        }
        if (filename.length() > 180 || !filename.matches("(?i)[^/\\\\:\\p{Cntrl}\\uFFFD]+\\.(gcode|gco|gc)")) {
            throw new HttpError(400, "Choose a valid plain-text G-code filename.");
        }
        return filename;
    }

    private static String readLine(InputStream input, int maximum, long deadline) throws IOException, HttpError {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        for (int index = 0; index < maximum; index++) {
            checkDeadline(deadline);
            int value = input.read();
            if (value == '\r') {
                if (index + 2 > maximum || input.read() != '\n') throw new HttpError(400, "Invalid Buddy line ending.");
                return new String(line.toByteArray(), StandardCharsets.US_ASCII);
            }
            if (value < 32 || value > 126) throw new HttpError(400, "Invalid Buddy header character.");
            line.write(value);
        }
        throw new HttpError(431, "Buddy request headers are too large.");
    }

    private static long deadline(int seconds) {
        return System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
    }

    private static void checkDeadline(long deadline) throws SocketTimeoutException {
        if (System.nanoTime() - deadline >= 0) throw new SocketTimeoutException();
    }

    private static final class Session {
        final SSLServerSocket listener;
        final Inet4Address address;
        final int prefix;
        final String authority;
        final String token;
        final Semaphore upload = new Semaphore(1);
        final Set<Socket> sockets = ConcurrentHashMap.newKeySet();
        final ThreadPoolExecutor workers = new ThreadPoolExecutor(
                3, 3, 0, TimeUnit.SECONDS, new ArrayBlockingQueue<>(6),
                task -> {
                    Thread thread = new Thread(task, "buddy-lan-request");
                    thread.setDaemon(true);
                    return thread;
                });

        Session(SSLServerSocket listener, Inet4Address address, int prefix, String authority, String token) {
            this.listener = listener;
            this.address = address;
            this.prefix = prefix;
            this.authority = authority;
            this.token = token;
        }
    }

    static boolean sameNetwork(InetAddress local, InetAddress remote, int prefix) {
        if (prefix < 1 || prefix > 32) return true;
        byte[] a = local.getAddress();
        byte[] b = remote.getAddress();
        for (int i = 0; prefix > 0; i++, prefix -= 8) {
            int mask = 0xff & (0xff << Math.max(0, 8 - prefix));
            if ((a[i] & mask) != (b[i] & mask)) return false;
        }
        return true;
    }

    private static Identity loadIdentity() throws Exception {
        synchronized (IDENTITY_LOCK) {
            KeyStore store = KeyStore.getInstance(KEYSTORE);
            store.load(null);
            if (store.isKeyEntry(IDENTITY)) {
                X509Certificate cert = (X509Certificate) store.getCertificate(IDENTITY);
                try {
                    if (cert != null) {
                        cert.checkValidity();
                        return new Identity((PrivateKey) store.getKey(IDENTITY, null), cert);
                    }
                } catch (java.security.cert.CertificateException expired) {
                    // Replace an expired identity. A new pairing code is issued at this start.
                }
                store.deleteEntry(IDENTITY);
            }
            long now = System.currentTimeMillis();
            KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, KEYSTORE);
            generator.initialize(new KeyGenParameterSpec.Builder(IDENTITY, KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY)
                    .setKeySize(2048)
                    .setDigests(KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_SHA384, KeyProperties.DIGEST_SHA512)
                    .setSignaturePaddings(KeyProperties.SIGNATURE_PADDING_RSA_PKCS1, KeyProperties.SIGNATURE_PADDING_RSA_PSS)
                    .setCertificateSubject(new X500Principal("CN=Layer Depot Buddy LAN"))
                    .setCertificateNotBefore(new Date(now - DAY_MS))
                    .setCertificateNotAfter(new Date(now + 3650 * DAY_MS))
                    .setUserAuthenticationRequired(false)
                    .build());
            generator.generateKeyPair();
            return new Identity((PrivateKey) store.getKey(IDENTITY, null), (X509Certificate) store.getCertificate(IDENTITY));
        }
    }

    private static final class Identity extends X509ExtendedKeyManager {
        final PrivateKey privateKey;
        final X509Certificate certificate;

        Identity(PrivateKey privateKey, X509Certificate certificate) {
            this.privateKey = privateKey;
            this.certificate = certificate;
        }

        @Override public String[] getClientAliases(String type, Principal[] issuers) { return null; }
        @Override public String chooseClientAlias(String[] types, Principal[] issuers, Socket socket) { return null; }
        @Override public String[] getServerAliases(String type, Principal[] issuers) {
            return type.startsWith("RSA") ? new String[] { IDENTITY } : null;
        }
        @Override public String chooseServerAlias(String type, Principal[] issuers, Socket socket) {
            return type.startsWith("RSA") ? IDENTITY : null;
        }
        @Override public String chooseEngineServerAlias(String type, Principal[] issuers, javax.net.ssl.SSLEngine engine) {
            return chooseServerAlias(type, issuers, null);
        }
        @Override public X509Certificate[] getCertificateChain(String alias) {
            return IDENTITY.equals(alias) ? new X509Certificate[] { certificate } : null;
        }
        @Override public PrivateKey getPrivateKey(String alias) { return IDENTITY.equals(alias) ? privateKey : null; }
    }

    private static String fingerprint(X509Certificate certificate) throws Exception {
        return toHex(MessageDigest.getInstance("SHA-256").digest(certificate.getEncoded()));
    }

    static String toHex(byte[] bytes) {
        StringBuilder result = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) result.append(String.format(Locale.ROOT, "%02x", value & 0xff));
        return result.toString();
    }

    private static void closeQuietly(Closeable resource) {
        try { resource.close(); } catch (IOException ignored) {}
    }

    private static void writeError(OutputStream output, int status, String message) throws IOException {
        try {
            writeJson(output, status, new JSONObject().put("error", message));
        } catch (org.json.JSONException impossible) {
            throw new IOException(impossible);
        }
    }

    private static void writeJson(OutputStream output, int status, JSONObject json) throws IOException {
        byte[] body = json.toString().getBytes(StandardCharsets.UTF_8);
        String label = status == 200 ? "OK" : status == 201 ? "Created" : "Error";
        String headers = "HTTP/1.1 " + status + " " + label + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n";
        output.write(headers.getBytes(StandardCharsets.US_ASCII));
        output.write(body);
        output.flush();
    }
}
