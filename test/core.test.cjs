const { test } = require("node:test");
const assert = require("node:assert/strict");
const { advertisement } = require("../dist/discovery");
const { credential, session } = require("../dist/wire");
const { DeviceState } = require("../dist/profiles");
const { Client } = require("../dist/client");
const crypto = require("node:crypto");
const dgram = require("node:dgram");
const { once } = require("node:events");
const mac = "010203040506",
  type = 69;
const txt = {
  vendor: "RusClimate",
  macaddr: mac,
  devtype: "69",
  protocol: "2",
  curve: "29",
  public: "ab".repeat(32),
};
const link =
  "rusklimat://device-share/rusclimate/69/" + mac + "?token=" + "9c".repeat(16);
test("Only supported encrypted advertisements", () => {
  const ad = advertisement(txt, "192.168.1.1", 41122);
  assert.equal(ad.type, 69);
  assert.equal(ad.fingerprint.length, 64);
  assert.equal(
    advertisement({ ...txt, protocol: "1" }, "192.168.1.1", 41122),
    undefined,
  );
  assert.equal(
    advertisement({ ...txt, public: "" }, "192.168.1.1", 41122),
    undefined,
  );
});
test("Share links are bound to model and MAC, errors redact the URL", () => {
  assert.equal(credential(link, { mac, type }).length, 16);
  for (const bad of [
    link.replace("/69/", "/15/"),
    link.replace(mac, "020203040506"),
    link.slice(0, -1),
    "invalid",
  ]) {
    assert.throws(() => credential(bad, { mac, type }), {
      message: "Invalid share URL or wrong device",
    });
  }
});
test("Reject malformed datagrams", () => {
  const wire = session(txt.public, credential(link, { mac, type }));
  for (const packet of [
    Buffer.of(1),
    Buffer.of(0, 1, 1, 0),
    Buffer.alloc(20),
    Buffer.of(0, 1, 0, 0),
  ])
    assert.equal(wire.decode(packet), undefined);
});
test("Breezer modes, sensors, ranges and extension bytes", () => {
  const s = new DeviceState(69);
  assert.throws(() => s.commands({ speed: 4 }));
  s.receive(Buffer.of(1, 1));
  assert.deepEqual(
    s.commands({ mode: "manual", speed: 4, targetTemperature: 22 }),
    [Buffer.of(1, 1), Buffer.of(15, 4), Buffer.of(2, 22, 0)],
  );
  assert.throws(() => s.commands({ power: false, speed: 5 }));
  assert.throws(() => s.commands({ speed: 0 }));
  assert.throws(() => s.commands({ mode: "auto", speed: 2 }));
  s.receive(Buffer.of(20, 3, 160));
  assert.equal(s.values.currentTemperature, -3.32);
  s.receive(Buffer.of(22, 0xac, 2));
  assert.equal(s.values.co2, 684);
  s.receive(Buffer.of(66, 0, 0, 0));
  assert.throws(() => s.commands({ mode: "auto" }));
  assert.throws(() => s.commands({ targetTemperature: 20 }));
  s.receive(Buffer.of(66, 1, 1, 3, 0, 99));
  assert.deepEqual(s.commands({ nightSpeed: 2 }), [
    Buffer.of(66, 1, 1, 2, 0, 99),
  ]);
});
test("AC preserves unknown group fields and validates before dispatch", () => {
  const s = new DeviceState(15);
  assert.throws(() => s.commands({ swingHorizontal: 4 }));
  s.receive(Buffer.of(66, 0, 4, 0, 1, 0, 42));
  assert.deepEqual(s.commands({ swingVertical: 3, energySaving: false }), [
    Buffer.of(66, 0, 4, 3, 0, 0, 42),
  ]);
  assert.deepEqual(s.commands({ mode: "cool", targetTemperature: 24 }), [
    Buffer.of(1, 2),
    Buffer.of(2, 24, 0),
  ]);
  for (const v of [
    { power: true, targetTemperature: 40 },
    { mode: "cool", power: false },
    { power: true, xyz: true },
    { power: 1 },
    { speed: 2.5 },
    {},
    null,
  ])
    assert.throws(() => s.commands(v));
});
test("Unknown models cannot accept writes", () => {
  for (const id of [999]) {
    const s = new DeviceState(id);
    s.receive(Buffer.of(20, 23, 50));
    assert.equal(s.values.currentTemperature, 23.5);
    assert.throws(() => s.commands({ power: true }), /Read-only/);
  }
});
test("A rotated key is accepted after the token handshake", async (t) => {
  const udp = dgram.createSocket("udp4");
  udp.bind(0, "127.0.0.1");
  await once(udp, "listening");
  t.after(() => udp.close());
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const device = advertisement(
    {
      vendor: "RusClimate",
      devtype: String(type),
      macaddr: mac,
      protocol: "2",
      curve: "29",
      public: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url")
        .reverse()
        .toString("hex"),
    },
    "127.0.0.1",
    udp.address().port,
  );
  const client = new Client(
    { mac, link, fingerprint: "stale", readOnly: true },
    async () => [device],
  );
  t.after(() => client.stop());
  const status = [];
  client.on("status", (s) => status.push(s));
  udp.on("message", (p, r) => {
    if (p.length !== 53) return;
    const key = crypto.createPublicKey({
      format: "jwk",
      key: {
        kty: "OKP",
        crv: "X25519",
        x: Buffer.from(p.subarray(5, 37)).reverse().toString("base64url"),
      },
    });
    const shared = crypto.diffieHellman({ privateKey, publicKey: key });
    const digest = crypto
      .createHash("sha256")
      .update(shared.reverse())
      .digest();
    const c = crypto.createCipheriv(
      "aes-128-cbc",
      digest.subarray(0, 16),
      digest.subarray(16),
    );
    const body = Buffer.concat([
      Buffer.of(0, 2, 0, 1, 20, 0),
      Buffer.from("9c".repeat(16), "hex"),
    ]);
    const data = Buffer.concat([
      c.update(Buffer.concat([Buffer.of(0), body])),
      c.final(),
    ]);
    udp.send(
      Buffer.concat([Buffer.of(0, 1, data.length, 0), data]),
      r.port,
      r.address,
    );
  });
  const waitFor = async (condition) => {
    for (let i = 0; i < 120; i++) {
      if (condition()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail("appliance timed out");
  };
  client.start();
  await waitFor(() => client.snapshot().online);
  assert.ok(status.includes("key-rotated"));
  assert.equal(status[status.length - 1], "online");
  assert.equal(client.settings.fingerprint, device.fingerprint);
});

test("An endpoint that does not know the token reports key-changed", async (t) => {
  const udp = dgram.createSocket("udp4");
  udp.bind(0, "127.0.0.1");
  await once(udp, "listening");
  t.after(() => udp.close());
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const device = advertisement(
    {
      vendor: "RusClimate",
      devtype: String(type),
      macaddr: mac,
      protocol: "2",
      curve: "29",
      public: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url")
        .reverse()
        .toString("hex"),
    },
    "127.0.0.1",
    udp.address().port,
  );
  const client = new Client(
    { mac, link, fingerprint: "stale", readOnly: true },
    async () => [device],
  );
  t.after(() => client.stop());
  const status = [];
  client.on("status", (s) => status.push(s));
  // Reply as a session endpoint that does not know the token: zeroed MAC.
  udp.on("message", (p, r) => {
    if (p.length !== 53) return;
    const key = crypto.createPublicKey({
      format: "jwk",
      key: {
        kty: "OKP",
        crv: "X25519",
        x: Buffer.from(p.subarray(5, 37)).reverse().toString("base64url"),
      },
    });
    const shared = crypto.diffieHellman({ privateKey, publicKey: key });
    const digest = crypto
      .createHash("sha256")
      .update(shared.reverse())
      .digest();
    const c = crypto.createCipheriv(
      "aes-128-cbc",
      digest.subarray(0, 16),
      digest.subarray(16),
    );
    const data = Buffer.concat([
      c.update(Buffer.concat([Buffer.of(0), Buffer.alloc(31)])),
      c.final(),
    ]);
    udp.send(
      Buffer.concat([Buffer.of(0, 1, data.length, 0), data]),
      r.port,
      r.address,
    );
  });
  client.start();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(status[status.length - 1], "key-changed");
  assert.deepEqual(client.snapshot(), { online: false });
});
test("Unconfigured node waits for Share URL without sending requests", async () => {
  let calls = 0;
  const client = new Client(
    { mac: "", link: "", fingerprint: "", readOnly: true },
    async () => {
      calls++;
      return [];
    },
  );
  const events = [];
  client.on("status", (s) => events.push(s));
  client.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["awaiting-link"]);
  assert.equal(calls, 0);
  client.stop();
});
test("Type 78 reports temperatures without inferring the sensor, relay or humidity", () => {
  const state = new DeviceState(78);
  for (const frame of [
    [1, 7],
    [2, 25, 0],
    [20, 25, 40],
    [7, 0],
  ])
    state.receive(Buffer.from(frame));
  assert.equal(state.receive(Buffer.of(19, 0, 0)), false);
  assert.equal(state.receive(Buffer.of(19, 21, 50)), false);
  assert.deepEqual(state.values, {
    modeCode: 7,
    mode: "manual",
    power: true,
    currentTemperature: 25.4,
    targetTemperature: 25,
    errorCode: 0,
  });
  state.receive(Buffer.of(1, 8));
  assert.equal(state.values.mode, "unknown");
  assert.equal(state.values.modeCode, 8);
  assert.equal(state.values.power, undefined);
  assert.throws(() => state.commands({ targetTemperature: 26 }), /manual/);
  const other = new DeviceState(69);
  other.receive(Buffer.of(19, 55, 0));
  assert.equal(other.values.humidity, 55);
});
test("Thermostat 78 follows reported modes independently of fractional setpoints", () => {
  const s = new DeviceState(78);
  const target = (degree, hundredths) =>
    s.receive(Buffer.of(2, degree, hundredths));
  const mode = (code, name, power = true) => {
    s.receive(Buffer.of(1, code));
    assert.equal(s.values.modeCode, code);
    assert.equal(s.values.mode, name);
    assert.equal(s.values.power, power);
    assert.equal(s.values.heating, undefined);
  };
  mode(7, "manual");
  target(25, 70);
  assert.equal(s.values.targetTemperature, 25.7);
  target(10, 0);
  assert.equal(s.values.mode, "manual");
  mode(2, "comfort");
  mode(1, "eco");
  assert.equal(s.values.targetTemperature, 10);
  target(25, 20);
  mode(7, "manual");
  mode(0, "off", false);
  assert.equal(s.values.targetTemperature, 25.2);
  mode(7, "manual");
  target(5, 0);
  mode(4, "antiFrost");
  target(10, 0);
  mode(3, "turbo");
  target(25, 10);
  mode(7, "manual");
  mode(5, "schedule");
  target(24, 70);
  mode(7, "manual");
  assert.equal(s.values.targetTemperature, 24.7);
  s.receive(Buffer.of(1, 6));
  assert.equal(s.values.mode, "unknown");
  assert.equal("power" in s.values, false);
  assert.equal(s.supportsWrites, true);
  assert.deepEqual(s.commands({ mode: "manual", targetTemperature: 25 }), [
    Buffer.of(1, 7),
    Buffer.of(2, 25, 0),
  ]);
});
test("Thermostat writes validate the entire batch and preserve presets", () => {
  const s = new DeviceState(78);
  assert.deepEqual(s.commands({ power: false }), [Buffer.of(1, 0)]);
  assert.deepEqual(s.commands({ power: true }), [Buffer.of(1, 7)]);
  assert.deepEqual(s.commands({ mode: "eco" }), [Buffer.of(1, 1)]);
  for (const bad of [
    { mode: "vacation" },
    { mode: "unknown" },
    { mode: "eco", targetTemperature: 25 },
    { mode: "manual", power: false },
    { power: true, mode: "off" },
    { mode: "manual", speed: 2 },
    { targetTemperature: 25 },
  ])
    assert.throws(() => s.commands(bad));
  s.receive(Buffer.of(1, 7));
  for (const t of [NaN, Infinity, -1, 4.9, 45.1, "25", 25.01, null])
    assert.throws(() => s.commands({ targetTemperature: t }));
  for (let n = 50; n <= 450; n++) {
    const [b] = s.commands({ targetTemperature: n / 10 });
    const receiver = new DeviceState(78);
    receiver.receive(b);
    assert.equal(receiver.values.targetTemperature, n / 10);
  }
  assert.equal(s.values.targetTemperature, undefined);
});
test("Thermostat diagnostics exclude setup frames and never imply relay state", () => {
  const s = new DeviceState(78);
  for (const code of [0, 128, 130, 133, 135, 141, 255, 1, 20, 52])
    s.receive(Buffer.of(code, 1));
  s.receive(Buffer.of(66, 1, 0, 1));
  assert.deepEqual(s.thermostatReports(), {
    1: [1],
    20: [1],
    52: [1],
    66.1: [0, 1],
  });
  assert.equal(s.values.heating, undefined);
});
test("Thermostat trace is bounded, excludes handshake and hides configuration payloads", () => {
  const s = new DeviceState(78);
  for (let i = 0; i < 38; i++) s.receive(Buffer.of(20, 25, 10));
  for (const pkt of [
    [0, 1],
    [255],
    [133, 1],
    [66, 0, 1, 2],
    [193, 1],
    [193, 0],
    [2, 25, 0],
  ])
    s.receive(Buffer.from(pkt));
  const trace = s.thermostatTrace();
  assert.equal(trace.length, 32);
  assert.deepEqual(
    trace.slice(-5).map((x) => x.slice(1)),
    [
      [133, 1],
      [66, 3, 0],
      [193, 1, 1],
      [193, 1, 0],
      [2, 2],
    ],
  );
  assert.throws(() => new DeviceState(15).thermostatTrace());
});
test("Thermostat trace includes short program reports above group 7", () => {
  const s = new DeviceState(78);
  s.receive(Buffer.of(66, 10, 1));
  s.receive(Buffer.of(66, 9, 0, 1));
  assert.deepEqual(
    s.thermostatTrace().map((r) => r.slice(1)),
    [
      [66, 2, 10, 1],
      [66, 3, 9],
    ],
  );
  assert.deepEqual(s.thermostatReports(), { "66.10": [1] });
});
test("Type 78: identical setpoints can indicate idle or heating depending on group 10", () => {
  const s = new DeviceState(78);
  const heat = (v) => s.receive(Buffer.of(0x42, 0x0a, v));
  s.receive(Buffer.of(1, 7));
  s.receive(Buffer.of(20, 25, 20));
  assert.equal(s.values.heating, undefined);
  assert.equal(heat(0), true);
  s.receive(Buffer.of(2, 25, 30));
  assert.equal(s.values.heating, false);
  s.receive(Buffer.of(2, 26, 0));
  assert.equal(s.values.heating, false);
  assert.equal(heat(1), true);
  assert.equal(heat(1), false);
  s.receive(Buffer.of(2, 25, 30));
  assert.equal(s.values.heating, true);
  assert.equal(s.values.currentTemperature, 25.2);
  s.receive(Buffer.of(66, 9, 0));
  assert.equal(s.values.heating, true);
  s.receive(Buffer.of(2, 24, 0));
  assert.equal(heat(0), true);
  s.receive(Buffer.of(2, 25, 0));
  assert.equal(s.values.heating, false);
  assert.equal(s.values.power, true);
  assert.throws(() => s.commands({ heating: true }), /read-only/);
  assert.equal(heat(2), true);
  assert.equal(s.values.heating, undefined);
  heat(1);
  s.receive(Buffer.of(66, 10, 0, 1));
  assert.equal(s.values.heating, undefined);
  for (const type of [69, 15, 999]) {
    const other = new DeviceState(type);
    other.receive(Buffer.of(66, 10, 1));
    assert.equal(other.values.heating, undefined);
  }
});
