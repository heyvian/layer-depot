package com.layerdepot.buddy;

import org.junit.Test;

import java.io.ByteArrayInputStream;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public final class BuddyServerTest {
    private static final String AUTHORITY = "192.168.1.4:33660";
    private static final String TOKEN = "test-pairing-token";

    private static BuddyServer.Request read(String request) throws Exception {
        return BuddyServer.readRequest(new ByteArrayInputStream(request.getBytes(StandardCharsets.US_ASCII)));
    }

    @Test public void fixedLengthUploadUsesTheExactPairedAuthorityAndBearer() throws Exception {
        BuddyServer.Request request = read("POST /v1/jobs HTTP/1.1\r\n"
                + "Host: " + AUTHORITY + "\r\nAuthorization: Bearer " + TOKEN
                + "\r\nContent-Length: 12345\r\nX-Job-Name: Example%20Print.gcode\r\n\r\n");
        BuddyServer.verifyRequest(request, AUTHORITY, TOKEN);
        assertEquals("/v1/jobs", request.path);
        assertEquals(12345, request.length);
        assertEquals("Example Print.gcode", BuddyServer.readJobName(request.headers.get("x-job-name")));
        assertEquals(401, assertThrows(BuddyServer.HttpError.class,
                () -> BuddyServer.verifyRequest(request, AUTHORITY, "other-token")).status);
        assertEquals(403, assertThrows(BuddyServer.HttpError.class,
                () -> BuddyServer.verifyRequest(request, "another-host:443", TOKEN)).status);
    }

    @Test public void rejectsBrowserOriginsAndAmbiguousRequestFraming() throws Exception {
        BuddyServer.Request crossOrigin = read("GET /v1/status HTTP/1.1\r\nHost: " + AUTHORITY
                + "\r\nAuthorization: Bearer " + TOKEN + "\r\nOrigin: https://example.com\r\n\r\n");
        assertEquals(403, assertThrows(BuddyServer.HttpError.class,
                () -> BuddyServer.verifyRequest(crossOrigin, AUTHORITY, TOKEN)).status);
        for (String attack : new String[] {
                "Content-Length: 2\r\ncontent-length: 3\r\n",
                "Content-Length: -1\r\n",
                "Transfer-Encoding: chunked\r\n",
                "Content-Length: 10000000000000000\r\n",
        }) {
            assertEquals(400, assertThrows(BuddyServer.HttpError.class,
                    () -> read("POST /v1/jobs HTTP/1.1\r\n" + attack + "\r\n")).status);
        }
    }

    @Test public void boundsRequestHeadersAndRejectsLineAndPathInjection() {
        assertEquals(431, assertThrows(BuddyServer.HttpError.class,
                () -> read("POST /v1/jobs HTTP/1.1\r\nX-Long: " + "a".repeat(8192) + "\r\n\r\n")).status);
        assertEquals(400, assertThrows(BuddyServer.HttpError.class,
                () -> read("POST /v1/jobs HTTP/1.1\nHost: " + AUTHORITY + "\r\n\r\n")).status);
        assertEquals(400, assertThrows(BuddyServer.HttpError.class,
                () -> read("GET /v1/status?secret=example HTTP/1.1\r\n\r\n")).status);
    }

    @Test public void acceptsUnicodeNamesAndRejectsEncodedPathsOrControlCharacters() throws Exception {
        assertEquals("café + bracket.gcode", BuddyServer.readJobName("caf%C3%A9%20%2B%20bracket.gcode"));
        for (String name : new String[] {
                "..%2Fhidden.gcode", "..%5Chidden.gcode", "C%3Ahidden.gcode", "bad%00.gcode",
                "bad%0D%0A.gcode", "bad%GG.gcode", "bad%FF.gcode", "wrong.bgcode",
        }) {
            assertEquals(400, assertThrows(BuddyServer.HttpError.class,
                    () -> BuddyServer.readJobName(name)).status);
        }
    }

    @Test public void checksPartialBitNetworkPrefixesAndFormatsCertificateHex() throws Exception {
        InetAddress phone = InetAddress.getByName("10.4.3.129");
        assertTrue(BuddyServer.sameNetwork(phone, InetAddress.getByName("10.4.3.190"), 26));
        assertFalse(BuddyServer.sameNetwork(phone, InetAddress.getByName("10.4.3.191"), 27));
        assertFalse(BuddyServer.sameNetwork(phone, InetAddress.getByName("10.4.2.190"), 24));
        assertEquals("0001f0ff", BuddyServer.toHex(new byte[] { 0, 1, (byte) 0xf0, (byte) 0xff }));
    }
}
