const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("Palette shows Hommyn Device under Hommyn and keeps credentials in config", () => {
  const html = fs.readFileSync(
    path.join(__dirname, "../dist/hommyn.html"),
    "utf8",
  );
  const script = html.match(
    /<script type="text\/javascript">([\s\S]+?)<\/script>/,
  )[1];
  const types = new Map();
  vm.runInNewContext(script, {
    RED: {
      nodes: { registerType: (type, options) => types.set(type, options) },
    },
  });
  const device = types.get("hommyn-device");
  assert.equal(device.category, "Hommyn");
  assert.equal(device.paletteLabel, "Hommyn Device");
  assert.equal(device.defaults.device.type, "hommyn-config");
  const config = types.get("hommyn-config");
  assert.equal(config.category, "config");
  assert.equal(config.credentials.link.type, "password");
});
