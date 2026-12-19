import mdns = require("multicast-dns");
import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";

export interface Device {
  mac: string;
  type: number;
  ip: string;
  port: number;
  protocol: number;
  firmware: string;
  publicKey: string;
  fingerprint: string;
}
export const cleanMac = (s: string) => s.toLowerCase().replace(/[:-]/g, "");
const service = "_syncleo._udp.local";
const canonical = (name: string) => name.toLowerCase().replace(/\.$/, "");
export function advertisement(
  txt: Record<string, string>,
  ip: string,
  port: number,
): Device | undefined {
  const mac = cleanMac(txt.macaddr || txt.mac || "");
  const type = Number(txt.devtype),
    protocol = Number(txt.protocol),
    publicKey = txt.public?.toLowerCase();
  if (
    txt.vendor?.toLowerCase() !== "rusclimate" ||
    !/^[a-f0-9]{12}$/.test(mac) ||
    !Number.isInteger(type) ||
    type <= 0 ||
    ![2, 3].includes(protocol) ||
    txt.curve !== "29" ||
    !/^[a-f0-9]{64}$/.test(publicKey) ||
    !isIPv4(ip) ||
    port < 1 ||
    port > 65535
  )
    return;
  const fingerprint = createHash("sha256")
    .update(Buffer.from(publicKey, "hex"))
    .digest("hex");
  return {
    mac,
    type,
    ip,
    port,
    protocol,
    publicKey,
    fingerprint,
    firmware: /^[0-9.]{1,16}$/.test(txt.firmware) ? txt.firmware : "?",
  };
}
export function discover(ms = 3600): Promise<Device[]> {
  return new Promise((resolve, reject) => {
    const dns = mdns();
    const hosts = new Map<string, string>(),
      srv = new Map<string, { port: number; target: string }>();
    const txt = new Map<string, Record<string, string>>(),
      instances = new Set<string>();
    function query() {
      dns.query(service, "PTR");
      for (const name of instances) {
        if (!txt.has(name)) dns.query(name, "TXT");
        const entry = srv.get(name);
        if (!entry) dns.query(name, "SRV");
        else if (!hosts.has(entry.target)) dns.query(entry.target, "A");
      }
    }
    dns.on("response", (packet) => {
      for (const rr of [...packet.answers, ...packet.additionals]) {
        if (!("ttl" in rr) || !rr.ttl) continue;
        const name = canonical(rr.name);
        if (rr.type === "A") {
          hosts.set(name, rr.data);
          continue;
        }
        if (
          rr.type === "PTR" &&
          name === service &&
          canonical(rr.data).endsWith("." + service)
        )
          instances.add(canonical(rr.data));
        if (!name.endsWith("." + service)) continue;
        if (rr.type === "SRV")
          srv.set(name, {
            port: rr.data.port,
            target: canonical(rr.data.target),
          });
        if (rr.type === "TXT") {
          const attrs: Record<string, string> = Object.create(null);
          for (const raw of Array.isArray(rr.data) ? rr.data : [rr.data]) {
            const str = raw.toString(),
              pos = str.indexOf("=");
            if (pos > 0)
              attrs[str.slice(0, pos).toLowerCase()] = str.slice(pos + 1);
          }
          txt.set(name, attrs);
        }
      }
    });
    const loop = setInterval(query, 850);
    const finish = setTimeout(() => {
      clearInterval(loop);
      dns.destroy();
      const devices = new Map<string, Device>();
      for (const name of instances) {
        const s = srv.get(name),
          t = txt.get(name);
        if (!s || !t) continue;
        const d = advertisement(t, hosts.get(s.target) ?? "", s.port);
        if (d) devices.set(d.mac, d);
      }
      resolve([...devices.values()]);
    }, ms);
    dns.on("error", () => {
      clearInterval(loop);
      clearTimeout(finish);
      dns.destroy();
      reject(new Error("mDNS unavailable"));
    });
    query();
  });
}
if (require.main === module)
  discover()
    .then((ds) => {
      console.table(
        ds.map(({ ip, port, type, firmware, protocol }) => ({
          ip,
          port,
          type,
          firmware,
          protocol,
        })),
      );
      if (!ds.length) process.exitCode = 1;
    })
    .catch(() => {
      console.error("mDNS unavailable");
      process.exitCode = 1;
    });
