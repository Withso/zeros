// Each process has a real CloudDrive, a disk queue and a workspace folder.
// The parent stands in for the ticket service and the agents' file tools.
import { join } from "node:path";
import { Connection } from "../../../packages/drive-machine/src/connection";
import { setTimeout as delay } from "node:timers/promises";

export interface Boot {
  home: string;
  workspace: string;
  project: string;
  drive: string;
  origin: string;
  ticket: string;
  skew?: number;
  fresh?: string;
}
export interface Message {
  boot?: Boot;
  append?: { mark: string; id: string };
  stats?: true;
  storageDown?: boolean;
  remove?: true;
}
export interface Reading {
  pending: number;
  available: boolean;
  tickets: number;
  storageErrors: number;
  refusals: number;
  lists: number;
  resumed: number;
  calls: number;
  cpu: number;
  rss: number;
}
interface Worker {
  start(): void;
  run(args: string[], chatId: string, signal: AbortSignal, guard: () => void): Promise<unknown>;
  available: boolean;
  machine?: { pending: number };
}
const send = (event: object) => process.send?.(event);
const request = Connection.prototype.request;
let lists = 0,
  resumed = 0,
  calls = 0,
  tickets = 0,
  removed = false,
  refusals = 0;
Connection.prototype.request = function (type, fields) {
  calls++;
  if (type === "list") lists++;
  const answer = request.call(this, type, fields);
  if (type !== "hello") return answer;
  return answer.then((reply) => {
    if (reply.type === "welcome" && !reply.compare) resumed++;
    return reply;
  });
};
let replica: Worker;
let storageDown = false,
  storageErrors = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (!storageDown || !String(input).includes("/content/")) return originalFetch(input, init);
  const headers = new Headers(init?.headers);
  headers.set("X-Test-Get", "fail");
  const response = await originalFetch(input, { ...init, headers });
  if (response.status === 503) storageErrors++;
  return response;
};
async function handle(msg: Message) {
  if (msg.boot) {
    const { home, workspace, project, drive, origin, ticket, skew, fresh } = msg.boot;
    if (new URL(origin).hostname !== "127.0.0.1") throw Error("Local load only");
    const { CloudDrive } = await import(new URL("../../cloud-worker/src/drive.ts", import.meta.url).href);
    const root = join(home, "project");
    const real = Date.now;
    if (skew) Date.now = () => real() + skew;
    replica = new CloudDrive(
      { project, private: false },
      { workspaceRoot: root, root: join(root, "repo"), workspace: { id: workspace } },
      join(home, "worker"),
      async () => {
        tickets++;
        if (removed) {
          refusals++;
          return { refused: 403 };
        }
        return {
          origin,
          ticket: tickets > 1 && fresh ? fresh : ticket,
          expires: real() + 3600000,
          drives: [{ project, id: drive, kind: "project" }],
        };
      },
      (log: string) => send({ log }),
    );
    replica.start();
    send({ ready: true });
  } else if (msg.append) {
    const { id, mark } = msg.append;
    const until = performance.now() + 90000;
    while (true) {
      try {
        await replica.run(
          ["drive", "add", "log", mark, "--request-id", id],
          id,
          new AbortController().signal,
          () => {},
        );
        send({ ack: mark });
        break;
      } catch (e) {
        if (performance.now() > until) throw e;
        await delay(1000);
      }
    }
  } else if (msg.remove) {
    removed = true;
  } else if (msg.storageDown !== undefined) {
    storageDown = msg.storageDown;
  } else if (msg.stats) {
    const cpu = process.cpuUsage();
    const stats: Reading = {
      storageErrors,
      refusals,
      available: replica.available,
      pending: replica.machine?.pending ?? 0,
      tickets,
      lists,
      resumed,
      calls,
      cpu: (cpu.user + cpu.system) / 1000,
      rss: process.memoryUsage().rss,
    };
    send({ stats });
  }
}
process.on("disconnect", () => process.exit());
process.on("message", (msg: Message) => void handle(msg).catch((e) => send({ error: String(e) })));
