import WebSocket from "ws";
import { isUtf8 } from "node:buffer";
import type { Entry, Version } from "@zeros/protocol/drive/decide";
import { inline, payload, verify, type Head, type Journal, type Save } from "./journal";

export type Answer = { result: string; code?: string; saved?: string | null; newest?: Entry | null; upload?: string };
interface Reply {
  type: string;
  sign: string;
  counter: number;
  compare: boolean;
  code: string;
  files: Head[];
  next: number | null;
  version: Head;
  versions: Version[];
  text?: string;
  base64?: string;
  packed?: boolean;
  answers: Answer[];
  gatherMs: number;
  retryMs: number;
}
export function body(data: Buffer) {
  return isUtf8(data) ? { text: data.toString() } : { base64: data.toString("base64") };
}
function entry(journal: Journal, s: Save) {
  const saveId = s.uuid,
    base = s.base;
  if (!s.hash) return { operation: "delete", fileId: s.file, saveId, base };
  return {
    operation: "save",
    path: s.target,
    saveId,
    base,
    sha256: s.hash,
    ...(s.size > inline ? { bytes: s.size } : body(journal.bytes(s))),
  };
}
export function batch(db: Journal, saves: Save[]) {
  const entries = [];
  let bytes = 100;
  for (const save of saves) {
    const op = entry(db, save);
    bytes += Buffer.byteLength(JSON.stringify(op)) + 1;
    if (bytes > 1_000_000) break;
    entries.push(op);
    if (entries.length === 256) break;
  }
  return entries;
}

// One request at a time. A changes page can arrive before any reply.
export class Connection {
  private socket: WebSocket;
  private abort = new AbortController();
  private waiter?: { resolve: (msg: Reply) => void; reject: (error: Error) => void };
  private queue = Promise.resolve();
  readonly opened: Promise<void>;
  private url: URL;
  constructor(
    origin: string,
    drive: string,
    private ticket: string,
    stream: (msg: Reply) => void,
    closed: (reason: "expired" | "removed" | "replaced" | "offline" | "unavailable") => void,
  ) {
    this.url = new URL("/" + drive, origin);
    // Bun's ws changes the URL object it is given to ws:. Transfers still need the original.
    this.socket = new WebSocket(this.url.href, { headers: this.headers(), handshakeTimeout: 15000, maxPayload: 2_000_000 });
    const ws = this.socket;
    let heartbeat: NodeJS.Timeout | undefined, deadline: NodeJS.Timeout | undefined;
    ws.on("pong", () => clearTimeout(deadline));
    this.opened = new Promise((resolve, reject) => {
      ws.once("open", () => {
        // Control frames are answered by the endpoint without a room request.
        heartbeat = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          deadline = setTimeout(() => this.close(), 10000).unref();
          ws.ping();
        }, 30000).unref();
        resolve();
      });
      ws.once("close", (code, reason) => {
        clearInterval(heartbeat);
        clearTimeout(deadline);
        this.abort.abort();
        const error = Error("Drive disconnected");
        reject(error);
        this.waiter?.reject(error);
        closed(
          code === 4001
            ? "replaced"
            : expired || (code === 4003 && reason.toString() === "expired")
              ? "expired"
              : code === 4003 || denied
                ? "removed"
                : code === 1006 && !answered
                  ? "offline"
                  : "unavailable",
        );
      });
    });
    let answered = false,
      denied = false,
      expired = false;
    ws.on("error", (error) => {
      answered = error.message.startsWith("Unexpected server response: ");
      expired = error.message === "Unexpected server response: 401";
      denied = error.message === "Unexpected server response: 403";
    });
    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString()) as Reply;
        if (msg.type === "changes" || msg.type === "compare") stream(msg);
        else if (this.waiter) {
          this.waiter.resolve(msg);
          this.waiter = undefined;
        } else this.close();
      } catch {
        this.close();
      }
    });
  }
  private headers() {
    return { Authorization: "Bearer " + this.ticket };
  }
  close() {
    this.abort.abort();
    this.socket.terminate();
  }
  private send(type: string, fields: object) {
    if (this.abort.signal.aborted || this.socket.readyState !== WebSocket.OPEN) throw Error("Drive disconnected");
    this.socket.send(JSON.stringify({ v: 1, type, ...fields }));
  }
  got(counter: number) {
    this.send("got", { counter });
  }
  request(type: string, fields: object = {}) {
    const work = this.queue.then(async () => {
      const timeout = setTimeout(() => this.close(), 30000);
      try {
        return await new Promise<Reply>((resolve, reject) => {
          this.send(type, fields);
          this.waiter = { resolve, reject };
        });
      } finally {
        clearTimeout(timeout);
      }
    });
    this.queue = work.then(
      () => {},
      () => {},
    );
    return work;
  }
  async renew(ticket: string) {
    if ((await this.request("renew", { ticket })).type !== "renewed") throw Error("Renewal failed");
    this.ticket = ticket;
  }
  private transfer(path: string, init: RequestInit = {}) {
    return fetch(this.url.href + "/" + path, {
      ...init,
      headers: this.headers(),
      redirect: "error",
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(60000)]),
    });
  }
  async upload(token: string, data: Buffer): Promise<Answer> {
    const response = await this.transfer("upload/" + token, {
      method: "PUT",
      body: new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.length),
    });
    if (!response.ok && response.status !== 422) throw Error("Retry upload");
    return response.json();
  }
  async download(files: Head[]): Promise<Buffer[]> {
    if (!files[0].packed && files[0].bytes <= inline) {
      const r = await this.request("read", { versionId: files[0].id });
      if (r.type !== "read") throw Error("Retry inline read");
      if (r.packed) return this.download([{ ...files[0], packed: true }]);
      const bytes = payload({ ...files[0], text: r.text, base64: r.base64 });
      if (!bytes) throw Error("Missing inline bytes");
      verify(files[0], bytes);
      return [bytes];
    }
    const response = files[0].packed
      ? await this.transfer("texts", { method: "POST", body: JSON.stringify(files.map((f) => f.id)) })
      : await this.transfer("content/" + files[0].id);
    if (!response.ok) throw Error("Retry download");
    const data = Buffer.from(await response.arrayBuffer());
    let offset = 0;
    return files.map((file) => {
      const part = data.subarray(offset, (offset += file.bytes));
      verify(file, part);
      return part;
    });
  }
}
