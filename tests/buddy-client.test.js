import test from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Duplex, PassThrough } from 'node:stream';

const require = createRequire(import.meta.url);
const https = require('node:https');
const tls = require('node:tls');
const { BuddyClient, MAX_JOB_BYTES, parsePairingCode } = require('../desktop/buddy-client.cjs');

// These credentials are used exclusively for a TLS server running within the test process.
const cert = readFileSync(new URL('./fixtures/buddy-tls-test-cert.pem', import.meta.url));
const key = readFileSync(new URL('./fixtures/buddy-tls-test-key.pem', import.meta.url));
const pairing = {
  host: '192.168.4.89',
  port: 49152,
  token: Buffer.alloc(32, 42).toString('base64url'),
  fingerprint: new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase(),
};
const idle = {
  protocol: 1, usbConnected: true, phase: 'idle', jobName: null, sent: 0, total: 0,
  message: null, remoteStartAllowed: false,
};
const code = fields => 'LDB1.' + Buffer.from(JSON.stringify(fields)).toString('base64url');

function reply(response, status, data) {
  const json = JSON.stringify(data);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
    Connection: 'close',
  });
  response.end(json);
}

function localBuddy(testContext, handler) {
  const server = https.createServer({ cert, key }, handler);
  const open = tls.connect;
  const connections = [];
  testContext.mock.method(tls, 'connect', options => {
    connections.push(options);
    const inbound = new PassThrough();
    const outbound = new PassThrough();
    const clientTransport = Duplex.from({ readable: inbound, writable: outbound });
    const phoneTransport = Duplex.from({ readable: outbound, writable: inbound });
    server.emit('connection', phoneTransport);
    return open({ ...options, socket: clientTransport });
  });
  return { connections, server };
}

test('decodes the pairing code and limits connections to literal private IPv4 addresses', () => {
  assert.deepEqual(parsePairingCode('  ' + code(pairing) + '\r\n'), pairing);
  for (const host of ['10.4.3.2', '172.16.0.1', '172.31.255.254', '192.168.50.1']) {
    assert.equal(parsePairingCode(code({ ...pairing, host })).host, host);
  }
  for (const host of ['localhost', '127.0.0.1', '169.254.1.3', '172.32.0.1', '192.168.04.5', '192.168.5.9:1', '::ffff:192.168.4.89', '8.8.8.8']) {
    assert.throws(() => parsePairingCode(code({ ...pairing, host })), /private IPv4/);
  }
  assert.throws(() => new BuddyClient({ ...pairing, host: '1.2.3.4' }), /private IPv4/);
  assert.throws(() => parsePairingCode(code({ ...pairing, port: '49152' })), /invalid port/);
  assert.throws(() => parsePairingCode(code({ ...pairing, token: 'a'.repeat(43) })), /invalid access token/);
  assert.throws(() => parsePairingCode(code({ ...pairing, fingerprint: '0'.repeat(63) })), /invalid certificate fingerprint/);
  assert.throws(() => parsePairingCode('LDB1.a'), /damaged/);
});

test('uses pinned TLS and transmits G-code with a bounded UTF-8 stream and explicit job bytes', async context => {
  const requests = [];
  const { connections } = localBuddy(context, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ url: request.url, method: request.method, headers: request.headers, body: Buffer.concat(chunks) });
    if (request.url === '/v1/status') reply(response, 200, idle);
    else if (request.url === '/v1/jobs') reply(response, 201, { accepted: true });
    else reply(response, 200, { accepted: true });
  });
  const client = new BuddyClient(parsePairingCode(code(pairing)));
  assert.deepEqual(await client.status(), { ...idle, paired: true });
  const job = ';' + 'x'.repeat(65534) + '🧵\nG28\nG1 X42 Y35\n';
  assert.deepEqual(await client.upload(job, 'MINI calibration 🧵'), { accepted: true });
  assert.deepEqual(await client.start(), { accepted: true });
  assert.deepEqual(await client.stop(), { accepted: true });

  assert.deepEqual(requests.map(({ method, url }) => [method, url]), [
    ['GET', '/v1/status'], ['POST', '/v1/jobs'], ['POST', '/v1/start'], ['POST', '/v1/stop'],
  ]);
  for (const request of requests) {
    assert.equal(request.headers.authorization, 'Bearer ' + pairing.token);
    assert.equal(request.headers.host, pairing.host + ':' + pairing.port);
  }
  assert.equal(connections.length, requests.length);
  assert.ok(connections.every(options => options.host === pairing.host && options.family === 4 && options.minVersion === 'TLSv1.2'));
  const upload = requests[1];
  assert.equal(upload.headers['content-type'], 'application/octet-stream');
  assert.equal(upload.headers['content-length'], String(Buffer.byteLength(job)));
  assert.equal(upload.headers['transfer-encoding'], undefined);
  assert.equal(decodeURIComponent(upload.headers['x-job-name']), 'MINI calibration 🧵.gcode');
  assert.equal(upload.body.toString('utf8'), job);
  assert.equal(requests[2].headers['content-length'], '0');
  assert.equal(requests[3].body.length, 0);
});

test('rejects a mismatched certificate before creating an HTTP request', async context => {
  let received = 0;
  const { server } = localBuddy(context, () => assert.fail('HTTP reached an unpaired endpoint'));
  server.on('secureConnection', socket => socket.on('data', bytes => { received += bytes.length; }));
  const attempted = context.mock.method(https, 'request', () => assert.fail('HTTP was initialized before pin verification'));
  const client = new BuddyClient({ ...pairing, fingerprint: '0'.repeat(64) });
  await assert.rejects(client.upload('G28\n', 'print.gcode'), /certificate does not match/);
  assert.equal(attempted.mock.callCount(), 0);
  assert.equal(received, 0);
});

test('reports rejected pairing and remote start without following redirects', async context => {
  const paths = [];
  localBuddy(context, (request, response) => {
    paths.push(request.url);
    if (request.url === '/v1/start') reply(response, 403, { error: 'Disabled' });
    else if (request.url === '/v1/stop') {
      response.setHeader('Location', 'https://192.168.4.90:49152/other');
      reply(response, 302, { error: 'Receiver moved' });
    } else reply(response, 401, { error: 'Invalid token' });
  });
  const client = new BuddyClient(pairing);
  await assert.rejects(client.status(), /rejected this pairing/);
  await assert.rejects(client.start(), /Enable remote print start/);
  await assert.rejects(client.stop(), /Receiver moved/);
  assert.deepEqual(paths, ['/v1/status', '/v1/start', '/v1/stop']);
});

test('checks job size and file name locally and bounds remote response data', async context => {
  const { connections } = localBuddy(context, (request, response) => {
    reply(response, 200, { message: ' '.repeat(16 * 1024) });
  });
  const client = new BuddyClient(pairing);
  await assert.rejects(client.upload('é'.repeat(MAX_JOB_BYTES / 2 + 1), 'oversized.gcode'), /20 MiB/);
  await assert.rejects(client.upload(' \n\t '), /print commands/);
  await assert.rejects(client.upload('G28\n', '../part.gcode'), /without path separators/);
  assert.equal(connections.length, 0);
  await assert.rejects(client.status(), /more response data/);
});

test('requires the expected phone status fields and an acknowledged job', async context => {
  localBuddy(context, (request, response) => {
    if (request.url === '/v1/status') reply(response, 200, { ...idle, sent: 5, total: 3 });
    else reply(response, 201, { accepted: false });
  });
  const client = new BuddyClient(pairing);
  await assert.rejects(client.status(), /incompatible printer status/);
  await assert.rejects(client.upload('G28\n'), /did not confirm/);
});
