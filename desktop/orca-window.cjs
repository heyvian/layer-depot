const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

function openOrcaWorkspace({ window, executable, dataDirectory, helper, onState }) {
  const parent = window.getNativeWindowHandle();
  const hwnd = parent.length >= 8 ? parent.readBigUInt64LE() : BigInt(parent.readUInt32LE());
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', helper, '-ParentHwnd', String(hwnd), '-OrcaPath', executable, '-DataDir', dataDirectory,
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let closed = false;
  let ready = false;
  let lastError = '';

  const timer = setTimeout(() => {
    if (!ready && !closed) onState({ type: 'error', message: 'The Orca workspace took too long to start.' });
  }, 95_000);
  const events = readline.createInterface({ input: child.stdout });
  events.on('line', (line) => {
    let state;
    try { state = JSON.parse(line); } catch { return; }
    if (state.type === 'ready') {
      ready = true;
      clearTimeout(timer);
    }
    if (state.type === 'ready' || state.type === 'error' || state.type === 'close-canceled') onState(state);
  });
  child.stderr.on('data', (data) => {
    lastError = (lastError + data.toString()).slice(-1200);
  });
  child.stdin.on('error', () => {});
  child.once('error', (error) => {
    clearTimeout(timer);
    onState({ type: 'error', message: error.message });
  });
  child.once('exit', (code) => {
    closed = true;
    clearTimeout(timer);
    onState(code ? { type: 'error', message: lastError.trim() || `Orca workspace exited (${code}).` } : { type: 'closed' });
  });

  function send(message) {
    if (!closed && child.stdin.writable) child.stdin.write(JSON.stringify(message) + '\n');
  }
  function close() {
    if (closed) return;
    send({ type: 'exit' });
    child.stdin.end();
  }
  return { send, close };
}

module.exports = { openOrcaWorkspace };
