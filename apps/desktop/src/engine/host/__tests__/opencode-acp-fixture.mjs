// OpenCode 2.4.4's ACP model selection as the pinned binary answers it offline: a session's
// configOptions carry a flat `model` select and a `mode` select; set_config_option refuses a
// model it doesn't list with -32602; the model a session was given survives a restart of
// the process, through session/resume and session/load; a new session starts on the account's
// default. A test changes that default with opencode-default.json, and makes new sessions
// report no options with opencode-no-options, as an account without a usable model would.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

const cwd = process.cwd();
const DEFAULT_MODEL = "opencode/big-pickle";
const stateFile = join(cwd, "opencode-sessions.json");
// The account's models; a test narrows them with opencode-models.json, as a provider dropping one would.
const modelsFile = join(cwd, "opencode-models.json");
const models = () => (existsSync(modelsFile) ? JSON.parse(readFileSync(modelsFile, "utf8"))
  : [DEFAULT_MODEL, "opencode/deepseek-v4.1-flash-free", "opencode/hy4-flash-free"]);
const read = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {});
const modelOf = sessionId => read()[sessionId] ?? DEFAULT_MODEL;
const accountDefault = () => {
  const file = join(cwd, "opencode-default.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : DEFAULT_MODEL;
};
const optionless = sessionId => read()[`${sessionId}:optionless`] === true;
const keep = (sessionId, model) => writeFileSync(stateFile, JSON.stringify({ ...read(), [sessionId]: model }));
const note = (method, details = {}) => appendFileSync(join(cwd, "calls.jsonl"), JSON.stringify({ pid: process.pid, method, ...details }) + "\n");

const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const reply = (id, result) => write({ id, result });
const error = (id, code, message, data) => write({ id, error: { code, message, ...(data ? { data } : {}) } });
const options = sessionId => optionless(sessionId) ? [] : [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: modelOf(sessionId),
    options: models().map(value => ({ value, name: value })) },
  { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: "build",
    options: [{ value: "build", name: "build" }, { value: "plan", name: "plan" }] },
];

for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params = {} } = JSON.parse(line);
  switch (method) {
    case "initialize":
      reply(id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: false }, promptCapabilities: { embeddedContext: true, image: true },
          sessionCapabilities: { close: {}, resume: {} } },
      });
      break;
    case "session/new": {
      const sessionId = `ses_${randomUUID()}`;
      keep(sessionId, accountDefault());
      if (existsSync(join(cwd, "opencode-no-options"))) keep(`${sessionId}:optionless`, true);
      note(method, { sessionId, model: modelOf(sessionId) });
      const configOptions = options(sessionId);
      reply(id, { sessionId, ...(configOptions.length ? { configOptions } : {}) });
      break;
    }
    case "session/resume":
    case "session/load":
      note(method, { sessionId: params.sessionId, model: modelOf(params.sessionId) });
      reply(id, optionless(params.sessionId) ? {} : { configOptions: options(params.sessionId) });
      break;
    case "session/set_config_option": {
      const { sessionId, configId, value } = params;
      note(method, { sessionId, configId, value });
      if (configId === "model") {
        if (optionless(sessionId) || !models().includes(value)) {
          error(id, -32602, `Invalid params: model not found: ${value}`, { modelId: value });
          break;
        }
        keep(sessionId, value);
      } else if (configId !== "mode" || !["build", "plan"].includes(value)) {
        error(id, -32602, "Invalid params");
        break;
      }
      reply(id, { configOptions: options(sessionId) });
      break;
    }
    case "session/prompt": {
      const model = modelOf(params.sessionId);
      note(method, { sessionId: params.sessionId, model });
      write({ method: "session/update", params: { sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Answered by ${model}` } } } });
      if (params.prompt.some(part => part.text === "exit")) {
        process.stderr.write("printed beside the answer\n");
        process.exit(7);
      }
      reply(id, { stopReason: "end_turn" });
      break;
    }
    case "session/close":
      reply(id, {});
      break;
    case "session/cancel":
    case undefined:
      break;
    default:
      if (id != null) error(id, -32601, "Method not found");
  }
}
