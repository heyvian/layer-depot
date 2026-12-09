import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PrinterSerial, prepareGcode } from '../serial.js';

const miniFirmware = 'FIRMWARE_NAME:Prusa-Firmware-Buddy 6.1.3 MACHINE_TYPE:Prusa-MINI EXTRUDER_COUNT:1';

function fakePrinter(delegate = () => false) {
  const sent = [];
  const encode = new TextEncoder();
  const decode = new TextDecoder();
  let controller;
  let drained = false;
  let opened;
  let closed = false;
  const reply = text => controller.enqueue(encode.encode(text));
  const port = {
    async open(options) { opened = options; },
    async close() { closed = true; },
    readable: new ReadableStream({ start(value) { controller = value; } }),
    writable: new WritableStream({
      write(bytes) {
        const line = decode.decode(bytes).trim();
        sent.push(line);
        if (delegate(line, reply, sent)) return;
        if (line === 'M115') reply(`${miniFirmware}\r\nCap:EMERGENCY_PARSER:0\r\nok\r\n`);
        else if (line !== 'M112') reply('ok\n');
      },
      close() { drained = true; },
    }),
  };
  const printer = new PrinterSerial({
    serial: { requestPort: async () => port },
    timeoutMs: 400,
    longTimeoutMs: 400,
    handshakeTimeoutMs: 400,
  });
  return { printer, sent, reply, get opened() { return opened; }, get closed() { return closed; }, get drained() { return drained; } };
}

test('preflights and frames whole text G-code by UTF-8 byte count', () => {
  const numbered = 'N982 G1 X8.1';
  const originalChecksum = Buffer.from(numbered).reduce((value, byte) => value ^ byte, 0);
  const lines = prepareGcode(`; ignored\r\n G28 ; home\r${numbered}*${originalChecksum}\n(gcode comment)\nM117 "Tête (test)"`);
  assert.equal(lines.length, 3);
  assert.equal(lines[1].command, 'G1 X8.1');
  assert.equal(lines[2].command, 'M117 "Tête (test)"');
  for (const { frame } of lines) {
    const [payload, checksum] = frame.split('*');
    const expected = Buffer.from(payload).reduce((value, byte) => value ^ byte, 0);
    assert.equal(Number(checksum), expected);
  }
  assert.throws(() => prepareGcode(`G28\nM117 ${'é'.repeat(50)}`), /line 2 exceeds/);
  assert.throws(() => prepareGcode(`G28\n${numbered}*${originalChecksum + 1}`), /invalid checksum/);
  assert.throws(() => prepareGcode('G28\nM110 N5'), /line-number reset/);
  assert.throws(() => prepareGcode('G28\n\x00G1'), /line 2/);
});

test('queries firmware before any motion and rejects a different model', async () => {
  const fixture = fakePrinter((line, reply) => {
    reply('ok\nFIRMWARE_NAME:Prusa-Firmware-Buddy MACHINE_TYPE:Prusa-MK4\r');
    reply('\nok\n');
    return true;
  });
  await assert.rejects(fixture.printer.connect(), /did not identify as a Prusa MINI/);
  assert.deepEqual(fixture.opened, { baudRate: 115200 });
  assert.deepEqual(fixture.sent, ['M115']);
  assert.equal(fixture.closed, true);
  assert.equal(fixture.printer.connected, false);
});

test('validates before sending and waits for each acknowledgment and the final planner drain', async () => {
  let seeMove;
  let seeDrain;
  const moveSeen = new Promise(resolve => { seeMove = resolve; });
  const drainSeen = new Promise(resolve => { seeDrain = resolve; });
  const fixture = fakePrinter((line, reply) => {
    if (line.startsWith('N1 ')) {
      reply('echo:busy: processing\r\nok N19 P5 B2\n');
      seeMove();
      return true;
    }
    if (line.includes('M400')) {
      seeDrain();
      return true;
    }
    return false;
  });
  const { printer, sent, reply } = fixture;
  const progress = [];
  printer.addEventListener('progress', event => progress.push(event.detail));
  await printer.connect();
  assert.deepEqual(sent, ['M115']);
  await assert.rejects(printer.stream('G28\nxyz'), /line 2/);
  assert.deepEqual(sent, ['M115']);
  let completed = false;
  const run = printer.stream('G28\nG1 X10 Y10').then(result => { completed = true; return result; });
  await moveSeen;
  assert.equal(sent.length, 3);
  assert.match(sent[1], /^N0 M110 N0\*/);
  reply('o');
  reply('k N1 P5 B2\r\n');
  await drainSeen;
  assert.equal(completed, false);
  assert.match(sent[4], /^N3 M400\*/);
  reply('ok N3 P5 B2\n');
  assert.deepEqual(await run, { sent: 2, total: 2 });
  assert.deepEqual(progress, [{ sent: 0, total: 2 }, { sent: 1, total: 2 }, { sent: 2, total: 2 }]);
  await printer.disconnect();
  assert.equal(fixture.closed, true);
});

test('discovers and resends one rejected frame without accepting the resend acknowledgment as print progress', async () => {
  let seen = 0;
  let acknowledge;
  const retry = new Promise(resolve => { acknowledge = resolve; });
  const fixture = fakePrinter((line, reply, sent) => {
    if (line === 'M115' && sent.length > 1) {
      reply('ok\r\n'); // Bare acknowledgment produced for the resend request.
      reply(`${miniFirmware}\nok\n`);
      return true;
    }
    if (!line.startsWith('N1 ')) return false;
    if (++seen === 1) {
      reply('Error:checksum mismatch, Last Line: 0\r\nResend: 1\r\n');
    } else {
      acknowledge();
    }
    return true;
  });
  const { printer, sent, reply } = fixture;
  await printer.connect();
  const run = printer.stream('G28');
  await retry;
  assert.equal(sent.length, 5);
  assert.equal(sent[2], sent[4]);
  reply('ok\n');
  await run;
  await printer.disconnect();
});

test('halts on a resend for a previously accepted move', async () => {
  const { printer, sent } = fakePrinter((line, reply) => {
    if (!line.startsWith('N2 ')) return false;
    reply('Resend: 1\nok\n');
    return true;
  });
  await printer.connect();
  await assert.rejects(printer.stream('G28\nG1 X10'), /avoid replaying moves/);
  assert.equal(printer.connected, false);
  assert.equal(sent.filter(line => line.startsWith('N1 ')).length, 1);
  assert.equal(sent.some(line => line.includes('M400')), false);
});

test('halts without retransmission when a move acknowledgment is lost', async () => {
  const fixture = fakePrinter(line => line.startsWith('N1 '));
  const { printer, sent } = fixture;
  await printer.connect();
  await assert.rejects(printer.stream('G1 X10'), /did not acknowledge line 1/);
  assert.equal(fixture.closed, true);
  assert.equal(sent.filter(line => line.startsWith('N1 ')).length, 1);
});

test('emergency stop interrupts acknowledgment wait, drains the raw stop, and closes the port', async () => {
  let seeMove;
  const moveSeen = new Promise(resolve => { seeMove = resolve; });
  const fixture = fakePrinter(line => {
    if (!line.startsWith('N1 ')) return false;
    seeMove();
    return true;
  });
  const { printer, sent } = fixture;
  await printer.connect();
  const run = assert.rejects(printer.stream('G28\nG1 X10'), /Emergency stop requested/);
  await moveSeen;
  await printer.emergencyStop();
  await run;
  assert.equal(sent.at(-1), 'M112');
  assert.equal(sent.some(line => line.startsWith('N2 ')), false);
  assert.equal(fixture.drained, true);
  assert.equal(fixture.closed, true);
  assert.equal(printer.busy, false);
});

test('obeys the MINI display pause, resume, and cancel actions', async () => {
  let observePause;
  let observeMove;
  const paused = new Promise(resolve => { observePause = resolve; });
  const moveSent = new Promise(resolve => { observeMove = resolve; });
  const fixture = fakePrinter((line, reply) => {
    if (line.startsWith('N1 ')) {
      reply('// action:pause\nok\n');
      return true;
    }
    if (line.startsWith('N2 ')) {
      observeMove();
      return true;
    }
    return false;
  });
  const { printer, sent, reply } = fixture;
  printer.addEventListener('state', event => {
    if (event.detail.phase === 'paused') observePause();
  });
  await printer.connect();
  const run = assert.rejects(printer.stream('G28\nG1 X10\nG1 X20'), /printer canceled/);
  await paused;
  assert.equal(sent.length, 3);
  reply('// action:resume\n');
  await moveSent;
  reply('// action:cancel\n');
  await run;
  assert.equal(sent.length, 4);
  assert.equal(fixture.closed, true);
});
