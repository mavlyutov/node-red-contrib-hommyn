# node-red-contrib-hommyn

Monitor and control Hommyn devices from Node-RED over your local network. The **Hommyn Device** node discovers devices with mDNS and communicates directly over Syncleo UDP. It works without MQTT, Home Assistant or Python.

This independent project supports breezers, air conditioners and thermostats. Start in read-only mode and compare the reported values with the Hommyn app before enabling commands. Device features vary by model and firmware.

[Examples](#example-flows) · [Device profiles](#device-profiles) · [HomeKit](#apple-home-with-nrchkb) · [Troubleshooting](#troubleshooting)

## Install

Use Node-RED 4.0.0 or later with Node.js 22 or later. The Node-RED host needs IPv4 multicast access to `_syncleo._udp.local` on UDP port 5353 and access to each device's advertised UDP port.

Open **Manage palette → Install**, search for `node-red-contrib-hommyn` and click **Install**. Alternatively, run this command in your Node-RED user directory and restart Node-RED.

```sh
npm install node-red-contrib-hommyn
```

## Example flows

Open **Import → Examples → node-red-contrib-hommyn**. Each example uses only this plugin and built-in Node-RED nodes.

| Example | What to try |
| --- | --- |
| 01 - Read device state | Watch live updates and request a cached snapshot. |
| 02 - Set breezer speed | Choose manual speed 2 or 3 and verify the reported speed. |
| 03 - Control an air conditioner | Start cooling to 24 °C or turn the unit off. |
| 04 - Monitor thermostat heating | Distinguish heating, idle, waiting for a report and offline states. |

Open the comment in each flow for instructions. Edit the existing blank device configuration using the pencil button and follow the pairing steps below. All examples start in read-only mode. The control examples require you to enable writes and click an Inject button. No button fires automatically.

## Connect a device

1. Drag **Hommyn Device** from the **Hommyn** category into a flow. Open it and add a device configuration. Discovery starts automatically. Click **Find devices** to scan again.
2. In the Hommyn app, open the device's access settings, tap **Share** and copy the share link from the QR code screen.
3. Paste the link into **Share URL** and wait for **Device found**. Check the selected device. The configuration stores its MAC address and key fingerprint. Syncleo rotates the device session key on every power cycle; the plugin detects a new fingerprint and accepts it automatically after the token handshake succeeds. Pair only on a trusted network.
4. Keep **Read only** checked. Connect each output to a separate Debug node, select `msg.payload` and deploy. Change a setting in the app and watch the first output. Initial snapshots can be incomplete.
5. To send commands, clear **Read only** for that device and deploy again. Start with one change and verify the resulting snapshot. In write mode the client also synchronizes the clock on supported breezers and air conditioners. It leaves the thermostat clock unchanged.

**Protect the share URL.** Anyone with the link may gain access to the device. Store it only in the configuration's credential field. Keep it out of flow messages, logs, screenshots, issues and Git. Restrict access to the editor and protect the Node-RED credential store.

Create one configuration per appliance. Nodes using the same configuration share a connection manager, a UDP session and one retry timer.

### Automatic reconnection

The first connection attempt starts immediately. After a discovery or network failure, the manager waits 5, 10, 20, 40, 80 and 160 seconds, then 5 minutes after each further failure. Each delay starts when the previous attempt fails. Every attempt runs mDNS discovery again to pick up a new IP address or UDP port. A successful session resets the next delay to 5 seconds.

The node reports `{"online":false}` while disconnected. After reconnecting, it sends fresh state as reports arrive. It discards pending commands on disconnect. Check the current state before resending a command.

A changed device key, invalid credentials or a rejected handshake stops automatic retries. Check the Events output and follow [Troubleshooting](#troubleshooting).

## Messages

Send a JSON object in `msg.payload`. For manual testing, use an Inject node with the payload type set to JSON.

| Action | Payload |
| --- | --- |
| Read the cached state without contacting the device | `{"action":"getState"}` |
| Set a breezer to speed 3 | `{"mode":"manual","speed":3}` |
| Cool to 24 °C | `{"mode":"cool","targetTemperature":24}` |
| Set a thermostat to 25.5 °C | `{"mode":"manual","targetTemperature":25.5}` |
| Select the Eco preset | `{"mode":"eco"}` |
| Turn off a supported appliance | `{"power":false}` |

### Output 1 · State

The node sends a snapshot when it connects and whenever reported fields change. A breezer snapshot might look like this.

```json
{
  "online": true,
  "deviceType": 69,
  "power": true,
  "mode": "manual",
  "speed": 3,
  "targetTemperature": 22
}
```

Fields arrive independently. Check that a field exists before using it. Depending on the device, you may also receive `currentTemperature`, `humidity`, `co2`, `pm25`, `errorCode`, `filterRemaining`, `damperState`, `heaterInstalled` and `co2Installed`.

Eight seconds after startup, each node replays its latest snapshot once. This gives downstream services such as HomeKit time to start. No startup Inject node is needed. An offline device reports `{"online":false}`. Keep its power state unknown until fresh reports arrive.

### Output 2 · Events

Read `msg.payload.event` for connection, delivery and diagnostic events. An `acknowledged` event confirms packet delivery. Verify the resulting state on output 1. Input errors emit `command-error` with a message and can also be handled by a Catch node.

The client validates a command object before sending its packets in sequence. A connection failure can leave a batch partially applied. New commands are rejected while a batch is pending. For sliders, use a Delay node to limit the rate and drop intermediate values.

## Device profiles

| RusClimate type | Modes | Speed | Target temperature |
| --- | --- | --- | --- |
| Breezer (69) | `off`, `manual`, `auto`, `night`, `turbo`, `ventilation` | 1–7 in `manual` | 5–25 °C in whole degrees |
| Air conditioner (15) | `off`, `auto`, `cool`, `dry`, `heat`, `fan` | 0–5 | 16–30 °C in whole degrees |
| Thermostat (78) | `off`, `eco`, `comfort`, `turbo`, `antiFrost`, `schedule`, `manual` | — | 5–45 °C in 0.1 °C steps in `manual` |

Other device types expose common fields in read-only mode. Unknown commands are rejected. Flows cannot send arbitrary UDP packets.

- **Breezer** — `nightSpeed` accepts 1–3. The switches are `autoOffBacklight`, `sound` and `childLock`. Automatic mode requires a CO₂ sensor. Temperature control requires a heater.
- **Air conditioner** — `swingHorizontal` and `swingVertical` accept 0–6. The switches are `backlight`, `ionization`, `night`, `turbo`, `energySaving`, `freezeProtection` and `selfClean`.
- **Power** — use JSON booleans for all switches. When the device is off, `{"power":true}` selects `manual` on a breezer or thermostat and `auto` on an air conditioner. Specify `mode` explicitly when you need a particular mode.

Send only the fields you want to change. Grouped settings become writable after the device reports the corresponding group. Editing schedules, resetting filters and changing melodies are unsupported.

### Thermostat behavior

These mode codes were observed on type 78 with firmware 1.67.

| `modeCode` | 0 | 1 | 2 | 3 | 4 | 5 | 7 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `mode` | `off` | `eco` | `comfort` | `turbo` | `antiFrost` | `schedule` | `manual` |

Vacation mode has no confirmed code. For unrecognized modes, the node retains `modeCode`, sets `mode` to `unknown` and omits `power`.

To switch to manual control and change the setpoint, send `{"mode":"manual","targetTemperature":25}`. The client waits for the mode packet to be acknowledged before sending the temperature. A standalone `targetTemperature` command requires manual mode. Choosing a preset leaves its stored temperature unchanged. The tested thermostat retained its setpoint while off.

With the floor sensor selected, `currentTemperature` is the floor reading. Check the source in the app for other sensor configurations. The plugin ignores field `0x13` on this model because its meaning is unconfirmed. Follow the limits for your floor covering and use the thermostat's own protection settings. Do not rely on this plugin as a heating safety controller.

### Heating status

`power` tells you whether the thermostat is enabled. The read-only `heating` flag comes from Syncleo report `0x42`, group `0x0A`. The tested thermostat reports `01` while heating and `00` otherwise. This reports thermostat activity without measuring electrical current.

Setpoint and heating reports can arrive separately. Within the hysteresis band, identical temperatures can correspond to either heating state. Wait for a valid flag in the current session. A Function node can filter incomplete snapshots like this.

```js
const s = msg.payload;
if (s?.online !== true || typeof s.heating !== "boolean") return null;
return { payload: s.heating };
```

### Thermostat diagnostics

Send either action to a connected type 78 device. Results appear on output 2.

| Action | Result |
| --- | --- |
| `{"action":"getThermostatReports"}` | `msg.payload.reports` contains the latest numeric reports for selected message types. |
| `{"action":"getThermostatTrace"}` | `msg.payload.trace` contains up to 32 entries from the current session. |

Each trace entry starts with a Unix timestamp in milliseconds, a message code and the data length. A fourth number, when present, identifies a `0x42` group or a single-byte flag. A fifth number holds the value for a single-byte group report. The trace omits full packets.

## Apple Home with NRCHKB

Use [Node-RED HomeKit Bridged](https://nrchkb.github.io/) separately to expose HomeKit services. Your flow maps Hommyn snapshots to characteristics and HomeKit writes back to commands.

- Update only the characteristics present in the latest snapshot. Keep offline devices unavailable.
- To prevent feedback loops, disable **Allow Message Passthrough** or accept writes only when `msg.hap?.session` is present.
- For `Fanv2`, convert speeds 1–7 to percentages with `100 * speed / 7`. Use that same step for the slider. Round to the nearest speed on writes. Handle power separately and ignore missing speed values.
- Preserve automatic mode during state updates. Wait for the next report before interpreting intermediate thermostat values.

## Troubleshooting

| Event | What to check |
| --- | --- |
| `awaiting-link` or `check-credentials` | Paste a valid share URL for the selected device and redeploy the configuration. |
| `discovery-error` or `not-found` | Confirm that Node-RED can receive IPv4 mDNS traffic from the device. Check the container network if applicable. |
| `key-changed` | The endpoint does not know the token. Verify the physical device, revoke and re-create the share link if needed, and redeploy. |
| `key-rotated` | Syncleo rotates the session key on every power cycle. The plugin accepts the new fingerprint after a successful token handshake. |
| `auth-failed` | Check access in the app, replace the share link if needed and redeploy. |
| `timeout`, `network-error` or `send-error` | Check UDP connectivity. The connection manager retries automatically. |
| `rejected` | Check access if the device rejected the handshake. A rejection during an active session triggers reconnection. |
| `command-error` | Check read-only mode, the active profile, field ranges and whether a previous command is pending. |

## Development

```sh
npm ci
npm test
npm run discover
npm pack
```

`npm test` builds the package and runs tests, including UDP simulations on `127.0.0.1`. The separate `discover` command scans the local network without sending control commands. The packaged examples have been tested with Node-RED 4.0.0, 5.0.4 and 5.0.12. Earlier builds were tested on physical devices of types 69, 15 and 78.

| File | Purpose |
| --- | --- |
| `src/discovery.ts` | DNS-SD discovery and device advertisements |
| `src/wire.ts` | Share URL validation and session handling with `node:crypto` |
| `src/connection-manager.ts` | Discovery, connection lifecycle and retry scheduling |
| `src/client.ts` | UDP session, packet delivery and command queue |
| `src/profiles.ts` | State decoding and command validation by model |
| `src/hommyn.ts` and `src/hommyn.html` | Node-RED runtime, editor and help |
| `test/` | Automated tests and local device simulators |

## References

- [ASP-100 protocol notes](https://github.com/opensolutionshobby/asp-100-home-assistant/blob/main/PROTOCOL.md)
- [ha-syncleo](https://github.com/DeKaN/ha-syncleo)
- [pysyncleo 0.4.2](https://pypi.org/project/pysyncleo/0.4.2/)
- [Syncleo](https://github.com/samoswall/Syncleo)
- [NRCHKB output messages](https://nrchkb.github.io/wiki/nodes/output-messages/)

## License

[MIT](LICENSE)
