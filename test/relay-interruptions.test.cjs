const { test } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { watchRelayInterruptions } = require('../src/relay-interruptions.cjs');

function setup({ online = true } = {}) {
  const powerMonitor = new EventEmitter();
  const calls = [];
  let poll;
  const net = { online, isOnline() { return this.online; } };
  const watcher = watchRelayInterruptions({
    powerMonitor,
    net,
    client: { suspend: reason => calls.push(`suspend:${reason}`), resume: reason => calls.push(`resume:${reason}`) },
    timers: { setInterval: callback => { poll = callback; return 1; }, clearInterval: () => { poll = null; } },
  });
  return { powerMonitor, net, calls, poll: () => poll?.(), ...watcher };
}

test('スリープとオフラインを、別々の理由で伝える', () => {
  const t = setup();
  t.powerMonitor.emit('suspend');
  t.powerMonitor.emit('resume');
  t.net.online = false;
  t.poll();
  t.poll();
  t.net.online = true;
  t.poll();
  assert.deepEqual(t.calls, ['suspend:sleeping', 'resume:sleeping', 'suspend:offline', 'resume:offline']);
  t.stop();
  t.net.online = false;
  t.poll();
  assert.equal(t.calls.length, 4);
});

test('スリープから復帰した時にオフラインなら、復帰より先に伝える', () => {
  const t = setup();
  t.powerMonitor.emit('suspend');
  t.net.online = false;
  t.powerMonitor.emit('resume');
  assert.deepEqual(t.calls, ['suspend:sleeping', 'suspend:offline', 'resume:sleeping']);
});

test('監視の間隔を待たずに、回線の状態を伝えられる', () => {
  const t = setup();
  t.net.online = false;
  t.check();
  t.poll();
  assert.deepEqual(t.calls, ['suspend:offline']);
});

test('確かめた状態を返し、監視をやめた後は読みも伝えもしない', () => {
  const t = setup();
  assert.equal(t.check(), true);
  t.net.online = false;
  assert.equal(t.check(), false);
  t.net.online = true;
  assert.equal(t.check(), true);
  assert.deepEqual(t.calls, ['suspend:offline', 'resume:offline']);
  t.stop();
  t.net.isOnline = () => assert.fail('監視をやめた後は読まない');
  assert.equal(t.check(), false);
  assert.equal(t.calls.length, 2);
});

test('オフラインで起動した場合も、回線が戻ったことを伝える', () => {
  const t = setup({ online: false });
  t.net.online = true;
  t.poll();
  assert.deepEqual(t.calls, ['suspend:offline', 'resume:offline']);
});
