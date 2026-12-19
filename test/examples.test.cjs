const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const pkg = require("../package.json");
const { DeviceState } = require("../dist/profiles");

const dir = path.join(__dirname, "../examples");
const files = fs
  .readdirSync(dir)
  .filter((file) => file.endsWith(".json"))
  .sort();
const flows = files.map((name) =>
  JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")),
);

test("Examples ship in the package and can be imported together", () => {
  assert.ok(pkg.files.includes("examples"));
  assert.ok(pkg["node-red"].version);
  assert.ok(flows.length >= 4);
  const ids = flows.flat().map((n) => n.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const flow of flows) {
    const byId = new Map(flow.map((n) => [n.id, n]));
    const device = flow.find((n) => n.type === "hommyn-device");
    const config = byId.get(device.device);
    assert.equal(config.type, "hommyn-config");
    assert.equal(config.readOnly, true);
    assert.equal(config.mac, "");
    assert.equal(config.fingerprint, "");
    assert.doesNotMatch(
      JSON.stringify(flow),
      /"credentials"|device-share|[?&]token=/i,
    );
    for (const n of flow) {
      if (n.z) assert.equal(byId.get(n.z)?.type, "tab");
      for (const to of n.wires?.flat() || []) assert.ok(byId.has(to));
      if (n.type === "inject") {
        assert.equal(n.once, false);
        assert.equal(n.repeat, "");
        assert.equal(n.crontab, "");
        assert.equal(n.payloadType, "json");
        assert.deepEqual(n.wires, [[device.id]]);
      }
    }
    assert.equal(device.wires.length, 2);
    for (const output of device.wires)
      assert.ok(output.some((id) => byId.get(id).type === "debug"));
  }
});

test("Example buttons use supported commands and diagnostics", () => {
  const commands = flows.map((flow) =>
    flow.filter((n) => n.type === "inject").map((n) => JSON.parse(n.payload)),
  );
  for (const [first] of commands)
    assert.deepEqual(first, { action: "getState" });
  const [monitor, breezer, ac, thermostat] = commands;
  assert.equal(monitor.length, 1);
  assert.deepEqual(thermostat.slice(1), [{ action: "getThermostatReports" }]);
  for (const [type, inputs] of [
    [69, breezer],
    [15, ac],
  ]) {
    assert.ok(inputs.length > 1);
    for (const input of inputs.slice(1))
      assert.ok(new DeviceState(type).commands(input).length);
  }
});

test("Thermostat example keeps pending and offline states distinct from idle", () => {
  const fn = flows
    .flat()
    .find((n) => n.type === "function" && n.name === "Heating status");
  const run = (payload) =>
    vm.runInNewContext(`(function(msg){${fn.func}})(msg)`, { msg: { payload } })
      .payload;
  assert.equal(run({ online: false, heating: true }), "Offline");
  assert.equal(
    run({ online: true, power: true }),
    "Waiting for a heating report",
  );
  assert.equal(run({ online: true, heating: false }), "Idle");
  assert.equal(run({ online: true, heating: true }), "Heating");
});
