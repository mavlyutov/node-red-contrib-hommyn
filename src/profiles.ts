type State = Record<string, string | number | boolean>;
type Profile = {
  name: string;
  modes: string[];
  temperature: [number, number];
  speeds: [number, number];
  switches: Record<string, number>;
  programs: Record<number, Record<string, [number, number]>>; // offset and upper limit, 1 means boolean
};
export const profiles: Record<number, Profile> = {
  69: {
    name: "Breezer",
    modes: ["off", "manual", "auto", "night", "turbo", "ventilation"],
    temperature: [5, 25],
    speeds: [1, 7],
    switches: { autoOffBacklight: 28, sound: 9, childLock: 30 },
    programs: { 1: { nightSpeed: [1, 3] } },
  },
  15: {
    name: "AC",
    modes: ["off", "auto", "cool", "dry", "heat", "fan"],
    temperature: [16, 30],
    speeds: [0, 5],
    switches: { backlight: 28, ionization: 24, night: 50, turbo: 49 },
    programs: {
      0: {
        swingHorizontal: [0, 6],
        swingVertical: [1, 6],
        energySaving: [2, 1],
        freezeProtection: [3, 1],
      },
      1: { selfClean: [0, 1] },
    },
  },
};
function numberIn(value: unknown, min: number, max: number) {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  )
    throw new Error("Expected integer " + min + "…" + max);
  return value;
}
function flag(v: unknown) {
  if (typeof v !== "boolean") throw new Error("Expected boolean");
  return Number(v);
}
function decimal(b: Buffer) {
  const i = b.readInt8(1),
    f = b[2];
  return (Math.abs(i) + (f & 127) / 100) * (i < 0 || f & 128 ? -1 : 1);
}
// Type 78, firmware 1.67. Only codes observed in state reports.
// Vacation opens a date picker. No corresponding code was observed.
const thermostatModes: Readonly<Partial<Record<number, string>>> = {
  0: "off",
  1: "eco",
  2: "comfort",
  3: "turbo",
  4: "antiFrost",
  5: "schedule",
  7: "manual",
};

function thermostatCommands(input: object, current: State): Buffer[] {
  const fields = new Map(Object.entries(input));
  if (
    [...fields.keys()].some(
      (k) => !["mode", "power", "targetTemperature"].includes(k),
    )
  )
    throw new Error("Unknown or read-only thermostat property");
  const out: Buffer[] = [];
  let mode = fields.get("mode");
  if (fields.has("mode") && typeof mode !== "string")
    throw new Error("Expected named thermostat mode");
  if (fields.has("power")) {
    const enabled = flag(fields.get("power")) === 1;
    if (mode !== undefined && enabled === (mode === "off"))
      throw new Error("Conflicting power and mode");
    if (!enabled) mode = "off";
    else if (mode === undefined && current.power !== true) mode = "manual";
  }
  if (mode !== undefined) {
    const entry = Object.entries(thermostatModes).find(
      ([, name]) => name === mode,
    );
    if (!entry) throw new Error("Unsupported thermostat mode");
    out.push(Buffer.of(1, Number(entry[0])));
  }
  if (fields.has("targetTemperature")) {
    if ((mode ?? current.mode) !== "manual")
      throw new Error("Select manual mode before setting a target");
    const t = fields.get("targetTemperature");
    if (typeof t !== "number" || t < 5 || t > 45 || !Number.isInteger(t * 10))
      throw new Error("Expected thermostat temperature 5–45 °C, step 0.1");
    const tenths = Math.round(t * 10);
    out.push(Buffer.of(2, Math.floor(tenths / 10), (tenths % 10) * 10));
  }
  return out;
}

export class DeviceState {
  // Latest numeric appliance reports only. Never store pairing, network or session frames.
  private reports: Record<string, number[]> = {};
  // Keep only message metadata and single-byte switches in a bounded window.
  // Never include session, network or access-control values.
  private trace: number[][] = [];
  thermostatTrace() {
    if (this.type !== 78) throw new Error("Not a thermostat");
    return structuredClone(this.trace);
  }
  thermostatReports() {
    if (this.type !== 78) throw new Error("Not a thermostat");
    return structuredClone(this.reports);
  }
  values: State = {};
  private programs = new Map<number, Buffer>();
  private profile: Profile | undefined;
  constructor(readonly type: number) {
    this.profile = profiles[type];
  }
  get supportsWrites(): boolean {
    return this.profile !== undefined || this.type === 78;
  }
  receive(data: Buffer): boolean {
    if (this.type === 78 && data.length && data[0] !== 0 && data[0] !== 255) {
      const code = data[0],
        row = [Date.now(), code, data.length - 1];
      if (
        (code < 64 || (code >= 193 && code <= 201)) &&
        data.length === 2 &&
        data[1] <= 1
      )
        row.push(data[1]);
      if (code === 66 && data.length >= 2) {
        row.push(data[1]);
        if (data.length === 3) row.push(data[2]);
      }
      this.trace.push(row);
      if (this.trace.length > 32) this.trace.shift();
    }
    if (data.length < 2) return false;
    const p = this.profile,
      code = data[0],
      v = data[1],
      s = this.values;
    if (this.type === 78) {
      if (
        [
          1, 2, 7, 9, 15, 16, 18, 19, 20, 24, 25, 26, 28, 30, 31, 34, 38, 40,
          49, 50, 51, 52, 53, 68,
        ].includes(code) &&
        data.length <= 5
      )
        this.reports[String(code)] = Array.from(data.subarray(1));
      if (code === 66 && (v <= 7 || data.length === 3) && data.length <= 33)
        this.reports["66." + v] = Array.from(data.subarray(2));
      // Type 78 reports heat demand separately from power and setpoint.
      // Keep it unknown until a valid group 10 report arrives in this session.
      if (code === 0x42 && v === 10) {
        const previous = s.heating;
        if (data.length === 3 && data[2] <= 1) s.heating = data[2] === 1;
        else {
          delete s.heating;
          delete this.reports["66.10"];
        }
        return previous !== s.heating;
      }
      if (![1, 2, 7, 20].includes(code)) return false;
    }
    const prev = JSON.stringify(s);
    if (code === 1) {
      s.modeCode = v;
      if (p) {
        s.mode = p.modes[v] ?? "unknown";
        s.power = v !== 0;
      } else if (this.type === 78) {
        // Power here means the thermostat is enabled, not that the relay is on.
        const mode = thermostatModes[v];
        s.mode = mode ?? "unknown";
        if (mode === undefined) delete s.power;
        else s.power = mode !== "off";
      }
    } else if ((code === 2 || code === 20 || code === 19) && data.length >= 3) {
      s[
        code === 2
          ? "targetTemperature"
          : code === 20
            ? "currentTemperature"
            : "humidity"
      ] = decimal(data);
    } else if (code === 7) s.errorCode = v;
    else if (code === 15) s.speed = v;
    else if ((code === 22 || code === 32) && data.length >= 3)
      s[code === 22 ? "co2" : "pm25"] = data.readUInt16LE(1);
    else if (code === 34)
      s.filterRemaining = data.length >= 3 ? data.readUInt16LE(1) : v;
    else if (code === 66 && p) {
      const group = data.subarray(2);
      this.programs.set(v, Buffer.from(group));
      if (this.type === 69 && v === 0 && group.length >= 2) {
        s.heaterInstalled = !!group[0];
        s.co2Installed = !!group[1];
      }
      if (this.type === 69 && v === 1 && group.length >= 3)
        s.damperState = group[2];
      for (const [name, [offset, max]] of Object.entries(p.programs[v] ?? {})) {
        if (offset < group.length)
          s[name] = max === 1 ? !!group[offset] : group[offset];
      }
    } else if (p) {
      for (const [name, id] of Object.entries(p.switches))
        if (code === id) s[name] = !!v;
    }
    return JSON.stringify(s) !== prev;
  }
  commands(input: unknown): Buffer[] {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      !Object.keys(input).length
    )
      throw new Error("Expected command object");
    if (this.type === 78) return thermostatCommands(input, this.values);
    const p = this.profile;
    if (!p) throw new Error("Read-only profile");
    const fields = new Map(Object.entries(input));
    const out: Buffer[] = [];
    const power = fields.get("power");
    let mode = fields.get("mode");
    if (fields.has("power")) {
      flag(power);
      if (fields.has("mode") && power === (mode === "off"))
        throw new Error("Conflicting power and mode");
      if (!power) mode = "off";
      else if (!fields.has("mode") && !this.values.power) mode = p.modes[1];
      fields.delete("power");
    }
    if (mode !== undefined || fields.has("mode")) {
      const id = p.modes.indexOf(mode as string);
      if (id < 0) throw new Error("Unknown mode");
      if (
        this.type === 69 &&
        mode === "auto" &&
        this.values.co2Installed === false
      )
        throw new Error("No CO2 module");
      out.push(Buffer.of(1, id));
      fields.delete("mode");
    }
    if (fields.has("speed")) {
      if (this.type === 69 && (mode ?? this.values.mode) !== "manual")
        throw new Error("Speed requires manual mode");
      out.push(Buffer.of(15, numberIn(fields.get("speed"), ...p.speeds)));
      fields.delete("speed");
    }
    if (fields.has("targetTemperature")) {
      if (this.type === 69 && this.values.heaterInstalled === false)
        throw new Error("No heater module");
      out.push(
        Buffer.of(
          2,
          numberIn(fields.get("targetTemperature"), ...p.temperature),
          0,
        ),
      );
      fields.delete("targetTemperature");
    }
    for (const [name, id] of Object.entries(p.switches)) {
      if (!fields.has(name)) continue;
      out.push(Buffer.of(id, flag(fields.get(name))));
      fields.delete(name);
    }
    // Preserve other fields in the current group, including firmware-specific extensions.
    for (const [index, group] of Object.entries(p.programs)) {
      let patch: Buffer | undefined;
      for (const [name, [offset, max]] of Object.entries(group)) {
        if (!fields.has(name)) continue;
        const snapshot = this.programs.get(Number(index));
        if (!snapshot || offset >= snapshot.length)
          throw new Error("Missing program snapshot");
        patch ??= Buffer.from(snapshot);
        patch[offset] =
          max === 1
            ? flag(fields.get(name))
            : numberIn(fields.get(name), name === "nightSpeed" ? 1 : 0, max);
        fields.delete(name);
      }
      if (patch) out.push(Buffer.concat([Buffer.of(66, Number(index)), patch]));
    }
    if (fields.size) throw new Error("Unknown or read-only property");
    return out;
  }
}
