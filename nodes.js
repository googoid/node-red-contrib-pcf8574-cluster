const { acquire, release } = require('./cluster');

module.exports = RED => {
  function toError(err) {
    return err instanceof Error ? err : new Error(String(err));
  }

  function ClusterInNode(n) {
    RED.nodes.createNode(this, n);

    const node = this;
    const cluster = acquire(n.cluster, RED.nodes.getNode(n.cluster));

    function onClusterInput(msg) {
      if (msg.pin != n.pin) {
        return;
      }

      node.send({ payload: msg });
    }

    cluster.on('input', onClusterInput);
    cluster
      .inputPin(n.pin, n.inverted)
      .catch(err => node.error(toError(err)));

    node.on('close', done => {
      cluster.removeListener('input', onClusterInput);
      release(n.cluster, cluster).then(() => done(), done);
    });
  }

  RED.nodes.registerType('cluster-in', ClusterInNode);

  function ClusterOutNode(n) {
    RED.nodes.createNode(this, n);

    const node = this;
    const cluster = acquire(n.cluster, RED.nodes.getNode(n.cluster));

    cluster
      .outputPin(n.pin, n.inverted, n.initialValue)
      .catch(err => node.error(toError(err)));

    node.on('input', (msg, send, done) => {
      // No value means toggle
      const value =
        msg.payload === undefined || msg.payload === null
          ? undefined
          : msg.payload.value;

      cluster.setPin(n.pin, value).then(
        () => done(),
        err => done(toError(err))
      );
    });

    // Turn off only this node's pin: other nodes may stay deployed
    node.on('close', done => {
      cluster
        .setPin(n.pin, false)
        .catch(err => node.error(toError(err)))
        .then(() => release(n.cluster, cluster))
        .then(() => done(), done);
    });
  }

  RED.nodes.registerType('cluster-out', ClusterOutNode);

  function PinValueNode(n) {
    RED.nodes.createNode(this, n);

    const node = this;
    const cluster = acquire(n.cluster, RED.nodes.getNode(n.cluster));

    node.on('input', (msg, send, done) => {
      if (typeof msg.payload !== 'object' || msg.payload === null) {
        msg.payload = {};
      }

      msg.payload.pin_number = parseInt(n.pin);
      msg.payload.pin_value = cluster.getPinValue(n.pin);

      send(msg);
      done();
    });

    node.on('close', done => {
      release(n.cluster, cluster).then(() => done(), done);
    });
  }

  RED.nodes.registerType('pin-value', PinValueNode);
};
