const { randomBytes, timingSafeEqual } = require('node:crypto');
const { once } = require('node:events');
const { createWriteStream } = require('node:fs');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const busboy = require('busboy');

const loopback = '127.0.0.1';
const defaultMaxBytes = 128 * 1024 * 1024;
const multipartAllowance = 16 * 1024;
const devicePage = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Layer Depot USB workspace</title>
<style>
  body { max-width: 38rem; padding: 2rem; margin: 0 auto; font: 1rem/1.5 system-ui, sans-serif; background: #f7f6f2; color: #242522; }
  h1 { font-size: 1.6rem; letter-spacing: -0.025em; }
</style>
<h1>Layer Depot USB workspace</h1>
<p>Send a sliced job to Layer Depot to preview it and start the MINI+ over USB.</p>
</html>`;

class UploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function reply(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(status >= 400 ? { Connection: 'close' } : {}),
  });
  response.end(JSON.stringify(body));
}

function authorize(key, expected) {
  if (typeof key !== 'string') return false;
  const actual = Buffer.from(key);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function fileTooLarge() {
  return new UploadError(413, 'The G-code file exceeds Layer Depot’s upload limit.');
}

async function receiveJob(request, maxFileBytes, maxRequestBytes) {
  let parser;
  try {
    parser = busboy({
      headers: request.headers,
      defParamCharset: 'utf8',
      limits: { files: 1, fileSize: maxFileBytes + 1, fieldSize: 4096, fields: 4, parts: 6 },
    });
  } catch {
    throw new UploadError(400, 'Expected an OrcaSlicer multipart file upload.');
  }

  const staging = await mkdtemp(join(tmpdir(), 'layerform-print-'));
  const stagedFile = join(staging, 'job.gcode');
  const controller = new AbortController();
  let requestBytes = 0;
  let failure;
  let file;
  let filename;
  let print;

  const limit = new Transform({
    transform(chunk, _encoding, callback) {
      requestBytes += chunk.length;
      if (requestBytes > maxRequestBytes) return callback(fileTooLarge());
      callback(null, chunk);
    },
  });
  const interrupted = () => limit.destroy(new UploadError(400, 'The G-code upload was interrupted.'));
  request.on('error', interrupted);

  parser.on('file', (field, contents, info) => {
    if (field !== 'file' || !info.filename || info.filename.length > 255
      || !/^[^/\\\x00-\x1f\x7f]+\.(?:gcode|gco|gc)$/i.test(info.filename)) {
      failure = new UploadError(415, 'Layer Depot accepts plain-text G-code files.');
      contents.resume();
      return;
    }
    filename = info.filename;
    contents.once('limit', () => { failure = fileTooLarge(); });
    file = pipeline(contents, createWriteStream(stagedFile, { flags: 'wx' }), { signal: controller.signal })
      .catch(error => { parser.destroy(error); return error; });
  });
  parser.on('field', (name, value, info) => {
    if (info.valueTruncated) failure = new UploadError(400, 'An upload field exceeds the supported size.');
    if (name === 'print') {
      if (print !== undefined || (value !== 'true' && value !== 'false')) {
        failure = new UploadError(400, 'The OrcaSlicer print field is invalid.');
      } else {
        print = value === 'true';
      }
    }
  });
  for (const event of ['filesLimit', 'fieldsLimit', 'partsLimit']) {
    parser.once(event, () => { failure ??= new UploadError(400, 'Expected one G-code file per request.'); });
  }

  try {
    const receiving = pipeline(limit, parser);
    request.pipe(limit);
    if (request.destroyed) interrupted();
    try {
      await receiving;
      const writeError = await file;
      if (writeError) throw writeError;
    } catch (error) {
      if (error instanceof UploadError) throw error;
      if (error.code) throw error;
      throw new UploadError(400, 'The multipart upload ended before the G-code file was complete.');
    }
    if (failure) throw failure;
    if (!filename) throw new UploadError(400, 'The upload did not include a G-code file.');

    const bytes = await readFile(stagedFile);
    if (!bytes.length || bytes.includes(0)) throw new UploadError(415, 'The G-code must be nonempty plain text.');
    return { name: filename, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), print: print ?? false };
  } finally {
    request.unpipe(limit);
    controller.abort();
    await file;
    await rm(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function startPrintHost({ onJob, maxFileBytes = defaultMaxBytes } = {}) {
  if (typeof onJob !== 'function') throw new TypeError('PrintHost requires an onJob callback.');
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1 || maxFileBytes > defaultMaxBytes) {
    throw new RangeError('Invalid PrintHost upload limit.');
  }
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(token);
  const maxRequestBytes = maxFileBytes + multipartAllowance;
  let authority;
  let uploading = false;
  let receiving;

  async function handle(request, response, expectContinue = false) {
    if (request.socket.remoteAddress !== loopback || request.headers.host !== authority) {
      return reply(response, 403, { error: 'Layer Depot print host access denied.' });
    }
    if (request.method === 'GET' && request.url.split('?', 1)[0] === '/orca/update-check') {
      return reply(response, 200, []);
    }
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'",
        'Cache-Control': 'no-store',
      });
      response.end(devicePage);
      return;
    }
    if (!authorize(request.headers['x-api-key'], expected)) {
      return reply(response, 403, { error: 'Layer Depot print host access denied.' });
    }
    if (request.method === 'GET' && request.url === '/api/version') {
      return reply(response, 200, { api: '0.1', text: 'OctoPrint-compatible Layer Depot' });
    }
    if (request.method !== 'POST' || request.url !== '/api/files/local') {
      return reply(response, 404, { error: 'Print host route not found.' });
    }
    if (Number(request.headers['content-length']) > maxRequestBytes) {
      return reply(response, 413, { error: fileTooLarge().message });
    }
    if (uploading) return reply(response, 409, { error: 'Layer Depot is already receiving a job.' });
    uploading = true;
    try {
      if (expectContinue) response.writeContinue();
      receiving = receiveJob(request, maxFileBytes, maxRequestBytes);
      const job = await receiving;
      if (response.destroyed) return;
      if (await onJob(job) === false) {
        return reply(response, 409, { error: 'Layer Depot is busy. Finish your current job before uploading another.' });
      }
      reply(response, 201, { done: true, files: { local: { name: job.name, path: job.name, origin: 'local' } } });
    } catch (error) {
      if (!response.destroyed) {
        const failure = error instanceof UploadError ? error : new UploadError(500, 'Layer Depot could not open this upload.');
        reply(response, failure.status, { error: failure.message });
      }
    } finally {
      receiving = undefined;
      uploading = false;
    }
  }

  const server = createServer({ requestTimeout: 120_000, headersTimeout: 10_000, keepAliveTimeout: 1_000 }, handle);
  server.on('checkContinue', (request, response) => handle(request, response, true));
  server.listen(0, loopback);
  await once(server, 'listening');
  authority = `${loopback}:${server.address().port}`;
  return {
    url: `http://${authority}`,
    token,
    async close() {
      const outstanding = receiving;
      await new Promise((resolve, reject) => {
        server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
        server.closeAllConnections();
      });
      await outstanding?.catch(() => {});
    },
  };
}

module.exports = { startPrintHost };
