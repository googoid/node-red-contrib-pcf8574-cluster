const PCF8574Cluster = require('pcf8574cluster');
const i2c = require('i2c-bus');

const POLL_IN_PROGRESS = 'An other poll is in progress';
const POLL_RETRIES = 5;
const POLL_RETRY_DELAY = 5; // ms

const pool = new Map();

/**
 * An I2C bus that does one transfer at a time, in the order of the calls.
 * i2c-bus runs them on a thread pool, which does not guarantee the order; all
 * pins of an expander are one byte, so a late old byte would undo a change.
 */
class OrderedBus {
  constructor(number) {
    this._bus = i2c.openSync(number);
    this._last = Promise.resolve();
  }

  _run(method, args, callback) {
    this._last = this._last.then(
      () =>
        new Promise(resolve => {
          this._bus[method](...args, (...result) => {
            resolve();
            callback(...result);
          });
        })
    );
  }

  sendByteSync(address, byte) {
    this._bus.sendByteSync(address, byte);
  }

  sendByte(address, byte, callback) {
    this._run('sendByte', [address, byte], callback);
  }

  receiveByte(address, callback) {
    this._run('receiveByte', [address], callback);
  }

  /** Close after the transfers that are already waiting. */
  close() {
    this._last = this._last.then(() => this._bus.closeSync());

    return this._last;
  }
}

/**
 * One cluster of expanders, shared by all nodes that use the same
 * configuration node. A pin change is visible in getPinValue() at once, before
 * the transfer: flows read a pin and write the inverted value.
 */
class SharedCluster {
  constructor(config) {
    this._users = 0;
    this._inputs = Promise.resolve();
    this._bus = new OrderedBus(1);

    try {
      this._cluster = new PCF8574Cluster(
        this._bus,
        config.addresses,
        config.initialStates
      );

      // Every cluster-in node adds a listener
      this._cluster.setMaxListeners(0);

      (config.interrupts || []).forEach(({ index, pin }) =>
        this._cluster.enableInterrupt(index, pin)
      );
    } catch (err) {
      this._releaseHardware();
      throw err;
    }
  }

  inputPin(pin, inverted) {
    // One at a time: a poll is refused while another one runs
    const result = this._inputs.then(async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await this._cluster.inputPin(pin, inverted);
        } catch (err) {
          // An interrupt can start a poll at the same moment
          if (err !== POLL_IN_PROGRESS || attempt === POLL_RETRIES) {
            throw err;
          }

          await new Promise(resolve => setTimeout(resolve, POLL_RETRY_DELAY));
        }
      }
    });
    this._inputs = result.catch(() => {});

    return result;
  }

  async outputPin(pin, inverted, initialValue) {
    return this._cluster.outputPin(pin, inverted, initialValue);
  }

  /** Without a value the pin is toggled. */
  async setPin(pin, value) {
    return this._cluster.setPin(pin, value);
  }

  getPinValue(pin) {
    return this._cluster.getPinValue(pin);
  }

  on(event, listener) {
    this._cluster.on(event, listener);
  }

  removeListener(event, listener) {
    this._cluster.removeListener(event, listener);
  }

  _releaseHardware() {
    // PCF8574.disableInterrupt() unexports the GPIO but leaves the dead object
    // in its registry, so the next enableInterrupt() on that pin would fail.
    // Only stop watching: the GPIO stays exported and is used again.
    (this._cluster ? this._cluster._pcf_instances : []).forEach(pcf => {
      if (pcf._gpio) {
        pcf._gpio.unwatch(pcf._handleInterrupt);
        pcf._gpio.pcf8574UseCount--;
        pcf._gpio = null;
      }
    });

    return this._bus.close();
  }
}

/** Get the cluster of a configuration node; pair every call with release(). */
function acquire(id, config) {
  if (!config) {
    throw new Error('Cluster is not configured');
  }

  let cluster = pool.get(id);

  if (!cluster) {
    cluster = new SharedCluster(config);
    pool.set(id, cluster);
  }

  cluster._users++;

  return cluster;
}

/** The last user frees the interrupts and the I2C bus. */
async function release(id, cluster) {
  if (--cluster._users > 0) {
    return;
  }

  if (pool.get(id) === cluster) {
    pool.delete(id);
  }

  await cluster._inputs;
  await cluster._releaseHardware();
}

module.exports = { acquire, release };
