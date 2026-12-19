const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const dgram = require("node:dgram");
const { once } = require("node:events");
const { Client } = require("../dist/client");
const { advertisement } = require("../dist/discovery");

// An independent simulated appliance uses standard Node crypto and loopback only.
for (const [protocol, type, locked] of [
  [2, 69],
  [3, 15],
  [2, 78, true],
  [2, 78, false],
])
  test(
    "UDP v" +
      protocol +
      " type " +
      type +
      (locked ? " locked" : "") +
      " handshake, push, ACK and command validation",
    { timeout: 4500 },
    async (t) => {
      const udp = dgram.createSocket("udp4");
      udp.bind(0, "127.0.0.1");
      await once(udp, "listening");
      t.after(() => udp.close());
      const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
      const mac = "112233445566",
        token = crypto.randomBytes(16);
      const device = advertisement(
        {
          vendor: "RusClimate",
          devtype: String(type),
          macaddr: mac,
          protocol: String(protocol),
          curve: "29",
          public: Buffer.from(
            publicKey.export({ format: "jwk" }).x,
            "base64url",
          )
            .reverse()
            .toString("hex"),
        },
        "127.0.0.1",
        udp.address().port,
      );
      const readOnly = protocol === 3 || !!locked;
      const client = new Client(
        {
          readOnly,
          mac,
          fingerprint: device.fingerprint,
          link:
            "rusklimat://device-share/rusclimate/" +
            type +
            "/" +
            mac +
            "?token=" +
            token.toString("hex"),
        },
        async () => [device],
      );
      t.after(() => client.stop());
      let rx,
        tx,
        acked = false;
      function rotated(k, n) {
        return Buffer.from([...k.slice(n), ...k.slice(0, n)]);
      }
      const received = [];
      udp.on("message", (p, r) => {
        const send = (n, kind, ...bytes) => {
          const c = crypto.createCipheriv(
            "aes-128-cbc",
            rotated(tx, n % 16),
            rotated(rx, n >> 4),
          );
          const data = Buffer.concat([
            c.update(Buffer.of(n, ...bytes)),
            c.final(),
          ]);
          udp.send(
            Buffer.concat([Buffer.of(n, kind, data.length, 0), data]),
            r.port,
            r.address,
          );
        };
        if (p.length === 53) {
          const key = crypto.createPublicKey({
            format: "jwk",
            key: {
              kty: "OKP",
              crv: "X25519",
              x: Buffer.from(p.subarray(5, 37)).reverse().toString("base64url"),
            },
          });
          const shared = crypto.diffieHellman({ privateKey, publicKey: key });
          const material = crypto
            .createHash("sha256")
            .update(shared.reverse())
            .digest();
          tx = material.subarray(0, 16);
          rx = material.subarray(16);
          const dec = crypto
            .createDecipheriv("aes-128-cbc", rx, tx)
            .setAutoPadding(false);
          assert.deepEqual(
            Buffer.concat([dec.update(p.subarray(37)), dec.final()]),
            token,
          );
          send(0, 1, 0, protocol, 0, 1, 20, 0, ...token);
          return;
        }
        const n = p[0];
        const dec = crypto.createDecipheriv(
          "aes-128-cbc",
          rotated(rx, n % 16),
          rotated(tx, n >> 4),
        );
        const plain = Buffer.concat([dec.update(p.subarray(4)), dec.final()]);
        assert.equal(plain[0], n);
        if (p[1] === 0) {
          if (n === 0) send(37, 1, 1, type === 78 ? 7 : 1);
          if (n === 37) acked = true;
          return;
        }
        received.push(plain.subarray(1));
        send(n, 0);
        if (plain[1] === 15) send(38, 1, 15, plain[2]);
        if (type === 78) send(37 + n, 1, ...plain.subarray(1));
      });
      const waitFor = async (condition) => {
        for (let i = 0; i < 120; i++) {
          if (condition()) return;
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.fail("appliance timed out");
      };
      client.start();
      await waitFor(
        () => acked && client.snapshot().modeCode === (type === 78 ? 7 : 1),
      );
      if (readOnly) {
        assert.throws(() => client.command({ power: false }), /Read-only/);
        await new Promise((r) => setTimeout(r, 800));
        assert.equal(received.length, 0);
      } else if (type === 78) {
        client.command({ targetTemperature: 25 });
        await waitFor(() => client.snapshot().targetTemperature === 25);
        client.command({ mode: "eco" });
        await waitFor(() => client.snapshot().mode === "eco");
        client.command({ mode: "manual", targetTemperature: 25 });
        await waitFor(
          () => client.snapshot().mode === "manual" && received.length === 4,
        );
        assert.deepEqual(
          received.map((x) => [...x]),
          [
            [2, 25, 0],
            [1, 1],
            [1, 7],
            [2, 25, 0],
          ],
        );
      } else {
        client.command({ mode: "manual", speed: 4 });
        assert.throws(() => client.command({ speed: 2 }), /pending/);
        await waitFor(() => client.snapshot().speed === 4);
        assert.deepEqual(
          received.map((b) => b[0]),
          [128, 1, 15],
        );
      }
      client.stop();
      assert.deepEqual(client.snapshot(), { online: false });
    },
  );
