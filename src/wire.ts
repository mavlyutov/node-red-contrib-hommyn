import {
  createPublicKey,
  generateKeyPairSync,
  diffieHellman,
  createHash,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
import { cleanMac, Device } from "./discovery";

export function credential(link: string, device: Pick<Device, "mac" | "type">) {
  try {
    const url = new URL(link.trim());
    const [mac, type, vendor] = url.pathname
      .replace(/\/$/, "")
      .split("/")
      .reverse();
    const token = url.searchParams.get("token") ?? "";
    if (
      vendor.toLowerCase() === "rusclimate" &&
      Number(type) === device.type &&
      cleanMac(decodeURIComponent(mac)) === device.mac &&
      /^[0-9a-f]{32}$/i.test(token) &&
      !/^0+$/.test(token)
    )
      return Buffer.from(token, "hex");
  } catch {}
  throw new Error("Invalid share URL or wrong device");
}
function frame(seq: number, kind: number, data: Buffer) {
  const out = Buffer.alloc(4 + data.length);
  out[0] = seq;
  out[1] = kind;
  out.writeUInt16LE(data.length, 2);
  data.copy(out, 4);
  return out;
}
function rotate(key: Buffer, n: number) {
  return Buffer.concat([key.subarray(n), key.subarray(0, n)]);
}
// Syncleo uses big-endian wire keys. Cryptographic operations are provided by Node.
export function session(remote: string, token: Buffer) {
  if (!/^[a-f0-9]{64}$/i.test(remote) || token.length !== 16)
    throw new Error("Invalid session parameters");
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const peer = createPublicKey({
    format: "jwk",
    key: {
      kty: "OKP",
      crv: "X25519",
      x: Buffer.from(remote, "hex").reverse().toString("base64url"),
    },
  });
  const shared = diffieHellman({ publicKey: peer, privateKey });
  const digest = createHash("sha256").update(shared.reverse()).digest();
  const rx = digest.subarray(0, 16),
    tx = digest.subarray(16);
  const cipher = createCipheriv("aes-128-cbc", tx, rx).setAutoPadding(false);
  const pub = Buffer.from(
    publicKey.export({ format: "jwk" }).x!,
    "base64url",
  ).reverse();
  const hello = frame(
    0,
    1,
    Buffer.concat([Buffer.of(0), pub, cipher.update(token), cipher.final()]),
  );
  return {
    hello,
    encode(seq: number, kind: number, body: Buffer) {
      const enc = createCipheriv(
        "aes-128-cbc",
        rotate(tx, seq & 15),
        rotate(rx, seq >> 4),
      );
      return frame(
        seq,
        kind,
        Buffer.concat([
          enc.update(Buffer.concat([Buffer.of(seq), body])),
          enc.final(),
        ]),
      );
    },
    decode(packet: Buffer) {
      if (packet.length < 4 || packet.readUInt16LE(2) !== packet.length - 4)
        return;
      const seq = packet[0],
        kind = packet[1];
      if (![0, 1, 255].includes(kind)) return;
      if (packet.length === 4 && kind !== 1)
        return { seq, kind, body: Buffer.alloc(0) };
      if (packet.length < 20 || (packet.length - 4) % 16 !== 0) return;
      try {
        const dec = createDecipheriv(
          "aes-128-cbc",
          rotate(rx, seq & 15),
          rotate(tx, seq >> 4),
        );
        const payload = Buffer.concat([
          dec.update(packet.subarray(4)),
          dec.final(),
        ]);
        if (payload[0] !== seq || (kind === 1 && payload.length < 2)) return;
        return { seq, kind, body: payload.subarray(1) };
      } catch {
        return;
      }
    },
  };
}
