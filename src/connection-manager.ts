import { Device, discover } from "./discovery";

const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 300_000;

type Failure =
  | "awaiting-link"
  | "discovery-error"
  | "not-found"
  | "key-changed"
  | "check-credentials"
  | "auth-failed"
  | "send-error"
  | "network-error"
  | "timeout"
  | "rejected";

const transient = new Set<Failure>([
  "discovery-error",
  "not-found",
  "send-error",
  "network-error",
  "timeout",
]);

interface ConnectionHooks {
  status(status: string): void;
  connect(device: Device): void;
  disconnect(): void;
  offline(): void;
}

// One manager per configuration, independent of how many nodes share it.
export class ConnectionManager {
  private phase: "stopped" | "connecting" | "online" | "waiting" | "blocked" =
    "stopped";
  private generation = 0;
  private retry?: NodeJS.Timeout;
  private delayMs = FIRST_RETRY_MS;

  constructor(
    private readonly mac: string,
    private readonly hooks: ConnectionHooks,
    private readonly lookup = discover,
  ) {}

  get online() {
    return this.phase === "online";
  }

  start(configured: boolean) {
    if (this.phase !== "stopped") return;
    this.phase = "connecting";
    if (!configured) return this.failed("awaiting-link");
    void this.attempt();
  }

  stop() {
    this.phase = "stopped";
    this.generation++;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.delayMs = FIRST_RETRY_MS;
    this.hooks.disconnect();
  }

  connected() {
    if (this.phase !== "connecting") return;
    this.phase = "online";
    // Finding an advertisement alone does not mean the session succeeded.
    this.delayMs = FIRST_RETRY_MS;
    this.hooks.status("online");
  }

  failed(status: Failure) {
    if (this.phase !== "connecting" && this.phase !== "online") return;
    // Reconnect after command rejection, but never replay the command.
    // Rejected handshakes require operator action.
    const retry =
      transient.has(status) ||
      (status === "rejected" && this.phase === "online");
    this.phase = retry ? "waiting" : "blocked";
    this.hooks.disconnect();
    if (retry) {
      this.retry = setTimeout(() => {
        this.retry = undefined;
        this.phase = "connecting";
        void this.attempt();
      }, this.delayMs);
      this.delayMs = Math.min(this.delayMs * 2, MAX_RETRY_MS);
    }
    const generation = this.generation;
    this.hooks.status(status);
    if (generation === this.generation) this.hooks.offline();
  }

  private async attempt() {
    const generation = ++this.generation;
    this.hooks.status("discovering");
    if (generation !== this.generation) return;
    let devices: Device[];
    try {
      devices = await this.lookup();
    } catch {
      if (generation === this.generation) this.failed("discovery-error");
      return;
    }
    // A redeploy may have stopped or restarted us while mDNS was running.
    if (generation !== this.generation) return;
    const device = devices.find((item) => item.mac === this.mac);
    if (!device) return this.failed("not-found");
    this.hooks.connect(device);
  }
}
