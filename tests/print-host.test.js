import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startPrintHost } from '../desktop/print-host.cjs';

const sample = 'G90\r\n; MINI+\r\nG1 X8 Y12 Z0.25\r\n';

async function fixture(testContext, options) {
  const host = await startPrintHost(options);
  testContext.after(() => host.close());
  return host;
}

function upload(host, { filename = 'puck.gcode', body = sample, print = 'true', token = host.token } = {}) {
  const form = new FormData();
  form.append('print', print);
  form.append('path', '');
  form.append('file', new Blob([body], { type: 'application/octet-stream' }), filename);
  return fetch(`${host.url}/api/files/local`, { method: 'POST', body: form, headers: { 'X-Api-Key': token } });
}

test('supplies OrcaSlicer’s version probe over authenticated loopback', async (t) => {
  const host = await fixture(t, { onJob: () => assert.fail('Version check opened a job') });
  assert.match(host.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const publicPage = await fetch(host.url);
  assert.match(await publicPage.text(), /Layer Depot USB workspace/);
  const embeddedUpdates = await fetch(`${host.url}/orca/update-check?channel=stable`);
  assert.equal(embeddedUpdates.status, 200);
  assert.deepEqual(await embeddedUpdates.json(), []);
  const unauthorized = await fetch(`${host.url}/api/version`);
  assert.equal(unauthorized.status, 403);
  const version = await fetch(`${host.url}/api/version`, { headers: { 'X-Api-Key': host.token } });
  assert.equal(version.status, 200);
  assert.deepEqual(await version.json(), { api: '0.1', text: 'OctoPrint-compatible Layer Depot' });

  const wrongHost = await new Promise((resolve, reject) => {
    const check = request(`${host.url}/api/version`, { headers: { Host: 'other.example', 'X-Api-Key': host.token } }, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    check.once('error', reject);
    check.end();
  });
  assert.equal(wrongHost, 403);
});

test('receives real multipart G-code as a preview job with its print flag', async (t) => {
  const received = [];
  const host = await fixture(t, { onJob: job => received.push(job) });
  const response = await upload(host, { filename: 'Pièce test.gcode' });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).files.local.name, 'Pièce test.gcode');
  assert.deepEqual(received, [{ name: 'Pièce test.gcode', bytes: new TextEncoder().encode(sample), print: true }]);

  const uploadOnly = await upload(host, { print: 'false' });
  assert.equal(uploadOnly.status, 201);
  assert.equal(received.at(-1).print, false);
});

test('refuses wrong credentials, oversized files, binary files, and malformed uploads', async (t) => {
  const host = await fixture(t, { maxFileBytes: 64, onJob: () => assert.fail('Invalid data opened a job') });
  assert.equal((await upload(host, { token: 'wrong' })).status, 403);
  assert.equal((await upload(host, { body: 'G1 X1\n'.repeat(40) })).status, 413);
  assert.equal((await upload(host, { body: Uint8Array.of(0, 1, 2) })).status, 415);
  assert.equal((await upload(host, { filename: 'binary.bgcode' })).status, 415);
  assert.equal((await upload(host, { print: 'start immediately' })).status, 400);
  const malformed = await fetch(`${host.url}/api/files/local`, {
    method: 'POST', body: '--bad\r\nContent-Disposition: form-data; name="file"; filename="bad.gcode"\r\n\r\nG28\n',
    headers: { 'X-Api-Key': host.token, 'Content-Type': 'multipart/form-data; boundary=bad' },
  });
  assert.equal(malformed.status, 400);
});

test('does not overwrite a job when the workspace declines another upload', async (t) => {
  const host = await fixture(t, { onJob: () => false });
  const response = await upload(host);
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /busy/);
});

test('stages one job at a time', async (t) => {
  let received;
  let release;
  const jobReceived = new Promise(resolve => { received = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const host = await fixture(t, { onJob: () => { received(); return hold; } });
  const firstUpload = upload(host);
  try {
    await jobReceived;
    assert.equal((await upload(host)).status, 409);
  } finally {
    release();
  }
  assert.equal((await firstUpload).status, 201);
});

test('handles cURL Expect: 100-continue only after checking the key', async (t) => {
  const jobs = [];
  const host = await fixture(t, { onJob: job => jobs.push(job) });
  const boundary = '------------------------layerformtest';
  const headers = { Expect: '100-continue', 'Content-Type': `multipart/form-data; boundary=${boundary}` };
  const body = Buffer.from([
    `--${boundary}\r\nContent-Disposition: form-data; name="print"\r\n\r\ntrue\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="path"\r\n\r\n\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="puck.gcode"\r\n\r\n${sample}\r\n`,
    `--${boundary}--\r\n`,
  ].join(''));

  function expectUpload(key) {
    return new Promise((resolve, reject) => {
      let continued = false;
      const uploadRequest = request(`${host.url}/api/files/local`, {
        method: 'POST', headers: { ...headers, 'X-Api-Key': key, 'Content-Length': body.length },
      }, response => {
        response.resume();
        response.once('end', () => resolve({ status: response.statusCode, continued }));
      });
      uploadRequest.once('error', reject);
      uploadRequest.once('continue', () => {
        continued = true;
        uploadRequest.end(body);
      });
      uploadRequest.flushHeaders();
    });
  }

  assert.deepEqual(await expectUpload('wrong'), { status: 403, continued: false });
  assert.deepEqual(await expectUpload(host.token), { status: 201, continued: true });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].name, 'puck.gcode');
});
