const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const register = require("../dist/hommyn");

function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const types = new Map();
  const client = Object.assign(new EventEmitter(), {
    start() {},
    stop() {},
    state: { online: false },
    snapshot() {
      return this.state;
    },
    command() {
      assert.fail("A startup replay must never write to the device");
    },
  });
  register({
    nodes: {
      createNode() {},
      registerType: (type, factory) => types.set(type, factory),
      getNode: () => ({ client }),
    },
    httpAdmin: { get() {} },
    auth: { needsPermission() {} },
  });
  return {
    client,
    create() {
      const sent = [];
      const node = Object.assign(new EventEmitter(), {
        status() {},
        send: ([msg]) => sent.push(msg),
      });
      types.get("hommyn-device").call(node, { name: "test", device: "shared" });
      return { node, sent };
    },
  };
}

test("Startup replays the latest snapshot once, without a write or an inject", (t) => {
  const { client, create } = fixture(t);
  const { node, sent } = create();
  client.state = { online: true, speed: 2 };
  client.emit("state", client.state);
  t.mock.timers.tick(7999);
  assert.equal(sent.length, 1);
  client.state = { online: true, speed: 3 };
  client.emit("state", client.state);
  t.mock.timers.tick(1);
  assert.deepEqual(sent[2], { topic: "test", payload: client.state });
  t.mock.timers.tick(30000);
  assert.equal(sent.length, 3);
  node.emit("close");
});

test("Redeploy cancels only the closed node's timer, even with a shared client", (t) => {
  const { client, create } = fixture(t);
  const first = create();
  const second = create();
  first.node.emit("close");
  t.mock.timers.tick(8000);
  assert.deepEqual(first.sent, []);
  assert.deepEqual(second.sent, [
    { topic: "test", payload: { online: false } },
  ]);
  client.state = { online: true, targetTemperature: 25 };
  client.emit("state", client.state);
  assert.deepEqual(second.sent[1].payload, client.state);
  assert.deepEqual(first.sent, []);
  second.node.emit("close");
});
