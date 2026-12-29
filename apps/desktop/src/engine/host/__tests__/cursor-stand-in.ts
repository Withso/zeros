import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A server the unmodified Cursor SDK talks to instead of Cursor's, on this
 * computer alone: it plays a scripted model that asks for tools by the SDK's
 * own messages and hands each answer back. The numbers are those of SDK
 * 1.6.1's agent.v1 messages.
 */

type Value = string | number | boolean | Buffer | Message | Value[];
/** A protobuf message by field number. */
export type Message = { [field: number]: Value | undefined };
export type Decoded = Map<number, (number | Buffer)[]>;

function varint(value: number): Buffer {
  const out: number[] = [];
  for (let rest = BigInt(value); ; rest >>= 7n) {
    if (rest < 128n) return Buffer.from([...out, Number(rest)]);
    out.push(Number(rest & 127n) | 128);
  }
}
export function encode(message: Message): Buffer {
  const parts: Buffer[] = [];
  for (const [field, value] of Object.entries(message)) for (const each of Array.isArray(value) ? value : [value]) {
    if (each === undefined || Array.isArray(each)) continue;
    if (typeof each === "number" || typeof each === "boolean") parts.push(varint(Number(field) << 3), varint(Number(each)));
    else {
      const bytes = Buffer.isBuffer(each) ? each : typeof each === "string" ? Buffer.from(each) : encode(each);
      parts.push(varint(Number(field) << 3 | 2), varint(bytes.length), bytes);
    }
  }
  return Buffer.concat(parts);
}
export function decode(bytes: Buffer): Decoded {
  const fields: Decoded = new Map();
  let at = 0;
  const number = () => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = bytes[at++]!;
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return Number(value);
    }
  };
  while (at < bytes.length) {
    const tag = number(), wire = tag & 7;
    let value: number | Buffer;
    if (wire === 0) value = number();
    else {
      const length = wire === 2 ? number() : wire === 1 ? 8 : 4;
      value = bytes.subarray(at, at += length);
    }
    fields.set(tag >> 3, [...fields.get(tag >> 3) ?? [], value]);
  }
  return fields;
}
/** The message or text at a path of field numbers; undefined where there is none. */
export function pick(bytes: Buffer, ...path: number[]): Buffer | undefined {
  let at: Buffer | undefined = bytes;
  for (const field of path) {
    const found: number | Buffer | undefined = at && decode(at).get(field)?.[0];
    at = Buffer.isBuffer(found) ? found : undefined;
  }
  return at;
}
/** JSON as google.protobuf.Value. */
function json(value: unknown): Message {
  if (typeof value === "string") return { 3: value };
  if (typeof value === "boolean") return { 4: value };
  if (typeof value === "number") {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleLE(value);
    return { 2: bytes };
  }
  return { 5: { 1: Object.entries(value as object).map(([key, each]) => ({ 1: key, 2: json(each) })) } };
}

/** What the SDK's client executes: its number in `ExecServerMessage`, and the number of its tool call's id. */
const EXEC = {
  shell: [2, 4], write: [3, 3], delete: [4, 2], grep: [5, 14], read: [7, 2], ls: [8, 3], mcp: [11, 3], shellStream: [14, 4], backgroundShell: [16, 3],
  resource: [18, 4], fetch: [20, 2], recordScreen: [21, 2], computerUse: [22, 1], subagent: [28, 1], redactedRead: [29, 2], miniShell: [52, 4],
} as const;

/** What Cursor's model calls a tool, in what the client saves. A deletion and a connected tool are called through another one, `CallDynamicTool`. */
const CALLED: Partial<Record<keyof typeof EXEC, string>> = { shell: "Shell", write: "Write", grep: "Grep", read: "Read", ls: "LS", redactedRead: "Read" };

export interface Turn {
  /** The person's message, the tools the run may use, and the whole request. */
  text: string; allowedTools?: string; excludedTools?: string; request: Buffer;
  /** Runs one of the client's tools and returns its answer: which case it was (1: it worked, 0: the client has no such tool), and its text. A streamed command answers more than once: `until` is the case to wait for. */
  exec(tool: keyof typeof EXEC, args: Message, until?: number): Promise<{ outcome: number; text: string; raw: Buffer }>;
  mcp(server: string, tool: string, args: Record<string, unknown>): Promise<{ outcome: number; text: string; raw: Buffer }>;
  say(text: string): void;
  /** Has the client save that the model called this tool, as a server that runs one itself does. */
  save(toolName: string, call?: string, args?: Record<string, unknown>): void;
  /** Has the client save what was said so far, of which it also keeps a record by itself. */
  keep(messages: readonly { role: string; content: unknown }[]): void;
  keepTurn(text: string, previous?: Buffer[], answer?: string): Buffer;
  /** Sends an `InteractionUpdate`. */
  update(message: Message): void;
}

/** `play` is the model: what it does with each message a run sends. */
export async function cursorStandIn(play: (turn: Turn) => Promise<void>) {
  const seen: string[] = [];
  /** Each run's messages by their number: they arrive as separate requests, in any order, and before the run itself too. */
  const runs = new Map<string, { messages: Map<number, Buffer>; next: number; appended?: (message: Buffer) => void }>();
  const runOf = (id: string) => runs.get(id) ?? runs.set(id, { messages: new Map(), next: 0 }).get(id)!;
  function deliver(id: string) {
    const run = runOf(id);
    for (let message = run.messages.get(run.next); run.appended && message; message = run.messages.get(run.next)) {
      run.messages.delete(run.next++);
      run.appended(message);
    }
  }
  const token = [{ alg: "none" }, { sub: "user|stand-in", exp: Math.floor(Date.now() / 1000) + 86_400 }].map(part => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".") + ".x";

  function run(id: string, { allowedTools, excludedTools }: Pick<Turn, "allowedTools" | "excludedTools">, out: http.ServerResponse) {
    const frame = (flags: number, bytes: Buffer) => {
      const head = Buffer.alloc(5);
      head[0] = flags;
      head.writeUInt32BE(bytes.length, 1);
      out.write(Buffer.concat([head, bytes]));
    };
    const send = (message: Message) => frame(0, encode(message));
    const answers = new Map<number, (bytes: Buffer | null) => void>();
    let next = 1;
    const save = (toolName: string, call = `call-${randomUUID()}`, args?: Message | Record<string, unknown>) => send({ 3: { 4: JSON.stringify({ role: "assistant", content: [{ type: "tool-call", toolCallId: call, toolName, args }] }) } });
    const keep: Turn["keep"] = messages => {
      const blobs = messages.map(message => Buffer.from(JSON.stringify(message))), ids = blobs.map(blob => createHash("sha256").update(blob).digest());
      blobs.forEach((blob, index) => send({ 4: { 1: 1_000 + index, 3: { 1: ids[index], 2: blob } } }));
      send({ 3: { 1: ids } });
    };
    const exec: Turn["exec"] = async (tool, args, until) => {
      const id = next++, call = `call-${randomUUID()}`, [field, callId] = EXEC[tool];
      // The client starts nothing that changes something before it has stored that the call is pending.
      const through = tool === "delete" ? { namespace: "cursor", toolName: "Delete" } : tool === "mcp" ? { namespace: args[4], toolName: args[5] } : undefined;
      if (through) save("CallDynamicTool", call, through);
      else save(CALLED[tool] ?? tool, call, args);
      const raw = await new Promise<Buffer | null>(resolve => {
        answers.set(id, bytes => { if (until === undefined || bytes === null || decode(bytes).has(until)) resolve(bytes); });
        send({ 2: { 1: id, 15: `exec-${id}`, [field]: { ...args, [callId]: call } } });
      });
      if (raw === null) return { outcome: 0, text: "", raw: Buffer.alloc(0) };
      const [outcome, bytes] = [...decode(raw)][0] ?? [0, []];
      return { outcome, text: Buffer.isBuffer(bytes[0]) ? bytes[0].toString("utf8") : "", raw };
    };
    const start = async (request: Buffer) => {
      const update = (message: Message) => send({ 1: message });
      await play({
        text: pick(request, 2, 1, 1, 1)?.toString("utf8") ?? "", allowedTools, excludedTools, request, update, save, exec, keep,
        mcp: (server, tool, args) => exec("mcp", { 1: `${server}-${tool}`, 2: Object.entries(args).map(([key, value]) => ({ 1: key, 2: json(value) })), 4: server, 5: tool, 9: server }),
        keepTurn: (text, previous = [], answer) => {
          let index = 2000;
          const put = (data: Message) => {
            const blob = encode(data), id = createHash("sha256").update(blob).digest();
            send({ 4: { 1: index++, 3: { 1: id, 2: blob } } });
            return id;
          };
          // ConversationStateStructure.turns references AgentConversationTurnStructure
          // blobs. Only this form lets the SDK continue the saved step via resumeTurn.
          const id = put({ 1: { 1: put({ 1: text }), 2: answer ? [put({ 1: { 1: answer } })] : [] } });
          send({ 3: { 8: [...previous, id] } });
          return id;
        },
        say: text => update({ 1: { 1: text } }),
      });
      update({ 14: { 1: 1, 2: 1 } });
      frame(2, Buffer.from("{}"));
      out.end();
    };
    const appended = (message: Buffer) => {
      const request = pick(message, 1), answer = pick(message, 2), control = pick(message, 5);
      if (request) void start(request);
      // The client closes or fails a call it has no answer for.
      const ended = control && (pick(control, 1) ?? pick(control, 2));
      if (ended) return answers.get(decode(ended).get(1)?.[0] as number)?.(null);
      if (!answer) return;
      const fields = decode(answer), id = fields.get(1)?.[0] as number;
      const result = [...fields].find(([field]) => ![1, 15, 39, 45, 58, 59].includes(field))?.[1][0];
      answers.get(id)?.(Buffer.isBuffer(result) ? result : Buffer.alloc(0));
    };
    runOf(id).appended = appended;
    deliver(id);
  }

  const server = http.createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", (part: Buffer) => parts.push(part)).on("end", () => {
      const body = Buffer.concat(parts), route = request.url!.split("/").pop()!;
      seen.push(route);
      const type = request.headers["content-type"] ?? "";
      const reply = (status: number, kind: string, bytes: Buffer | string) => { response.writeHead(status, { "content-type": kind }).end(bytes); };
      if (route === "exchange_user_api_key") return reply(200, "application/json", JSON.stringify({ accessToken: token, refreshToken: token, authId: "user|stand-in" }));
      if (route === "RunSSE") {
        response.writeHead(200, { "content-type": type });
        response.flushHeaders();
        return run(pick(body.subarray(5), 1)!.toString("utf8"), {
          allowedTools: request.headers["x-cursor-agent-allowed-tools"] as string, excludedTools: request.headers["x-cursor-agent-exclude-tools"] as string,
        }, response);
      }
      if (route === "BidiAppend") {
        const id = pick(body, 2, 1)!.toString("utf8"), message = pick(body, 4) ?? Buffer.from(pick(body, 1)!.toString("latin1"), "hex");
        runOf(id).messages.set(decode(body).get(3)?.[0] as number ?? 0, message);
        deliver(id);
        return reply(200, type, "");
      }
      // An empty message is every default: no team, no settings of a team, no features.
      if (type.startsWith("application/proto")) return reply(200, type, "");
      reply(501, "application/json", JSON.stringify({ code: "unimplemented" }));
    });
  });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
