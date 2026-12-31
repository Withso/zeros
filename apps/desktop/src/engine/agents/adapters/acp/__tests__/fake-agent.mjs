import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, closeSync, existsSync, readFileSync, unlinkSync, watch } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const cwd = process.cwd();
const history = process.env.FIXTURE_HISTORY ?? "resume";
const fork = process.env.FIXTURE_FORK;
const accountModels = new Map([
  ["first fixture connection", "first-account-model"],
  ["second fixture connection", "second-account-model"],
]);
const smallModel = process.env.FIXTURE_CATALOG ?? accountModels.get(process.env.FIXTURE_CATALOG_KEY) ?? "small";
const childSessionId = "fixture-child";
const parentToolId = "delegate";
let sessionId;
let promptInFlight;
let silentInFlight;
let heldResume;
let nextPermissionId = 1;
const awaitingPermission = new Map();
const settings = [
  {
    type: "select", id: "brain", category: "model", name: "Model", currentValue: smallModel,
    options: [{ group: "personal", name: "Personal", options: [
      { value: smallModel, name: "Small" }, { value: "large", name: "Large" },
    ] }],
  },
  {
    type: "select", id: "workflow", category: "mode", name: "Mode", currentValue: "build",
    options: ["build", "plan", "trust"].map(value => ({ value, name: value })),
  },
  {
    type: "select", id: "thinking", category: "thought_level", name: "Effort", currentValue: "low",
    options: ["low", "high"].map(value => ({ value, name: value })),
  },
  { type: "boolean", id: "citations", name: "Citations", currentValue: false },
];

function write(frame) {
  return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
}

function reply(id, result) {
  write({ id, result });
}

function error(id, code, message) {
  write({ id, error: { code, message } });
}

function update(value, owner = sessionId) {
  return write({ method: "session/update", params: { sessionId: owner, update: value } });
}

function message(text, owner = sessionId) {
  return update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, owner);
}

async function replayHistory() {
  if (process.env.FIXTURE_REPLAY_USER) {
    for (const text of JSON.parse(process.env.FIXTURE_REPLAY_USER))
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
  }
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Replayed reasoning" } });
  if (process.env.FIXTURE_REPLAY_TOOL === "1") update({ sessionUpdate: "tool_call", toolCallId: "earlier", name: "run", kind: "execute", title: "Run check", status: "completed" });
  if (process.env.FIXTURE_REPLAY_PLAN === "1") {
    const { frameCount, paddingBytes = 0 } = JSON.parse(readFileSync(join(cwd, "replay-plan.json"), "utf8"));
    const padding = "é".repeat(Math.floor(paddingBytes / Buffer.byteLength("é")));
    for (let index = 1; index <= frameCount; index++) {
      if (!message(`Replayed frame ${index}${padding}`)) await once(process.stdout, "drain");
    }
  } else {
    message("Replayed history");
  }
  update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "loaded", description: "Restored command" }] });
}

function note(method, details = {}) {
  if (process.env.FIXTURE_AUDIT !== "1") return;
  appendFileSync(join(cwd, "calls.jsonl"), JSON.stringify({ pid: process.pid, method, ...details }) + "\n");
}

function declaredChild(child = childSessionId, parent = parentToolId) {
  update({ sessionUpdate: "tool_call", toolCallId: parent, title: "Collect evidence", kind: "other", status: "in_progress" });
  write({ method: "fixture/child", params: { sessionId, childSessionId: child, parentToolId: parent } });
}

function childExtension(event, rootSessionId = sessionId) {
  write({ method: "opencode/session/child_update", params: {
    rootSessionId, childSessionId, parentSessionId: rootSessionId, depth: 1, title: "Collect evidence", ...event,
  } });
}

function task(toolCallId, delegatedSessionId, owner = sessionId) {
  update({ sessionUpdate: "tool_call", toolCallId, name: "task", kind: "think", title: "Collect with task", status: "in_progress" }, owner);
  update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed",
    rawOutput: { metadata: { sessionId: delegatedSessionId } } }, owner);
}

function requestPermission(owner, { toolCallId = "edit", allowOnce = true, reuseId, duplicate = false, childHint } = {}, onReply) {
  const permissionId = reuseId ?? "gate-" + nextPermissionId++;
  awaitingPermission.set(permissionId, onReply);
  const frame = {
    method: "session/request_permission", id: permissionId,
    params: {
      sessionId: owner,
      toolCall: { toolCallId, title: "Edit notes", kind: "edit", _meta: childHint ? { "fixture/child-session": childHint } : undefined },
      options: [
        { optionId: "deny-forever-81", kind: "reject_always", name: "Never edit" },
        { optionId: "remember-27", kind: "allow_always", name: "Remember for this workspace" },
        ...(allowOnce ? [{ optionId: "this-edit", kind: "allow_once", name: "Only this edit" }] : []),
      ],
    },
  };
  write(frame);
  if (duplicate) write(frame);
}

function gate(owner, id, options) {
  promptInFlight = id;
  requestPermission(owner, options, outcome => {
    if (promptInFlight != null) reply(promptInFlight, { stopReason: outcome?.outcome === "selected" ? "end_turn" : "cancelled" });
    promptInFlight = undefined;
  });
}

function transcript() {
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking" } });
  update({ sessionUpdate: "available_commands_update", availableCommands: [
    { name: "review", description: "Review this checkout", input: { hint: "path" } },
  ] });
  update({ sessionUpdate: "session_info_update", title: "Review notes", updatedAt: "2026-01-13T00:00:00.000Z" });
  update({ sessionUpdate: "tool_call", toolCallId: "read", kind: "read", title: "Read notes", status: "in_progress",
    rawInput: { path: "notes.md" }, locations: [{ path: "notes.md", line: 3 }] });
  update({ sessionUpdate: "tool_call_update", toolCallId: "read", name: "read_file", status: "completed", rawInput: { path: "notes.md" } });
  for (const kind of ["read", "mcp"]) {
    update({ sessionUpdate: "tool_call", toolCallId: kind + "-body", kind, title: "Look up note", status: "completed",
      content: [{ type: "content", content: { type: "text", text: "A nested result" } }] });
  }
  update({ sessionUpdate: "tool_call_update", toolCallId: "edit", kind: "edit", title: "Edit notes", status: "completed",
    content: [{ type: "diff", path: "notes.md", oldText: "draft", newText: "ready" }] });
  update({ sessionUpdate: "tool_call", toolCallId: "process", kind: "execute", title: "Run check", status: "completed",
    rawInput: { command: "pwd" }, content: [{ type: "content", content: { type: "text", text: "/scratch" } }] });
  update({ sessionUpdate: "tool_call", toolCallId: "failed", kind: "search", title: "Find", status: "failed", rawOutput: { message: "missing" } });
  update({ sessionUpdate: "agent_message_chunk", content: { type: "resource_link", uri: "file:///scratch/plan.md", name: "plan.md" } });
  update({ sessionUpdate: "usage_update", used: 44, size: 128, cost: { currency: "USD", amount: 0.01 } });
  message("Ready");
}

function handlePrompt(params, id) {
  const command = params.prompt?.[0]?.text;
  note("session/prompt", {
    sessionId: params.sessionId, command, types: params.prompt.map(block => block.type),
    ...(process.env.FIXTURE_CAPTURE_PROMPT === "1" ? { wirePrompt: params.prompt, wireKeys: Object.keys(params).sort() } : {}),
  });
  switch (command) {
    case "start detached shell":
    case "start background shell": {
      const detached = command === "start detached shell";
      const shell = spawn(process.execPath, ["-e", "setTimeout(() => {}, " + (detached ? 15000 : 120000) + ")"], { stdio: "ignore", detached });
      if (detached) note("detached", { shellPid: shell.pid });
      const toolCallId = "fixture-shell";
      update({ sessionUpdate: "tool_call", name: "shell", kind: "execute", toolCallId, status: "pending" });
      update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", rawInput: { command: "npm run dev", background: true } });
      update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed",
        rawOutput: { metadata: { status: "running", truncated: false, shellID: "sh_fixture", pid: shell.pid } } });
      break;
    }
    case "matrix":
      transcript();
      reply(id, { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 8, thoughtTokens: 3, cachedReadTokens: 4, cachedWriteTokens: 2 } });
      return;
    case "zero usage":
      reply(id, { stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedReadTokens: 0 } });
      return;
    case "usage only":
      update({ sessionUpdate: "usage_update", used: 10, size: 128 });
      break;
    case "replace command catalog":
      update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      break;
    case "hold without output":
      promptInFlight = id;
      return;
    case "child":
      declaredChild();
      message("Child text", childSessionId);
      update({ sessionUpdate: "tool_call", toolCallId: "child-read", title: "Child read", kind: "read", status: "completed" }, childSessionId);
      break;
    case "buffered child":
    case "finished before binding":
      childExtension({ type: "update", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Foreign child result" },
      } }, "other-chat");
      childExtension({ type: "update", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Early child result" },
      } });
      if (command === "finished before binding") childExtension({ type: "status", status: "completed" });
      declaredChild();
      break;
    case "child gate":
      declaredChild();
      gate(childSessionId, id);
      return;
    case "forwarded gate":
      declaredChild();
      update({ sessionUpdate: "tool_call", toolCallId: "child-edit", title: "Child edit", kind: "edit", status: "pending" }, childSessionId);
      gate(sessionId, id, { toolCallId: "child-edit" });
      return;
    case "two hinted gates": {
      const secondChild = "fixture-child-two";
      declaredChild();
      declaredChild(secondChild, "delegate-two");
      promptInFlight = id;
      for (const child of [childSessionId, secondChild]) {
        requestPermission(sessionId, { childHint: child }, outcome => {
          if (outcome?.outcome === "selected") {
            update({ sessionUpdate: "tool_call", toolCallId: "edit", title: "Child edit", kind: "edit", status: "completed" }, child);
          }
        });
      }
      return;
    }
    case "unbound hinted gate":
      declaredChild();
      update({ sessionUpdate: "tool_call", toolCallId: "edit", title: "Known child edit", kind: "edit", status: "pending" }, childSessionId);
      gate(sessionId, id, { childHint: "unverified-child" });
      return;
    case "unknown gate":
      gate("other-chat", id);
      return;
    case "agent without child id":
      update({ sessionUpdate: "tool_call", toolCallId: "launch", title: "invoke_subagent", kind: "other", status: "completed" });
      break;
    case "sparse child":
      task(parentToolId, childSessionId);
      message("Child after sparse completion", childSessionId);
      update({ sessionUpdate: "tool_call", toolCallId: "lookup", name: "read", kind: "read", title: "Look up note", status: "in_progress" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "lookup", name: "task", kind: "think", status: "completed",
        rawOutput: { metadata: { sessionId: "unverified-child" } } });
      message("Unverified child output", "unverified-child");
      break;
    case "nested child":
      declaredChild();
      update({ sessionUpdate: "tool_call", toolCallId: "nested-launch", title: "Root read", kind: "read", status: "completed" });
      task("nested-launch", "fixture-grandchild", childSessionId);
      message("Grandchild report", "fixture-grandchild");
      break;
    case "child state":
      declaredChild();
      update({ sessionUpdate: "session_info_update", title: "Child-only title" }, childSessionId);
      update({ sessionUpdate: "current_mode_update", currentModeId: "trust" }, childSessionId);
      update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "private", description: "For child" }] }, childSessionId);
      update({ sessionUpdate: "usage_update", used: 980, size: 1000 }, childSessionId);
      update({ sessionUpdate: "config_option_update", configOptions: [] }, childSessionId);
      break;
    case "tool ID collision":
      declaredChild();
      update({ sessionUpdate: "tool_call", toolCallId: "1", title: "Parent read", kind: "read", status: "in_progress" });
      update({ sessionUpdate: "tool_call", toolCallId: "1", title: "Nested read", kind: "read", status: "in_progress" }, childSessionId);
      update({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" }, childSessionId);
      break;
    case "gate":
      gate(sessionId, id);
      return;
    case "reused gate":
      gate(sessionId, id, { toolCallId: "second-edit", reuseId: "gate-1" });
      return;
    case "duplicate gate":
      gate(sessionId, id, { duplicate: true });
      message("Permission frames sent");
      return;
    case "persistent gate":
      gate(sessionId, id, { allowOnce: false });
      return;
    case "hold":
      promptInFlight = id;
      message("Started");
      return;
    // Antigravity 1.5.23 wire shape: a mid-turn prompt settles the running one
    // at once, then the same generation continues under the newer request.
    case "superseding follow-up":
      if (promptInFlight != null) reply(promptInFlight, { stopReason: "end_turn" });
      promptInFlight = id;
      message("Continued original");
      return;
    case "superseding rejected follow-up":
      if (promptInFlight != null) reply(promptInFlight, { stopReason: "end_turn" });
      promptInFlight = undefined;
      message("Continued original");
      error(id, -32603, "Follow-up refused");
      return;
    case "superseding failure":
      if (promptInFlight != null) error(promptInFlight, -32603, "Original failed");
      promptInFlight = id;
      return;
    case "silent follow-up":
      silentInFlight = id;
      return;
    case "follow-up":
      message("Applied follow-up");
      reply(id, { stopReason: "end_turn" });
      if (promptInFlight != null) reply(promptInFlight, { stopReason: "end_turn" });
      promptInFlight = undefined;
      return;
    case "foreign":
      message("WRONG SESSION", "other-chat");
      message("Correct session");
      break;
    case "quota recovered":
    case "quota warning":
      message("\n⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded for this model.");
      if (command === "quota recovered") message("Hello");
      reply(id, { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 0 } });
      return;
    case "auth failure":
      error(id, -32000, "Authentication required");
      return;
    case "request failure":
      error(id, -32602, "Invalid request");
      return;
    case "max_tokens":
    case "max_turn_requests":
    case "refusal":
      reply(id, { stopReason: command });
      return;
    case '/fixture  --label "two words"':
    case "empty":
      break;
    case "/fixture cancelled":
      reply(id, { stopReason: "cancelled" });
      return;
    default:
      message("Hello");
  }
  reply(id, { stopReason: "end_turn" });
}

// The caller triggers controls after observing a protocol boundary.
const controls = process.env.FIXTURE_AUDIT === "1" ? watch(cwd, (_, filename) => {
  for (const action of ["release", "release-resume", "disconnect", "close-stdout", "late-gate", "wake", "parent-wake", "heartbeat", "finish"]) {
    const name = action + "-" + process.pid;
    if (filename !== name || !existsSync(join(cwd, name))) continue;
    unlinkSync(join(cwd, name));
    if (action === "disconnect") process.exit(0);
    if (action === "close-stdout") {
      // The adapter stops this process once stdout ends, so the audit line is written first.
      note("stdout closed");
      closeSync(1);
    }
    if (action === "late-gate") requestPermission(childSessionId);
    if (action === "wake") message("Late child result", childSessionId);
    if (action === "parent-wake") {
      message("Late parent result");
      update({ sessionUpdate: "usage_update", used: 48, size: 128 });
    }
    if (action === "heartbeat") message("Still working");
    if (action === "finish") {
      childExtension({ type: "status", status: "completed" });
      message("Finished child report", childSessionId);
    }
    if (action === "release" && promptInFlight != null) {
      reply(promptInFlight, { stopReason: "end_turn" });
      promptInFlight = undefined;
    }
    if (action === "release" && silentInFlight != null) {
      reply(silentInFlight, { stopReason: "end_turn" });
      silentInFlight = undefined;
    }
    if (action === "release-resume" && heldResume != null) {
      reply(heldResume, { sessionId, configOptions: settings });
      heldResume = undefined;
    }
  }
}) : undefined;

for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params = {}, result } = JSON.parse(line);
  if (method && method !== "session/prompt") note(method, { sessionId: params.sessionId,
    ...(method === "initialize" ? { clientInfo: params.clientInfo, clientCapabilities: params.clientCapabilities, revision: process.env.FIXTURE_REV } : {}) });
  const failure = method === "session/prompt" ? process.env.FIXTURE_PROMPT_ERROR
    : ["session/new", "session/resume", "session/load"].includes(method) && process.env.FIXTURE_OPEN_ERROR;
  if (failure) {
    write({ id, error: JSON.parse(failure) });
    continue;
  }
  switch (method) {
    case "initialize":
      if (params.protocolVersion !== 1 || params.clientCapabilities?.fs || params.clientCapabilities?.terminal) {
        error(id, -32602, "Unexpected initialize capabilities");
        break;
      }
      reply(id, {
        protocolVersion: 1,
        ...(process.env.FIXTURE_RUNTIME_VERSION ? { agentInfo: { name: "Fixture", version: process.env.FIXTURE_RUNTIME_VERSION } } : {}),
        agentCapabilities: { loadSession: history !== "fresh", mcpCapabilities: { http: true },
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { ...(history === "resume" ? { resume: {} } : {}), ...(fork ? { fork: {} } : {}), close: {} } },
      });
      break;
    case "session/new":
    case "session/load":
    case "session/resume":
      if (method === "session/resume" && process.env.FIXTURE_RESUME_UNAVAILABLE === "1") {
        error(id, -32601, "Method not found");
        break;
      }
      if (method === "session/load" && process.env.FIXTURE_LOAD_ERROR) {
        const code = Number(process.env.FIXTURE_LOAD_ERROR);
        const description = new Map([
          [-32002, "Requested resource not found"], [-32000, "Authentication required"], [-32602, "Invalid params"],
        ]).get(code);
        // As OpenCode says it of a session that it never stored.
        error(id, code, process.env.FIXTURE_LOAD_GONE ? `${description}: session not found: ${params.sessionId}` : description);
        break;
      }
      sessionId = params.sessionId ?? randomUUID();
      note("session mcp", { servers: params.mcpServers.map(({ name, env, headers, url }) => ({
        name, envNames: env?.map(entry => entry.name), headerNames: headers?.map(entry => entry.name), url,
      })) });
      if (method === "session/resume" && existsSync(join(cwd, "hold-resume"))) {
        unlinkSync(join(cwd, "hold-resume"));
        heldResume = id;
        note("resume held");
        break;
      }
      if (method === "session/load") await replayHistory();
      if (process.env.FIXTURE_COMMAND_CATALOG) {
        const availableCommands = process.env.FIXTURE_COMMAND_CATALOG === "1"
          ? [{ name: "fixture", description: "Run fixture" }]
          : JSON.parse(process.env.FIXTURE_COMMAND_CATALOG);
        update({ sessionUpdate: "available_commands_update", availableCommands });
      }
      if (method === "session/new" && process.env.FIXTURE_CATALOG) {
        update({ sessionUpdate: "session_info_update", title: "Discovery scratch session" });
        requestPermission(sessionId, {}, () => reply(id, { sessionId, configOptions: settings }));
        break;
      }
      reply(id, { sessionId, configOptions: settings });
      break;
    case "session/fork": {
      if (!fork) { error(id, -32601, "Fork unavailable"); break; }
      const forked = fork === "echo" ? params.sessionId : randomUUID();
      sessionId ??= forked;
      reply(id, { sessionId: forked, configOptions: settings });
      break;
    }
    case "session/set_config_option": {
      const option = settings.find(entry => entry.id === params.configId);
      if (!option) { error(id, -32602, "Unknown option"); break; }
      option.currentValue = params.value;
      // Like Antigravity, each model can list its own reasoning levels.
      if (process.env.FIXTURE_MODEL_EFFORTS && option.category === "model") {
        const thinking = settings.find(entry => entry.id === "thinking");
        thinking.options = (params.value === "large" ? ["low", "medium", "high"] : ["low", "high"]).map(value => ({ value, name: value }));
      }
      note("configured", { configId: params.configId, value: params.value });
      reply(id, { configOptions: settings });
      break;
    }
    case "session/prompt":
      handlePrompt(params, id);
      break;
    case undefined: {
      if (typeof id === "string" && id.startsWith("gate-")) note("permission reply", { outcome: result?.outcome });
      const onReply = awaitingPermission.get(id);
      awaitingPermission.delete(id);
      onReply?.(result?.outcome);
      break;
    }
    case "session/cancel":
      if (promptInFlight != null) reply(promptInFlight, { stopReason: process.env.FIXTURE_CANCEL_END_TURN === "1" ? "end_turn" : "cancelled" });
      promptInFlight = undefined;
      break;
    case "session/close":
      if (process.env.FIXTURE_CLOSE_TAIL === "1") {
        note("close tail", { sessionId });
        message("Retired connection output");
      }
      reply(id, {});
      controls?.close();
      break;
    default:
      if (id != null) error(id, -32601, "Unknown method");
  }
}
controls?.close();
