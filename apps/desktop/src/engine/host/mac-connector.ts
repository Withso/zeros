import { spawn, type ChildProcess } from "node:child_process";
import { z } from "zod";
import { encoded, randomToken } from "@zeros/protocol/relay/credentials";
import { RelayChildLink } from "../transport/relay-child";
import { askThroughConnector } from "./mac-directory";
import type { AskDirectory } from "./directory-requests";
import { room, type Room, type RoomIssuer } from "./relay-room";
import { MAC_REFUSALS, type MacRefusal } from "../../../shared/mac-access";

const header = { channel: z.literal("mac-relay"), id: z.int().positive() };
const names = { roomId: encoded(16), roomKey: encoded(32) };
const request = z.discriminatedUnion("action", [
  z.strictObject({ ...header, action: z.literal("ready") }),
  z.strictObject({ ...header, action: z.literal("reserve"), value: z.strictObject(names) }),
  z.strictObject({ ...header, action: z.literal("ticket"), value: z.strictObject({ ...names, slot: encoded(16), issuedAt: z.int().positive() }) }),
  z.strictObject({ ...header, action: z.literal("remove"), value: z.strictObject({ roomId: encoded(16), slot: encoded(16) }) }),
  z.strictObject({ ...header, action: z.literal("save"), value: room }),
  z.strictObject({ ...header, action: z.literal("attach"), value: z.strictObject(names) }),
  z.strictObject({ ...header, action: z.literal("publish") }),
  z.strictObject({ ...header, action: z.literal("refused"), value: z.enum(Object.keys(MAC_REFUSALS) as MacRefusal[]) }),
]);
type Launch = (file: string, args: string[], options: import("node:child_process").SpawnOptions) => ChildProcess;

export function openMacConnector(options: {
  origin: string; directoryOrigin: string; saved: Room | null; signal: AbortSignal;
  issuer: RoomIssuer;
  save(record: Room): void;
  ready(): void;
  start(room: { roomId: string; roomKey: string; link: RelayChildLink; token: string; askDirectory: AskDirectory }): Promise<void>;
  /** False when this connection came to nothing: the connector makes another one. */
  publish(): Promise<boolean>;
  /** It stays on and is tried again. */
  refused(reason: MacRefusal): void;
}, launch: Launch = spawn) {
  options.signal.throwIfAborted();
  const child = launch(process.execPath, ["mac-relay"], {
    cwd: "/", env: {}, serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const link = new RelayChildLink(child);
  const token = randomToken(32);
  let stopped = false;
  let flight: Promise<void> | undefined;
  const kill = () => { if (!stopped) child.kill("SIGKILL"); };
  const send = (data: object) => {
    if (stopped || options.signal.aborted) return;
    try { child.send({ ...data, channel: "mac-relay" }, error => { if (error) kill(); }); }
    catch { kill(); }
  };
  const askDirectory = askThroughConnector(child, data => {
    if (!stopped && child.connected) child.send(data, error => { if (error) kill(); });
  });
  const handle = async (msg: z.infer<typeof request>) => {
    switch (msg.action) {
      case "ready": return options.ready();
      case "save": {
        if (msg.value.origin !== options.origin) throw new Error("Unexpected Relay");
        return options.save(msg.value);
      }
      case "attach": return options.start({ ...msg.value, token, link, askDirectory });
      case "publish": return options.publish();
      case "refused": return options.refused(msg.value);
      default: return options.issuer(msg.action, msg.value);
    }
  };
  const ended = new Promise<void>(resolve => {
    const finish = () => {
      if (stopped) return;
      stopped = true;
      options.signal.removeEventListener("abort", kill);
      link.close();
      void Promise.resolve(flight).then(resolve, resolve);
    };
    child.once("error", finish);
    child.once("exit", finish);
  });
  options.signal.addEventListener("abort", kill, { once: true });
  child.on("message", data => {
    if (stopped || options.signal.aborted || !data || typeof data !== "object" || !("channel" in data) || data.channel !== "mac-relay") return;
    const msg = request.safeParse(data);
    if (!msg.success || flight) return kill();
    const { id } = msg.data;
    flight = handle(msg.data).then(value => send({ id, value }), kill).finally(() => { flight = undefined; });
  });
  send({ action: "start", origin: options.origin, directoryOrigin: options.directoryOrigin, saved: options.saved, token });
  return { ended, pid: child.pid };
}
