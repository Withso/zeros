// A stand-in for `codex app-server` that never reaches a provider. A prompt is
// one JSON object: { say, approve, until, quiet }. The turn streams `say`, asks for one
// approval when `approve` is set, then keeps streaming, or says nothing when `quiet`, until the file `until` exists.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";

const write = frame => process.stdout.write(JSON.stringify(frame) + "\n");
const notify = (method, params) => write({ method, params });
const waiting = new Map();
let turn = null;

const thread = (id, cwd) => ({
  thread: { id, sessionId: id, forkedFromId: null, preview: "", ephemeral: false, modelProvider: "openai", createdAt: 1, updatedAt: 1,
    status: { type: "idle" }, path: null, cwd, cliVersion: "0.140.0", source: "appServer", gitInfo: null, name: null, turns: [] },
  model: "fixture-model", modelProvider: "openai", serviceTier: null, cwd, instructionSources: [],
  approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false }, reasoningEffort: null,
});

const end = status => {
  if (!turn) return;
  const { id, threadId, timer } = turn;
  clearInterval(timer);
  turn = null;
  notify("turn/completed", { threadId, turn: { id, items: [], status, error: null } });
};

async function run({ say, approve, until, quiet }) {
  const { id: turnId, threadId } = turn;
  const live = () => turn?.id === turnId;
  const message = { type: "agentMessage", id: randomUUID(), text: "", phase: null, memoryCitation: null };
  const stream = delta => { message.text += delta; notify("item/agentMessage/delta", { threadId, turnId, itemId: message.id, delta }); };
  notify("item/started", { threadId, turnId, item: { ...message } });
  stream(say);
  if (approve) {
    const item = { type: "commandExecution", id: randomUUID(), command: approve, cwd: process.cwd(), processId: null, source: "agent",
      status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null };
    notify("item/started", { threadId, turnId, item });
    const id = randomUUID();
    const answer = await new Promise(resolve => {
      waiting.set(id, resolve);
      write({ id, method: "item/commandExecution/requestApproval", params: { threadId, turnId, itemId: item.id, command: approve, cwd: item.cwd } });
    });
    if (!live()) return;
    const accepted = answer?.decision === "accept";
    notify("item/completed", { threadId, turnId, item: { ...item, status: accepted ? "completed" : "declined", exitCode: accepted ? 0 : null } });
    stream(" [" + (answer?.decision ?? "no decision") + "]");
    if (answer?.decision === "cancel") return end("interrupted");
  }
  const finish = () => {
    if (!live()) return;
    stream(" [end]");
    notify("item/completed", { threadId, turnId, item: { ...message } });
    end("completed");
  };
  if (!until) return finish();
  let tick = 0;
  turn.timer = setInterval(() => existsSync(until) ? finish() : quiet || stream(" " + ++tick), 100);
}

createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) { waiting.get(id)?.(result); waiting.delete(id); return; }
  if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, process.pid + " " + method + "\n");
  if (id === undefined) return;
  const reply = value => write({ id, result: value });
  switch (method) {
    case "initialize": return reply({ userAgent: "codex_cli_rs/0.140.0 (fixture)", codexHome: process.cwd(), platformFamily: "unix", platformOs: process.platform });
    case "account/read": return reply({ account: { type: "apiKey" }, requiresOpenaiAuth: false });
    case "configRequirements/read": return reply({ requirements: null });
    case "config/read": return reply({ config: {}, origins: {}, layers: [] });
    case "model/list": return reply({ data: [], nextCursor: null });
    case "skills/list": return reply({ data: [] });
    case "thread/start": return reply(thread(randomUUID(), params.cwd));
    case "thread/resume": return reply(thread(params.threadId, params.cwd));
    case "turn/start": {
      turn = { id: randomUUID(), threadId: params.threadId };
      reply({ turn: { id: turn.id, items: [], status: "inProgress", error: null } });
      notify("turn/started", { threadId: turn.threadId, turn: { id: turn.id, items: [], status: "inProgress", error: null } });
      const text = params.input.filter(part => part.type === "text").map(part => part.text).join("\n");
      return void run(JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)));
    }
    case "turn/interrupt": reply({}); return end("interrupted");
    default: return write({ id, error: { code: -32601, message: "unsupported" } });
  }
});
process.stdin.on("end", () => process.exit(0));
