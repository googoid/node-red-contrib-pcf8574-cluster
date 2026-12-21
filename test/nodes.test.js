const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

// Fake hardware: the real pcf8574 and pcf8574cluster run on top of it
const chips = {}; // address -> last written byte
let writeDelays = [];
let openBuses = 0;
const gpios = {};

const i2cBus = {
  openSync() {
    openBuses++;
    return {
      sendByteSync: (address, byte) => (chips[address] = byte),
      sendByte(address, byte, cb) {
        setTimeout(() => {
          chips[address] = byte;
          cb(null);
        }, writeDelays.shift() || 0);
      },
      receiveByte: (address, cb) => setImmediate(cb, null, chips[address]),
      closeSync: () => openBuses--
    };
  }
};

class Gpio {
  constructor(pin) {
    this.listeners = [];
    gpios[pin] = this;
  }
  watch(cb) {
    this.listeners.push(cb);
  }
  unwatch(cb) {
    this.listeners = this.listeners.filter(l => l !== cb);
  }
  unexport() {
    throw new Error('must stay exported');
  }
}

const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'i2c-bus') return i2cBus;
  if (request === 'onoff') return { Gpio };
  return load.call(this, request, ...rest);
};

const types = {};
const config = {
  addresses: [32, 33],
  initialStates: [true, true],
  interrupts: [{ index: 1, pin: 517 }, { index: 2, pin: 517 }]
};
require('../nodes')({
  nodes: {
    registerType: (name, ctor) => (types[name] = ctor),
    getNode: id => (id === 'missing' ? null : config),
    createNode(node) {
      const emitter = new EventEmitter();
      node.sent = [];
      node.errors = [];
      node.on = emitter.on.bind(emitter);
      node.send = msg => node.sent.push(msg);
      node.error = err => node.errors.push(err);
      node.input = msg =>
        new Promise((resolve, reject) =>
          emitter.emit('input', msg, node.send, e => (e ? reject(e) : resolve()))
        );
      node.close = () => new Promise(resolve => emitter.emit('close', resolve));
    }
  }
});

const create = (type, props) => new types[type]({ cluster: 'c', ...props });
const out = pin =>
  create('cluster-out', { pin, inverted: true, initialValue: false });
const settle = () => new Promise(resolve => setTimeout(resolve, 60));

beforeEach(() => (writeDelays = []));

test('redeploying one output leaves the other relays alone', async () => {
  const [a, b] = [out('1'), out('2')];
  await a.input({ payload: { value: true } });
  await b.input({ payload: { value: true } });
  assert.strictEqual(chips[32], 0b11111100);

  await a.close();
  assert.strictEqual(chips[32], 0b11111101, 'only pin 1 is off');

  const again = out('1');
  await again.input({ payload: { value: true } });
  assert.strictEqual(chips[32], 0b11111100, 'the state is shared');

  await Promise.all([again.close(), b.close()]);
  assert.strictEqual(chips[32], 0b11111111);
  assert.strictEqual(openBuses, 0);
});

test('writes to one expander keep their order', async () => {
  const nodes = ['1', '2', '3'].map(out);
  await settle();
  writeDelays = [30, 10, 0];
  await Promise.all(nodes.map(n => n.input({ payload: { value: true } })));
  assert.strictEqual(chips[32], 0b11111000);
  await Promise.all(nodes.map(n => n.close()));
});

test('a change is visible at once, before the bus transfer', async () => {
  const [relay, reader] = [out('1'), create('pin-value', { pin: '1' })];
  await settle();
  writeDelays = [30];
  const write = relay.input({ payload: { value: true } });
  await reader.input({ payload: {} });
  assert.strictEqual(reader.sent[0].payload.pin_value, true);
  assert.strictEqual(chips[32], 0b11111111, 'not transferred yet');
  await write;
  await Promise.all([relay.close(), reader.close()]);
});

test('a message without a value toggles', async () => {
  const node = out('9');
  await node.input({ payload: {} });
  assert.strictEqual(chips[33], 0b11111110);
  await node.input({});
  assert.strictEqual(chips[33], 0b11111111);
  await node.close();
});

test('inputs report changes, also after a full redeploy', async () => {
  for (let round = 0; round < 2; round++) {
    const nodes = ['1', '2', '10'].map(pin =>
      create('cluster-in', { pin, inverted: false })
    );
    await settle();
    nodes.forEach(n => assert.deepStrictEqual([n.errors, n.sent], [[], []]));
    assert.strictEqual(gpios[517].listeners.length, 2);

    chips[32] = 0b11111101; // pin 2 pressed
    gpios[517].listeners.forEach(cb => cb());
    await settle();
    assert.deepStrictEqual(nodes.map(n => n.sent.length), [0, 1, 0]);
    assert.strictEqual(nodes[1].sent[0].payload.value, false);
    assert.strictEqual(nodes[1].sent[0].payload.pin, 2);

    await Promise.all(nodes.map(n => n.close()));
    assert.strictEqual(gpios[517].listeners.length, 0);
    assert.strictEqual(openBuses, 0);
  }
});

test('pin-value reads the state; a missing cluster is an error', async () => {
  const [relay, reader] = [out('1'), create('pin-value', { pin: '1' })];
  await relay.input({ payload: { value: true } });
  await reader.input({ payload: 'x' });
  assert.deepStrictEqual(reader.sent[0].payload, {
    pin_number: 1,
    pin_value: true
  });
  await Promise.all([relay.close(), reader.close()]);
  assert.throws(
    () => create('cluster-out', { cluster: 'missing', pin: '1' }),
    /not configured/
  );
});
