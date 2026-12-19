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

test("Both editor templates include English setup and runtime help", () => {
  const html = fs.readFileSync(
    path.join(__dirname, "../dist/hommyn.html"),
    "utf8",
  );
  for (const type of ["hommyn-config", "hommyn-device"]) {
    assert.ok(html.includes(`data-template-name="${type}"`));
    assert.ok(html.includes(`data-help-name="${type}"`));
  }
  assert.match(html, /Find devices/);
  assert.match(html, /Read only/);
  assert.match(html, /Device found/);
  assert.match(html, /Eight seconds after startup/);
  assert.doesNotMatch(html, /\p{Script=Cyrillic}/u);
});
