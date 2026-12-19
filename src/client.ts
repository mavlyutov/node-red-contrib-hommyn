import { createSocket, Socket } from "node:dgram";
import { EventEmitter } from "node:events";
import { Device, discover } from "./discovery";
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
  private retry?: NodeJS.Timeout;
  private active = false;
  private generation = 0;
  private online = false;
  private state?: DeviceState;
  private queue: Buffer[] = [];
  private busy = false;
  private flush?: () => void;
  constructor(
    private settings: Settings,
    private lookup = discover,
  ) {
    super();
  }
  snapshot() {
    return this.online
      ? { online: true, deviceType: this.state!.type, ...this.state!.values }
      : { online: false };
  }
  private event(status: string) {
    this.emit("status", status);
  }
  start() {
    if (!this.active) {
      this.active = true;
      void this.connect();
    }
  }
  stop() {
    this.active = false;
    this.generation++;
    clearTimeout(this.retry);
    this.reset();
  }
  private reset() {
    this.online = false;
    this.busy = false;
    this.queue = [];
    this.flush = undefined;
    this.state = undefined;
    clearInterval(this.timer);
    const udp = this.socket;
    this.socket = undefined;
    if (udp) udp.close();
  }
  private fail(status: string, retry = true) {
    this.reset();
    if (!this.active) return;
    this.event(status);
    this.emit("state", this.snapshot());
    if (retry) this.retry = setTimeout(() => void this.connect(), 30000);
  }
  thermostatTrace() {
    if (!this.online || !this.state) throw new Error("Device offline");
    return this.state.thermostatTrace();
  }
  thermostatReports() {
    if (!this.online || !this.state) throw new Error("Device offline");
    return this.state.thermostatReports();
  }
  command(input: unknown) {
    if (!this.online || !this.state) throw new Error("Device offline");
    if (this.settings.readOnly) throw new Error("Read-only mode");
    if (this.busy) throw new Error("Previous command is pending");
    const batch = this.state.commands(input);
    if (!batch.length) return;
    this.busy = true;
    this.queue = batch;
    this.flush?.();
  }
  private async connect() {
    if (!this.settings.link) return this.fail("awaiting-link", false);
    const generation = ++this.generation;
    this.event("discovering");
    let found: Device[];
    try {
      found = await this.lookup();
    } catch {
      if (generation === this.generation) this.fail("discovery-error");
      return;
    }
    if (!this.active || generation !== this.generation) return;
    const d = found.find((item) => item.mac === this.settings.mac);
    if (!d) return this.fail("not-found");
    if (d.fingerprint !== this.settings.fingerprint)
      return this.fail("key-changed", false);
    let wire: ReturnType<typeof session>;
    try {
      wire = session(d.publicKey, credential(this.settings.link, d));
    } catch {
      return this.fail("check-credentials", false);
    }
    this.event("connecting");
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
        if (err && this.socket === udp) this.fail("send-error");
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
      if (!initialized || pending || !this.online) return;
      const next = this.queue.shift();
      if (next) transmit(next);
      else if (this.busy) {
        this.busy = false;
        this.event("acknowledged");
      }
    };
    udp.on("error", () => {
      if (this.socket === udp) this.fail("network-error");
    });
    udp.on("message", (packet) => {
      if (this.socket !== udp) return;
      const decoded = wire.decode(packet);
      if (!decoded) return;
      const { kind, seq: id, body } = decoded;
      if (kind === 255) {
        if (pending?.seq === id) this.fail("rejected", this.online);
        return;
      }
      if (kind === 0) {
        if (this.online && pending?.seq === id) {
          lastSeen = Date.now();
          pending = undefined;
          this.flush?.();
        }
        return;
      }
      if (!this.online && body[0] !== 0) return;
      send(wire.encode(id, 0, Buffer.alloc(0)));
      lastSeen = Date.now();
      if (lastIncoming === id) return;
      lastIncoming = id;
      if (!this.online) {
        if (body.length < 22 || body.subarray(6, 22).every((v) => v === 0))
          return this.fail("auth-failed", false);
        pending = undefined;
        this.online = true;
        connectedAt = Date.now();
        this.event("online");
        this.emit("state", this.snapshot());
        return;
      }
      if (body[0] === 0 || body[0] === 255) return;
      if (state.receive(body)) this.emit("state", this.snapshot());
    });
    udp.connect(d.port, d.ip, () => {
      if (this.socket !== udp) return;
      pending = { seq: 0, packet: wire.hello, sent: Date.now(), tries: 1 };
      send(wire.hello);
      this.timer = setInterval(() => {
        const now = Date.now();
        if (pending) {
          if (now - pending.sent < 1500) return;
          if (pending.tries >= 3) return this.fail("timeout");
          pending.sent = now;
          pending.tries++;
          send(pending.packet);
          return;
        }
        if (!this.online) return;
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
