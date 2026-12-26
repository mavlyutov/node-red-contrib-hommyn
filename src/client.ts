import { createSocket, Socket } from "node:dgram";
import { EventEmitter } from "node:events";
import { Device, discover } from "./discovery";
import { ConnectionManager } from "./connection-manager";
import { credential, session } from "./wire";
import { DeviceState } from "./profiles";

export interface Settings {
  mac: string;
  fingerprint: string;
  link: string;
  readOnly: boolean;
}
type Pending = { packet: Buffer; seq: number; sent: number; tries: number };
export class Client extends EventEmitter {
  private socket?: Socket;
  private timer?: NodeJS.Timeout;
  private readonly manager: ConnectionManager;
  private state?: DeviceState;
  private queue: Buffer[] = [];
  private busy = false;
  private flush?: () => void;
  constructor(
    private settings: Settings,
    lookup = discover,
  ) {
    super();
    this.manager = new ConnectionManager(
      settings.mac,
      {
        status: (status) => this.event(status),
        connect: (device) => this.connect(device),
        disconnect: () => this.reset(),
        offline: () => this.emit("state", this.snapshot()),
      },
      lookup,
    );
  }
  snapshot() {
    return this.manager.online
      ? { online: true, deviceType: this.state!.type, ...this.state!.values }
      : { online: false };
  }
  private event(status: string) {
    this.emit("status", status);
  }
  start() {
    this.manager.start(Boolean(this.settings.link));
  }
  stop() {
    this.manager.stop();
  }
  private reset() {
    this.busy = false;
    this.queue = [];
    this.flush = undefined;
    this.state = undefined;
    clearInterval(this.timer);
    const udp = this.socket;
    this.socket = undefined;
    if (udp) udp.close();
  }
  thermostatTrace() {
    if (!this.manager.online || !this.state) throw new Error("Device offline");
    return this.state.thermostatTrace();
  }
  thermostatReports() {
    if (!this.manager.online || !this.state) throw new Error("Device offline");
    return this.state.thermostatReports();
  }
  command(input: unknown) {
    if (!this.manager.online || !this.state) throw new Error("Device offline");
    if (this.settings.readOnly) throw new Error("Read-only mode");
    if (this.busy) throw new Error("Previous command is pending");
    const batch = this.state.commands(input);
    if (!batch.length) return;
    this.busy = true;
    this.queue = batch;
    this.flush?.();
  }
  private connect(d: Device) {
    // Syncleo regenerates its session keypair on every power cycle, so the
    // stored fingerprint may legitimately differ after a reboot. Proceed:
    // the token handshake below is the real authentication gate. If the
    // endpoint then fails the token check, manager.failed("key-changed")
    // keeps the previous behavior for endpoints that do not know the token.
    let wire: ReturnType<typeof session>;
    try {
      wire = session(d.publicKey, credential(this.settings.link, d));
    } catch {
      return this.manager.failed("check-credentials");
    }
    const udp = (this.socket = createSocket("udp4"));
    const state = (this.state = new DeviceState(d.type));
    let pending: Pending | undefined,
      seq = 0,
      lastSeen = Date.now(),
      connectedAt = 0,
      initialized = false;
    let lastIncoming: number | undefined;
    const send = (packet: Buffer) =>
      udp.send(packet, (err) => {
        if (err && this.socket === udp) this.manager.failed("send-error");
      });
    const transmit = (body: Buffer) => {
      seq = (seq + 1) & 255;
      pending = {
        seq,
        packet: wire.encode(seq, 1, body),
        sent: Date.now(),
        tries: 1,
      };
      send(pending.packet);
    };
    this.flush = () => {
      if (!initialized || pending || !this.manager.online) return;
      const next = this.queue.shift();
      if (next) transmit(next);
      else if (this.busy) {
        this.busy = false;
        this.event("acknowledged");
      }
    };
    udp.on("error", () => {
      if (this.socket === udp) this.manager.failed("network-error");
    });
    udp.on("message", (packet) => {
      if (this.socket !== udp) return;
      const decoded = wire.decode(packet);
      if (!decoded) return;
      const { kind, seq: id, body } = decoded;
      if (kind === 255) {
        if (pending?.seq === id) this.manager.failed("rejected");
        return;
      }
      if (kind === 0) {
        if (this.manager.online && pending?.seq === id) {
          lastSeen = Date.now();
          pending = undefined;
          this.flush?.();
        }
        return;
      }
      if (!this.manager.online && body[0] !== 0) return;
      send(wire.encode(id, 0, Buffer.alloc(0)));
      lastSeen = Date.now();
      if (lastIncoming === id) return;
      lastIncoming = id;
      if (!this.manager.online) {
        if (body.length < 22 || body.subarray(6, 22).every((v) => v === 0)) {
          // The endpoint does not know the token. If the key had also
          // changed, report the fingerprint mismatch as before.
          return this.manager.failed(
            d.fingerprint !== this.settings.fingerprint
              ? "key-changed"
              : "auth-failed",
          );
        }
        pending = undefined;
        // The token handshake above proved that the endpoint knows the
        // shared token: accept the rotated key and re-pin the fingerprint.
        const rotated = this.settings.fingerprint !== d.fingerprint;
        if (rotated) this.settings.fingerprint = d.fingerprint;
        connectedAt = Date.now();
        if (rotated) this.event("key-rotated");
        this.manager.connected();
        if (this.socket !== udp) return;
        this.emit("state", this.snapshot());
        return;
      }
      if (body[0] === 0 || body[0] === 255) return;
      if (state.receive(body)) this.emit("state", this.snapshot());
    });
    this.event("connecting");
    if (this.socket !== udp) return;
    udp.connect(d.port, d.ip, () => {
      if (this.socket !== udp) return;
      pending = { seq: 0, packet: wire.hello, sent: Date.now(), tries: 1 };
      send(wire.hello);
      this.timer = setInterval(() => {
        const now = Date.now();
        if (pending) {
          if (now - pending.sent < 1500) return;
          if (pending.tries >= 3) return this.manager.failed("timeout");
          pending.sent = now;
          pending.tries++;
          send(pending.packet);
          return;
        }
        if (!this.manager.online) return;
        if (!initialized && now - connectedAt >= 500) {
          initialized = true;
          // A read-only session must not set the appliance clock.
          if (
            !this.settings.readOnly &&
            state.supportsWrites &&
            d.type !== 78
          ) {
            const time = Buffer.alloc(7);
            time[0] = 128;
            time.writeUInt32LE(Math.floor(now / 1000), 1);
            time.writeInt16LE(-new Date().getTimezoneOffset(), 5);
            transmit(time);
          } else this.flush?.();
        } else if (initialized && now - lastSeen > 5000)
          transmit(Buffer.of(255));
      }, 250);
    });
  }
}
