const PCF8574Cluster = require('pcf8574cluster');
const i2c = require('i2c-bus');

const POLL_IN_PROGRESS = 'An other poll is in progress';
const POLL_RETRIES = 5;
const POLL_RETRY_DELAY = 5; // ms

const pool = new Map();

/**
 * One cluster of expanders, shared by all nodes that use the same
 * configuration node.
 *
 * All pins of an expander are written as one byte, so writes must reach the
 * bus in the order they were made: i2c-bus runs them on a thread pool, which
 * does not guarantee that. `_enqueue` does.
 */
class SharedCluster {
  constructor(config) {
    this._users = 0;
    this._queue = Promise.resolve();
    this._bus = i2c.openSync(1);

    try {
      this._cluster = new PCF8574Cluster(
        this._bus,
        config.addresses,
        config.initialStates
      );

      (config.interrupts || []).forEach(({ index, pin }) =>
        this._cluster.enableInterrupt(index, pin)
      );
    } catch (err) {
      this._releaseHardware();
      throw err;
    }
  }

  _enqueue(operation) {
    const result = this._queue.then(operation);
    this._queue = result.catch(() => {});

    return result;
  }

  inputPin(pin, inverted) {
    return this._enqueue(async () => {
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
  }

  outputPin(pin, inverted, initialValue) {
    return this._enqueue(() =>
      this._cluster.outputPin(pin, inverted, initialValue)
    );
  }

  /** Without a value the pin is toggled. */
  setPin(pin, value) {
    return this._enqueue(() => this._cluster.setPin(pin, value));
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

    this._bus.closeSync();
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

  await cluster._queue;
  cluster._releaseHardware();
}

module.exports = { acquire, release };
