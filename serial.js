const encoder = new TextEncoder();
const maxFrameBytes = 95;
const maxResends = 3;
const regularTimeout = 30_000;
const longTimeout = 180_000;
const handshakeTimeout = 8_000;
const keepalive = /^(?:echo:\s*)?(?:busy:|wait$)/i;
const lineError = /^error:.*(?:line number is not last line number|checksum mismatch|no checksum).*last line:/i;
const firmwareLine = /\bFIRMWARE_NAME:/i;
const miniMachine = /\bMACHINE_TYPE:(?:Prusa[\s-]+)?MINI(?:\+|[\s-]PLUS)?(?:\s|$)/i;
const longCommand = /^(?:G *(?:4|28|29)|M *(?:0|1|109|190|303|400|600|601))(?=\D|$)/i;
const hostAction = /^(?:echo:\s*)?\/\/\s*action:(pause|paused|resume|resumed|cancel)\b/i;

export function isSerialSupported() {
  return typeof globalThis.navigator?.serial?.requestPort === 'function';
}

function checksum(bytes) {
  return bytes.reduce((value, byte) => value ^ byte, 0);
}

function commandFrame(command, number, sourceLine) {
  const payload = `N${number} ${command}`;
  const bytes = encoder.encode(payload);
  const suffix = `*${checksum(bytes)}`;
  if (bytes.length + suffix.length > maxFrameBytes) {
    throw new Error(`G-code line ${sourceLine} exceeds the MINI’s ${maxFrameBytes}-byte serial frame limit.`);
  }
  return payload + suffix;
}

function* gcodeFrames(gcode) {
  if (typeof gcode !== 'string') throw new Error('Use a plain-text G-code file.');
  let sourceLine = 0;
  let number = 0;
  for (const [source] of gcode.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
    sourceLine++;
    const raw = source.split(';', 1)[0].trim();
    const existingFrame = /^(N[+-]?\d+ *(.*))\*(\d+)$/.exec(raw);
    if (existingFrame && checksum(encoder.encode(existingFrame[1])) !== Number(existingFrame[3])) {
      throw new Error(`G-code line ${sourceLine} has an invalid checksum.`);
    }
    const unframed = existingFrame?.[2] ?? raw;
    const command = unframed.replace(/"[^"\r\n]*"|\([^()]*\)/g, part => part.startsWith('"') ? part : '').trim();
    if (!command) continue;
    if (!/^[GMT] *\d+/.test(command) || /[*\\\x00-\x08\x0a-\x1f\x7f]/.test(command)) {
      throw new Error(`G-code line ${sourceLine} is not a supported plain-text command.`);
    }
    if (command.includes('M110') || /^M +110(?:\D|$)/.test(command)) {
      throw new Error(`G-code line ${sourceLine} contains M110. Remove the line-number reset before streaming.`);
    }
    yield { command, frame: commandFrame(command, ++number, sourceLine), number };
  }
  if (!number) throw new Error('This file has no G-code commands to send.');
}

export function prepareGcode(gcode) {
  return Array.from(gcodeFrames(gcode));
}

export class PrinterSerial extends EventTarget {
  #serial;
  #timeouts;
  #port;
  #reader;
  #writer;
  #readTask;
  #pending;
  #firmware = '';
  #connecting = false;
  #closing;
  #stopping;
  #streaming = false;
  #pause;

  constructor({ serial = globalThis.navigator?.serial, timeoutMs = regularTimeout, longTimeoutMs = longTimeout, handshakeTimeoutMs = handshakeTimeout } = {}) {
    super();
    this.#serial = serial;
    this.#timeouts = { regular: timeoutMs, long: longTimeoutMs, handshake: handshakeTimeoutMs };
  }

  static get supported() { return isSerialSupported(); }
  get connected() { return Boolean(this.#firmware && this.#port && !this.#closing); }
  get busy() { return Boolean(this.#connecting || this.#streaming || this.#closing || this.#stopping); }
  get firmware() { return this.#firmware; }
  get phase() {
    if (this.#closing) return 'disconnecting';
    if (this.#stopping) return 'stopping';
    if (this.#connecting) return 'connecting';
    if (this.#pause) return 'paused';
    if (this.#streaming) return 'streaming';
    return this.connected ? 'connected' : 'disconnected';
  }

  async connect({ baudRate = 115200 } = {}) {
    if (this.busy || this.#port) throw new Error('A serial connection is already active.');
    if (!this.#serial?.requestPort) throw new Error('USB serial is unavailable in this window. Open the Layerform desktop app to connect the printer.');

    this.#connecting = true;
    this.#emitState();
    try {
      const port = await this.#serial.requestPort();
      await port.open({ baudRate });
      this.#port = port;
      this.#reader = port.readable.getReader();
      this.#writer = port.writable.getWriter();
      this.#readTask = this.#read(this.#reader);

      const result = await this.#exchange('M115', { firmware: true, timeout: this.#timeouts.handshake });
      if (!miniMachine.test(result.firmware)) {
        throw new Error('The selected port did not identify as a Prusa MINI or MINI+.');
      }
      this.#firmware = result.firmware;
      return this.#firmware;
    } catch (error) {
      await this.#disconnect(error);
      if (error.name === 'NotFoundError') throw new Error('No serial port was selected.');
      if (error.name === 'SecurityError') throw new Error('USB serial permission was denied. Open the Layerform desktop app and choose the MINI+ again.');
      throw error;
    } finally {
      this.#connecting = false;
      this.#emitState();
    }
  }

  async disconnect() {
    if (this.#stopping) return this.#stopping;
    await this.#disconnect(new Error('The serial connection was closed.'));
  }

  async stream(gcode) {
    if (!this.connected || this.busy) throw new Error('Connect to an idle Prusa MINI over USB first.');
    // Validate the complete job before motion without retaining a second copy.
    let total = 0;
    for (const line of gcodeFrames(gcode)) total = line.number;

    this.#streaming = true;
    this.#emitState();
    try {
      await this.#exchange(commandFrame('M110 N0', 0), { number: 0 });
      let sent = 0;
      this.#emit('progress', { sent, total });
      for (const line of gcodeFrames(gcode)) {
        await this.#sendNumbered(line);
        this.#emit('progress', { sent: ++sent, total });
      }
      const number = total + 1;
      await this.#sendNumbered({ command: 'M400', frame: commandFrame('M400', number), number });
      return { sent, total };
    } catch (error) {
      if (!this.#stopping) await this.#disconnect(error);
      throw error;
    } finally {
      this.#releasePause();
      this.#streaming = false;
      this.#emitState();
    }
  }

  emergencyStop() {
    if (this.#stopping) return this.#stopping;
    if (!this.#writer || this.#closing) return Promise.reject(new Error('The serial port is unavailable. Use the printer’s controls to stop it.'));
    this.#stopping = this.#stop();
    this.#emitState();
    return this.#stopping;
  }

  async #stop() {
    const reason = new Error('Emergency stop requested.');
    this.#settle(this.#pending, { error: reason });
    let timer;
    try {
      await Promise.race([
        this.#write('M112').then(() => this.#writer.close()),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Emergency stop could not be delivered. Use the printer’s controls to stop it.')), 2_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      await this.#disconnect(reason);
      this.#stopping = undefined;
      this.#emitState();
    }
  }

  async #sendNumbered({ command, frame, number }) {
    for (let retries = 0; retries <= maxResends; retries++) {
      while (this.#pause) await this.#pause.promise;
      const result = await this.#exchange(frame, { number, timeout: this.#timeoutFor(command), retry: true });
      if (result.resend === undefined) return;
      if (result.resend !== number) {
        throw new Error(`Printer requested line ${result.resend} while receiving line ${number}. The stream was stopped to avoid replaying moves.`);
      }
      if (retries === maxResends) throw new Error(`Printer rejected line ${number} repeatedly.`);

      // Buddy can emit a bare "ok" after "Resend". M115 has identifiable output
      // and preserves the line number, so it separates that "ok" from the retry.
      while (this.#pause) await this.#pause.promise;
      await this.#exchange('M115', { firmware: true, timeout: this.#timeouts.handshake });
    }
  }

  #timeoutFor(command) {
    return longCommand.test(command) ? this.#timeouts.long : this.#timeouts.regular;
  }

  #exchange(frame, { number, timeout = this.#timeouts.regular, firmware = false, retry = false } = {}) {
    if (this.#closing || this.#stopping || !this.#writer) throw new Error('The serial connection is unavailable.');
    if (this.#pending) throw new Error('The serial connection is waiting for a printer reply.');
    return new Promise((resolve, reject) => {
      const pending = { frame, number, timeout, needFirmware: firmware, retry, resolve, reject };
      this.#pending = pending;
      this.#armTimeout(pending);
      this.#write(frame).catch(error => this.#settle(pending, { error }));
    });
  }

  #armTimeout(pending) {
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      const error = new Error(`Printer did not acknowledge ${pending.number === undefined ? pending.frame : `line ${pending.number}`}. Check the printer and USB connection.`);
      this.#settle(pending, { error });
    }, pending.timeout);
  }

  #settle(pending, { error, ...value }) {
    if (!pending || this.#pending !== pending) return;
    this.#pending = undefined;
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(value);
  }

  async #write(frame) {
    this.#emit('log', { direction: 'out', line: frame });
    await this.#writer.write(encoder.encode(`${frame}\n`));
  }

  async #read(reader) {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const lines = (buffer + decoder.decode(value, { stream: true })).split(/\r\n|\n|\r/);
        buffer = lines.pop();
        if (buffer.length > 16_384) throw new Error('Printer returned an unterminated serial message.');
        for (const line of lines) this.#onLine(line.trim());
      }
      if (!this.#closing && !this.#stopping) this.#fault(new Error('The USB serial connection was lost.'));
    } catch (error) {
      if (!this.#closing && !this.#stopping) this.#fault(error);
    } finally {
      reader.releaseLock();
    }
  }

  #onLine(line) {
    if (!line) return;
    this.#emit('log', { direction: 'in', line });
    if (this.connected && !this.#stopping && /^start$/i.test(line)) {
      this.#fault(new Error('The printer restarted. The serial stream was stopped.'));
      return;
    }
    const action = hostAction.exec(line);
    if (action && this.#streaming && !this.#closing && !this.#stopping) {
      this.#handleHostAction(action[1].toLowerCase());
      return;
    }
    const pending = this.#pending;
    if (!pending) return;

    if (firmwareLine.test(line)) pending.firmware = line;
    if (keepalive.test(line)) {
      if (!this.#pause) this.#armTimeout(pending);
      return;
    }
    const resend = /^(?:resend:\s*|rs\s+)N?\s*(\d+)\b/i.exec(line);
    if (resend) {
      if (pending.retry) this.#settle(pending, { resend: Number(resend[1]) });
      else this.#settle(pending, { error: new Error(`Printer returned ${line}.`) });
      return;
    }
    if ((/^error:/i.test(line) && !(pending.retry && lineError.test(line))) || /^echo:\s*(?:unknown command|line too long)/i.test(line)) {
      this.#settle(pending, { error: new Error(`Printer reported ${line}`) });
      return;
    }
    if (!/^ok(?:\s|$)/i.test(line) || (pending.needFirmware && !pending.firmware)) return;
    const acknowledged = /^ok\s+N\s*(\d+)\b/i.exec(line);
    if (acknowledged && pending.number !== undefined && Number(acknowledged[1]) !== pending.number) return;
    this.#settle(pending, { firmware: pending.firmware, line });
  }

  #fault(error) {
    this.#emit('fault', { message: error.message });
    void this.#disconnect(error);
  }

  #handleHostAction(action) {
    if (action === 'cancel') {
      this.#fault(new Error('The printer canceled the serial print.'));
    } else if (action === 'pause' || action === 'paused') {
      if (this.#pause) return;
      const pause = {};
      pause.promise = new Promise(resolve => { pause.resume = resolve; });
      this.#pause = pause;
      clearTimeout(this.#pending?.timer);
      this.#emitState();
    } else if (this.#pause) {
      this.#releasePause();
      if (this.#pending) this.#armTimeout(this.#pending);
      this.#emitState();
    }
  }

  #releasePause() {
    this.#pause?.resume();
    this.#pause = undefined;
  }

  #disconnect(reason) {
    if (this.#closing) return this.#closing;
    if (!this.#port) return Promise.resolve();
    this.#closing = this.#closePort(reason);
    this.#emitState();
    return this.#closing;
  }

  async #closePort(reason) {
    try {
      this.#settle(this.#pending, { error: reason });
      this.#releasePause();
      await Promise.allSettled([this.#reader?.cancel(), this.#writer?.abort(reason)]);
      await this.#readTask;
      this.#writer?.releaseLock();
      await this.#port.close();
    } catch (error) {
      this.#emit('fault', { message: error.message });
    } finally {
      this.#port = this.#reader = this.#writer = this.#readTask = this.#closing = undefined;
      this.#firmware = '';
      this.#emitState();
    }
  }

  #emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  #emitState() {
    this.#emit('state', { connected: this.connected, busy: this.busy, phase: this.phase, firmware: this.firmware });
  }
}
