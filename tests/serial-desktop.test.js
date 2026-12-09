import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { installSerialChooser } from '../desktop/serial-main.cjs';

const appURL = 'layerform://app/index.html';

function fixture() {
  const channels = new Map();
  const ipc = {
    handle: (channel, handler) => channels.set(channel, handler),
    removeHandler: channel => channels.delete(channel),
  };
  const contents = new EventEmitter();
  contents.isDestroyed = () => false;
  contents.getURL = () => appURL;
  const messages = [];
  contents.send = (channel, data) => messages.push({ channel, data });
  const session = new EventEmitter();
  contents.session = session;
  session.setPermissionCheckHandler = callback => { session.check = callback; };
  session.setPermissionRequestHandler = callback => { session.request = callback; };
  installSerialChooser({ window: { webContents: contents }, appURL, ipc });
  const sender = { sender: contents, senderFrame: { parent: null, url: appURL } };
  return { channels, contents, session, messages, sender };
}

function select(session, contents, ports, callback) {
  let prevented = false;
  session.emit('select-serial-port', { preventDefault() { prevented = true; } }, ports, contents, callback);
  assert.equal(prevented, true);
}

test('allows serial requests from the app main frame and denies other permissions and frames', () => {
  const { contents, session } = fixture();
  const frame = { isMainFrame: true, requestingUrl: appURL };
  assert.equal(new URL(appURL).origin, 'null');
  assert.equal(session.check(contents, 'serial', 'layerform://app/', frame), true);
  assert.equal(session.check(contents, 'media', 'layerform://app/', frame), false);
  assert.equal(session.check(contents, 'serial', 'layerform://other/', frame), false);
  assert.equal(session.check(contents, 'serial', 'layerform://app/', { ...frame, isMainFrame: false }), false);
  assert.equal(session.check(contents, 'serial', 'layerform://app/', { ...frame, requestingUrl: 'layerform://app/other.html' }), false);
  assert.equal(session.check(new EventEmitter(), 'serial', 'layerform://app/', frame), false);
  session.request(contents, 'serial', allowed => assert.equal(allowed, true), frame);
  session.request(contents, 'geolocation', allowed => assert.equal(allowed, false), frame);
});

test('requires an explicit choice of an available port from the trusted app', () => {
  const { channels, contents, messages, sender, session } = fixture();
  const devices = [
    { portId: 'a', portName: 'COM12' },
    { portId: 'b', portName: 'COM2' },
    { portId: 'c', portName: 'COM8', displayName: 'Original Prusa MINI', vendorId: '11417' },
  ];
  const selected = [];
  select(session, contents, devices, port => selected.push(port));
  assert.deepEqual(selected, []);
  assert.equal(messages[0].channel, 'layerform:serial-ports');
  const { ports, requestId } = messages[0].data;
  assert.deepEqual(ports.map(port => port.name), ['Original Prusa MINI (COM8)', 'COM2', 'COM12']);

  const answer = channels.get('layerform:serial-select');
  assert.equal(answer(sender, requestId + 1, 'c'), false);
  assert.equal(answer({ ...sender, senderFrame: { ...sender.senderFrame, parent: {} } }, requestId, 'c'), false);
  assert.equal(answer(sender, requestId, 'unlisted'), false);
  session.emit('serial-port-removed', {}, devices[2], contents);
  assert.equal(answer(sender, requestId, 'c'), false);
  session.emit('serial-port-added', {}, devices[2], contents);
  assert.equal(answer(sender, requestId, 'c'), true);
  assert.equal(answer(sender, requestId, 'a'), false);
  assert.equal(answer(sender), false);
  assert.deepEqual(selected, ['c']);
});

test('cancels pending selection on app navigation and refuses a different renderer', () => {
  const { channels, contents, messages, sender, session } = fixture();
  const selected = [];
  select(session, {}, [], port => selected.push(port));
  assert.deepEqual(messages, []);
  select(session, contents, [], port => selected.push(port));
  const cancel = channels.get('layerform:serial-cancel');
  assert.equal(cancel(sender, messages[0].data.requestId), true);
  select(session, contents, [], port => selected.push(port));
  contents.emit('did-start-loading');
  assert.deepEqual(selected, ['', '', '']);
  contents.emit('destroyed');
  assert.equal(channels.size, 0);
  assert.equal(session.check(contents, 'serial'), false);
});
