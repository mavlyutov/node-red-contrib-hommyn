const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ConnectionManager } = require("../dist/connection-manager");
const { Client } = require("../dist/client");

const mac = "112233445566";
const device = { mac, ip: "127.0.0.1", port: 41000 };
const settle = () => new Promise((resolve) => setImmediate(resolve));

function fixture(t, lookup = async () => [device]) {
  const events = [],
    connections = [];
  let calls = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const manager = new ConnectionManager(
    mac,
    {
      status: (name) => events.push(name),
      connect: (d) => connections.push(d),
      disconnect() {},
      offline: () => events.push("offline"),
    },
    () => lookup(++calls),
  );
  t.after(() => manager.stop());
  return { manager, events, connections, calls: () => calls };
}

test("Discovery retries double to five minutes and continue at the cap", async (t) => {
  const { manager, calls, events } = fixture(t, async (n) => {
    if (n % 2) throw new Error("mDNS unavailable");
    return [{ ...device, mac: "112233445577" }];
  });
  manager.start(true);
  await settle();
  assert.equal(calls(), 1);
  for (const seconds of [5, 10, 20, 40, 80, 160, 300, 300, 300]) {
    const n = calls();
    assert.deepEqual(events.slice(-3), [
      "discovering",
      n % 2 ? "discovery-error" : "not-found",
      "offline",
    ]);
    manager.start(true);
    t.mock.timers.tick(seconds * 1000 - 1);
    assert.equal(calls(), n);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(calls(), n + 1);
  }
  manager.stop();
  t.mock.timers.tick(600000);
  assert.equal(calls(), 10);
});

test("Rediscovery uses fresh endpoints and resets backoff only on success", async (t) => {
  const { manager, connections, calls } = fixture(t, async (n) => [
    { ...device, port: 41000 + n },
  ]);
  manager.start(true);
  await settle();
  for (const [cause, seconds] of [
    ["timeout", 5],
    ["network-error", 10],
    ["send-error", 20],
  ]) {
    const n = calls();
    manager.failed(cause);
    manager.failed("timeout");
    t.mock.timers.tick(seconds * 1000 - 1);
    assert.equal(calls(), n);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(calls(), n + 1);
  }
  manager.connected();
  assert.equal(manager.online, true);
  manager.failed("rejected");
  assert.equal(manager.online, false);
  t.mock.timers.tick(5000);
  await settle();
  assert.deepEqual(
    connections.map((d) => d.port),
    [41001, 41002, 41003, 41004, 41005],
  );
});

test("Closing during discovery ignores stale results and errors after restart", async (t) => {
  const pending = [];
  const { manager, connections, events, calls } = fixture(
    t,
    () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  );
  manager.start(true);
  manager.stop();
  manager.start(true);
  manager.stop();
  manager.start(true);
  pending[2].resolve([device]);
  await settle();
  manager.connected();
  pending[0].resolve([device]);
  pending[1].reject(new Error("stale"));
  await settle();
  t.mock.timers.tick(600000);
  assert.deepEqual(connections, [device]);
  assert.equal(calls(), 3);
  assert.deepEqual(events, [
    "discovering",
    "discovering",
    "discovering",
    "online",
  ]);
});

test("Authentication and configuration errors do not schedule retries", async (t) => {
  const { manager, calls, events } = fixture(t);
  for (const cause of [
    "awaiting-link",
    "check-credentials",
    "key-changed",
    "auth-failed",
    "rejected",
  ]) {
    manager.start(cause !== "awaiting-link");
    await settle();
    if (cause !== "awaiting-link") manager.failed(cause);
    const n = calls();
    manager.start(true);
    t.mock.timers.tick(600000);
    await settle();
    assert.equal(calls(), n);
    assert.deepEqual(events.slice(-2), [cause, "offline"]);
    manager.stop();
  }
});

test("A transient failure does not turn a changed device key into a retryable session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const client = new Client(
    { mac, link: "test", readOnly: true, fingerprint: "expected" },
    async () =>
      ++calls === 1 ? [] : [{ ...device, fingerprint: "unexpected" }],
  );
  t.after(() => client.stop());
  const events = [];
  client.on("status", (s) => events.push(s));
  client.start();
  await settle();
  t.mock.timers.tick(5000);
  await settle();
  t.mock.timers.tick(600000);
  await settle();
  assert.equal(calls, 2);
  assert.deepEqual(events, [
    "discovering",
    "not-found",
    "discovering",
    "key-changed",
  ]);
  assert.deepEqual(client.snapshot(), { online: false });
  assert.throws(() => client.command({ power: true }), /offline/);
});
