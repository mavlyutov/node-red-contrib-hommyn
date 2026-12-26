import { EventEmitter } from "node:events";
import { Client } from "./client";
import { discover } from "./discovery";
import { profiles } from "./profiles";

interface Node extends EventEmitter {
  credentials?: { link?: string };
  client?: Client;
  status(s: { fill: string; shape: string; text: string }): void;
  send(output: unknown[]): void;
  error(message: string): void;
}
type Config = {
  name: string;
  mac: string;
  fingerprint: string;
  readOnly: boolean;
  device: string;
};
type Registry = {
  nodes: {
    createNode(node: Node, config: Config): void;
    registerType(
      name: string,
      ctor: (this: Node, c: Config) => void,
      options?: object,
    ): void;
    getNode(id: string): Node | undefined;
  };
  auth: { needsPermission(scope: string): unknown };
  httpAdmin: {
    get(
      path: string,
      permission: unknown,
      handler: (
        req: unknown,
        res: {
          json: (result: unknown) => void;
          sendStatus: (status: number) => void;
        },
      ) => void,
    ): void;
  };
};
export = function (RED: Registry) {
  RED.httpAdmin.get(
    "/hommyn/discover",
    RED.auth.needsPermission("hommyn.read"),
    async (_req, res) => {
      try {
        const devices = await discover();
        res.json(
          devices.map(
            ({ mac, type, ip, port, protocol, firmware, fingerprint }) => ({
              mac,
              type,
              ip,
              port,
              protocol,
              firmware,
              fingerprint,
              profile:
                profiles[type]?.name ??
                (type === 78 ? "Thermostat" : "Monitor"),
            }),
          ),
        );
      } catch {
        res.sendStatus(503);
      }
    },
  );
  RED.nodes.registerType(
    "hommyn-config",
    function (this: Node, c: Config) {
      RED.nodes.createNode(this, c);
      this.client = new Client({
        mac: c.mac,
        fingerprint: c.fingerprint,
        readOnly: c.readOnly !== false,
        link: this.credentials?.link ?? "",
      });
      this.on("close", () => this.client?.stop());
    },
    { credentials: { link: { type: "password" } } },
  );
  RED.nodes.registerType("hommyn-device", function (this: Node, c: Config) {
    RED.nodes.createNode(this, c);
    const client = RED.nodes.getNode(c.device)?.client;
    if (!client) {
      this.error("Missing Hommyn config");
      return;
    }
    const topic = c.name || "hommyn";
    const emitState = (payload: unknown) =>
      this.send([{ topic, payload }, null]);
    const event = (status: string) => {
      const live = status === "online" || status === "acknowledged";
      const wait = [
        "discovering",
        "connecting",
        "awaiting-link",
        "key-rotated",
      ].includes(status);
      this.status({
        fill: live ? "green" : wait ? "yellow" : "red",
        shape: live ? "dot" : "ring",
        text: live ? "online" : status,
      });
      this.send([null, { topic, payload: { event: status } }]);
    };
    // Replay the latest snapshot once for consumers still starting up (e.g. HomeKit).
    // Read it at delivery time so the replay cannot overwrite a newer report.
    const replay = setTimeout(() => emitState(client.snapshot()), 8_000);
    client.on("state", emitState);
    client.on("status", event);
    this.on(
      "input",
      (msg: { payload?: any }, _send: unknown, done: (err?: Error) => void) => {
        try {
          if (msg.payload?.action === "getState") emitState(client.snapshot());
          else if (msg.payload?.action === "getThermostatTrace")
            this.send([
              null,
              {
                topic,
                payload: {
                  event: "thermostat-trace",
                  trace: client.thermostatTrace(),
                },
              },
            ]);
          else if (msg.payload?.action === "getThermostatReports")
            this.send([
              null,
              {
                topic,
                payload: {
                  event: "thermostat-reports",
                  reports: client.thermostatReports(),
                },
              },
            ]);
          else client.command(msg.payload);
          done();
        } catch (err) {
          const message =
            err instanceof Error ? err.message : "Invalid command";
          this.send([
            null,
            { topic, payload: { event: "command-error", message } },
          ]);
          done(new Error(message));
        }
      },
    );
    this.on("close", () => {
      clearTimeout(replay);
      client.off("state", emitState);
      client.off("status", event);
      if (!client.listenerCount("state")) client.stop();
    });
    client.start();
    if (client.snapshot().online) {
      event("online");
      emitState(client.snapshot());
    }
  });
};
