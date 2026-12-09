const { createHash, timingSafeEqual } = require('node:crypto');
const https = require('node:https');
const { isIPv4 } = require('node:net');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const tls = require('node:tls');

const MAX_JOB_BYTES = 20 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024;
const REQUEST_MS = 10_000;
const UPLOAD_MS = 120_000;
const CONNECT_MS = 6_000;
const PHASES = new Set(['disconnected', 'connecting', 'idle', 'queued', 'printing', 'paused', 'stopping', 'completed', 'failed']);

function privateIPv4(value) {
  if (typeof value !== 'string' || !isIPv4(value)) return false;
  const [first, second] = value.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

function pairingDetails(value) {
  if (!value || !privateIPv4(value.host)) {
    throw new Error('Buddy pairing requires a private IPv4 Wi-Fi address.');
  }
  if (!Number.isInteger(value.port) || value.port < 1024 || value.port > 65535) {
    throw new Error('The Buddy pairing code has an invalid port.');
  }
  if (typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token)
    || Buffer.from(value.token, 'base64url').toString('base64url') !== value.token) {
    throw new Error('The Buddy pairing code has an invalid access token.');
  }
  if (typeof value.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(value.fingerprint)) {
    throw new Error('The Buddy pairing code has an invalid certificate fingerprint.');
  }
  const { host, port, token, fingerprint } = value;
  return Object.freeze({ host, port, token, fingerprint });
}

function parsePairingCode(code) {
  if (typeof code !== 'string' || code.length > 1024) throw new Error('Paste the pairing code shown in Buddy.');
  const match = /^LDB1\.([A-Za-z0-9_-]+)$/.exec(code.trim());
  if (!match) throw new Error('Paste the complete Buddy pairing code beginning with LDB1.');
  let decoded;
  try {
    const encoded = Buffer.from(match[1], 'base64url');
    if (encoded.toString('base64url') !== match[1]) throw new Error('Invalid encoding');
    decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(encoded));
  } catch {
    throw new Error('The Buddy pairing code is damaged. Generate a new code in Buddy.');
  }
  return pairingDetails(decoded);
}

function connectionError(error) {
  switch (error.code) {
    case 'ECONNREFUSED':
      return new Error('Buddy did not accept the connection. Check that its Wi-Fi receiver is running.');
    case 'ENETUNREACH':
    case 'EHOSTUNREACH':
    case 'EADDRNOTAVAIL':
      return new Error('Buddy is unreachable. Connect the PC and phone to the same Wi-Fi network.');
    case 'ECONNRESET':
    case 'EPIPE':
      return new Error('The connection to Buddy closed. Check its Wi-Fi connection and receiver.');
    default:
      return new Error('The secure connection to Buddy failed. Check the Wi-Fi connection and pairing code.');
  }
}

function connectPinned(pairing, expected) {
  return new Promise((resolve, reject) => {
    // The self-signed phone certificate is authenticated by its full DER fingerprint.
    // No HTTP request receives this socket until that identity check has succeeded.
    const socket = tls.connect({
      host: pairing.host,
      port: pairing.port,
      family: 4,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
      ALPNProtocols: ['http/1.1'],
    });
    let complete = false;
    const finish = error => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      if (error) {
        socket.destroy();
        reject(error);
      } else {
        resolve(socket);
      }
    };
    const timer = setTimeout(() => finish(new Error('Timed out connecting to Buddy. Check that both devices are on the same Wi-Fi network.')), CONNECT_MS);
    socket.once('error', error => finish(connectionError(error)));
    socket.once('close', () => finish(new Error('Buddy closed the connection before it could be verified.')));
    socket.once('secureConnect', () => {
      const certificate = socket.getPeerCertificate()?.raw;
      const actual = certificate && createHash('sha256').update(certificate).digest();
      if (!actual || !timingSafeEqual(actual, expected)) {
        finish(new Error('Buddy’s certificate does not match this pairing code. Generate a new code on the phone.'));
        return;
      }
      finish();
    });
  });
}

function* utf8Chunks(text) {
  const chunkSize = 64 * 1024;
  let first = 0;
  while (first < text.length) {
    let end = Math.min(text.length, first + chunkSize);
    // Preserve a surrogate pair straddling the stream's chunk boundary.
    if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800
      && (text.charCodeAt(end) & 0xfc00) === 0xdc00) end--;
    yield Buffer.from(text.slice(first, end));
    first = end;
  }
}

function uploadName(value) {
  if (typeof value !== 'string') throw new Error('Choose a valid G-code file name.');
  const name = value.trim() || 'print.gcode';
  if (/[/\\:\p{Cc}\uFFFD]/u.test(name) || !name.isWellFormed()) {
    throw new Error('Choose a G-code file name without path separators, colons, or invalid characters.');
  }
  const filename = /.+\.(?:gcode|gco|gc)$/i.test(name) ? name : `${name}.gcode`;
  const encoded = encodeURIComponent(filename);
  if (filename.length > 180 || encoded.length > 1024) throw new Error('Choose a shorter G-code file name for Buddy.');
  return encoded;
}

function responseJson(response, body) {
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) {
    throw new Error('Buddy returned a response in an unexpected format.');
  }
  let decoded;
  try {
    decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new Error('Buddy returned invalid response data.');
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('Buddy returned invalid response data.');
  }
  return decoded;
}

function responseError(status, body, path, token) {
  if (status === 401) return new Error('Buddy rejected this pairing. Generate a new code on the phone.');
  if (status === 403 && path === '/v1/start') {
    return new Error('Enable remote print start in Buddy, or start the queued job on the phone.');
  }
  if (status === 413) return new Error('Buddy accepts G-code jobs up to 20 MiB.');
  const message = typeof body.error === 'string' ? body.error.trim() : '';
  if (message && message.length <= 256 && !/[\u0000-\u001f\u007f]/.test(message)) {
    return new Error(message.replaceAll(token, '[redacted]'));
  }
  return new Error(`Buddy could not complete the request (HTTP ${status}).`);
}

function pairedStatus(result) {
  const { protocol, usbConnected, phase, jobName, sent, total, message, remoteStartAllowed } = result;
  if (protocol !== 1 || typeof usbConnected !== 'boolean' || !PHASES.has(phase)
    || (jobName !== null && typeof jobName !== 'string')
    || !Number.isSafeInteger(sent) || !Number.isSafeInteger(total) || sent < 0 || sent > total
    || (message !== null && typeof message !== 'string') || typeof remoteStartAllowed !== 'boolean') {
    throw new Error('Buddy returned an incompatible printer status. Check that the desktop and phone apps support the same pairing version.');
  }
  return { protocol, usbConnected, phase, jobName, sent, total, message, remoteStartAllowed, paired: true };
}

class BuddyClient {
  #pairing;
  #fingerprint;

  constructor(pairing) {
    this.#pairing = pairingDetails(pairing);
    this.#fingerprint = Buffer.from(this.#pairing.fingerprint, 'hex');
  }

  async status() {
    return pairedStatus(await this.#request('GET', '/v1/status', 200));
  }

  async upload(text, name = 'print.gcode') {
    if (typeof text !== 'string') throw new Error('Open a text G-code job to send to Buddy.');
    const length = Buffer.byteLength(text);
    if (length > MAX_JOB_BYTES) throw new Error('Buddy accepts G-code jobs up to 20 MiB.');
    if (!length || !text.trim()) throw new Error('Choose a G-code job with print commands.');
    return this.#command('/v1/jobs', 201, { text, length, name: uploadName(name) });
  }

  async start() {
    return this.#command('/v1/start', 200);
  }

  async stop() {
    return this.#command('/v1/stop', 200);
  }

  async #command(path, expectedStatus, upload) {
    const result = await this.#request('POST', path, expectedStatus, upload);
    if (result.accepted !== true) throw new Error('Buddy did not confirm the request.');
    return { accepted: true };
  }

  async #request(method, path, expectedStatus, upload) {
    const pairing = this.#pairing;
    const deadline = Date.now() + (upload ? UPLOAD_MS : REQUEST_MS);
    const socket = await connectPinned(pairing, this.#fingerprint);
    const agent = new https.Agent({ keepAlive: false, maxSockets: 1 });
    agent.createConnection = () => socket;
    try {
      return await new Promise((resolve, reject) => {
        let request;
        let settled = false;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) {
            request?.destroy();
            reject(error);
          } else {
            resolve(value);
          }
        };
        const timer = setTimeout(() => finish(new Error('Buddy did not respond before the request timed out.')), Math.max(1, deadline - Date.now()));
        const headers = {
          Authorization: `Bearer ${pairing.token}`,
          Host: `${pairing.host}:${pairing.port}`,
          Accept: 'application/json',
          Connection: 'close',
        };
        if (method === 'POST') headers['Content-Length'] = upload?.length ?? 0;
        if (upload) {
          headers['Content-Type'] = 'application/octet-stream';
          headers['X-Job-Name'] = upload.name;
        }
        request = https.request({
          hostname: pairing.host, port: pairing.port, method, path, agent, headers, maxHeaderSize: 8192,
        }, response => {
          response.on('error', error => finish(connectionError(error)));
          response.on('aborted', () => finish(new Error('Buddy closed the connection before sending a complete response.')));
          const declaredLength = Number(response.headers['content-length']);
          if (declaredLength > MAX_RESPONSE_BYTES) {
            finish(new Error('Buddy returned more response data than expected.'));
            return;
          }
          let received = 0;
          const chunks = [];
          response.on('data', chunk => {
            received += chunk.length;
            if (received > MAX_RESPONSE_BYTES) {
              finish(new Error('Buddy returned more response data than expected.'));
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () => {
            try {
              const data = responseJson(response, Buffer.concat(chunks, received));
              const problem = response.statusCode === expectedStatus ? null : responseError(response.statusCode, data, path, pairing.token);
              finish(problem, data);
            } catch (error) {
              finish(error);
            }
          });
        });
        request.on('error', error => finish(connectionError(error)));
        if (upload) pipeline(Readable.from(utf8Chunks(upload.text), { objectMode: false }), request)
          .catch(error => finish(connectionError(error)));
        else request.end();
      });
    } finally {
      agent.destroy();
      socket.destroy();
    }
  }
}

module.exports = { BuddyClient, MAX_JOB_BYTES, parsePairingCode };
