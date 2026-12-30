import { createInterface } from "node:readline";
import { existsSync, writeFileSync } from "node:fs";

// Offline native-wire peer. It never loads Codex or connects to a model.
const input = createInterface({ input: process.stdin });
const output = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const reply = (id, result) => output({ id, result });
const notify = (method, params) => output({ method, params });
let threadId = "native-chat";
let threadEffort;
let threadConfig;
let developerInstructions;
let threadPermissions;
let turnId;
let heldSteer, heldItem;
let nextTurn = 0;
const userInputs = new Map();
let mode;
let fixtureBackgroundTerminal = false;
let fixtureInventoryReads = 0;
let nextRequest = 1000;
const pending = new Map();
const ask = (method, params, id = ++nextRequest) => new Promise((resolve) => {
  pending.set(id, resolve);
  output({ id, method, params });
});
const complete = (status = "completed", thread = threadId, turn = turnId) => notify("turn/completed", { threadId: thread, turn: { id: turn, status } });
const text = (value, thread = threadId, turn = turnId) => {
  notify("item/started", { threadId: thread, turnId: turn, item: { type: "agentMessage", id: "answer", text: "" } });
  notify("item/agentMessage/delta", { threadId: thread, turnId: turn, itemId: "answer", delta: value });
};

const threadSettings = [];
input.on("line", async (line) => {
  const frame = JSON.parse(line);
  if (!frame.method) {
    pending.get(frame.id)?.(frame.result ?? frame.error);
    pending.delete(frame.id);
    return;
  }
  const params = frame.params ?? {};
  switch (frame.method) {
    case "thread/list": {
      if (existsSync("fixture-disconnect")) process.exit(0);
      const active = !existsSync("fixture-retired");
      if (mode === "fixture-paged-subagents" && params.ancestorThreadId === threadId) {
        reply(frame.id, params.cursor === "next"
          ? { data: [{ id: "live-child", status: { type: "active" } }], nextCursor: null }
          : { data: [{ id: "unloaded-child", status: { type: "idle" } }], nextCursor: "next" });
        return;
      }
      const child = ["fixture-subagent", "fixture-live-parent-with-subagent", "fixture-rejected-root"].includes(mode) && params.ancestorThreadId === threadId;
      reply(frame.id, { data: child ? [{ id: "child", status: { type: active ? "active" : "idle", activeFlags: [] } }] : [], nextCursor: null });
      return;
    }
    case "thread/backgroundTerminals/list": {
      if (existsSync("fixture-disconnect")) process.exit(0);
      if ((mode === "fixture-rejected-root" && params.threadId === threadId) ||
          (mode === "fixture-paged-subagents" && params.threadId === "unloaded-child")) {
        output({ id: frame.id, error: { code: -32602, message: "Thread is not loaded." } });
        return;
      }
      if (["fixture-retry-terminal", "fixture-failing-terminal"].includes(mode)) {
        fixtureInventoryReads++;
        writeFileSync("fixture-inventory-reads", String(fixtureInventoryReads));
        if (fixtureInventoryReads === 1 || mode === "fixture-failing-terminal") {
          output({ id: frame.id, error: { code: -32603, message: "Fixture inventory unavailable" } });
          return;
        }
      }
      if (mode === "fixture-held-terminal" && !existsSync("fixture-retired")) {
        writeFileSync("fixture-list-started", "");
        while (!existsSync("fixture-release-list")) await new Promise(resolve => setTimeout(resolve, 10));
      }
      const active = params.threadId === threadId && fixtureBackgroundTerminal && !existsSync("fixture-retired");
      reply(frame.id, { data: active ? [{ processId: "proc", command: "watch", itemId: "cmd" }] : [], nextCursor: null });
      return;
    }
    case "initialize":
      reply(frame.id, { userAgent: process.argv.includes("--steer-receipts") ? "fixture/0.180.0" : "fixture/0.146.0" });
      return;
    case "initialized": return;
    case "model/list":
      if (process.argv.includes("--fixture-model-list-unavailable")) {
        output({ id: frame.id, error: { code: -32601, message: "Fixture catalog unavailable" } });
        return;
      }
      reply(frame.id, { data: [{ id: "fixture-model", serviceTiers: [{ id: "fast" }] }] });
      return;
    case "thread/start":
    case "thread/resume":
      threadId = params.threadId ?? threadId;
      threadConfig = params.config;
      developerInstructions = params.developerInstructions;
      threadPermissions = { approvalPolicy: params.approvalPolicy, sandbox: params.sandbox };
      if (!(params.approvalPolicy?.granular?.mcp_elicitations === true && params.sandbox === "danger-full-access") && !(params.approvalPolicy === "on-request" && params.sandbox === "read-only")) {
        output({ id: frame.id, error: { code: -32602, message: "Expected full VM permissions" } });
        return;
      }
      reply(frame.id, { thread: { id: threadId }, model: params.model ?? "fixture-model" });
      return;
    case "thread/revert": {
      const turns = [...userInputs.keys()];
      const index = turns.indexOf(params.beforeTurnId);
      if (params.threadId !== threadId || index === -1) {
        output({ id: frame.id, error: { code: -32602, message: "Unknown turn for revert" } });
        return;
      }
      for (const id of turns.slice(index)) userInputs.delete(id);
      reply(frame.id, { thread: { id: threadId } });
      return;
    }
    case "review/start": {
      turnId = `review-${++nextTurn}`;
      reply(frame.id, { turn: { id: turnId, status: "inProgress" } });
      notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
      text(JSON.stringify({ config: process.argv.find(arg => arg.startsWith("review_model=")), target: params.target,
        ...(threadSettings.length ? { settings: threadSettings } : {}) }));
      complete(); return;
    }
    case "thread/settings/update":
      threadSettings.push(params);
      reply(frame.id, {});
      return;
    case "turn/start": {
      // turn/start overrides persist on the native thread. Local clears them
      // through the complete default collaboration settings on the next turn.
      if (params.effort !== undefined) threadEffort = params.effort;
      if (params.collaborationMode?.settings) threadEffort = params.collaborationMode.settings.reasoning_effort ?? undefined;
      turnId = `turn-${++nextTurn}`;
      mode = params.input.map((part) => part.text ?? "").join("");
      if (mode.startsWith("retry-exhausted")) userInputs.set(turnId, mode);
      if (mode.startsWith("refusal:")) {
        output({ id: frame.id, error: { code: -32000, ...JSON.parse(mode.slice(8)) } }); return;
      }
      if (mode === "crash") { process.exit(23); }
      if (mode === "malformed") { process.stdout.write("invalid-json\n"); return; }
      if (mode === "no-ack") return;
      if (mode === "before-ack") {
        text("early");
        complete();
        reply(frame.id, { turn: { id: turnId, status: "inProgress" } });
        return;
      }
      if (mode === "slow-ack") await new Promise((resolve) => setTimeout(resolve, 75));
      reply(frame.id, { turn: { id: turnId, status: "inProgress" } });
      notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
      if (["fixture-terminal", "fixture-subagent", "fixture-held-terminal", "fixture-retry-terminal", "fixture-failing-terminal"].includes(mode)) {
        fixtureBackgroundTerminal ||= mode !== "fixture-subagent";
        complete(); return;
      }
      if (mode === "fixture-cancelled-terminal") {
        fixtureBackgroundTerminal = true;
        complete("interrupted"); return;
      }
      if (mode === "fixture-live-parent-with-subagent") {
        process.once("SIGTERM", async () => {
          writeFileSync("fixture-stop-signal", "");
          while (!existsSync("fixture-release-stop")) await new Promise(resolve => setTimeout(resolve, 5));
          process.exit(0);
        });
        writeFileSync("fixture-child-started", String(process.pid));
        return;
      }
      if (["fixture-rejected-root", "fixture-paged-subagents"].includes(mode)) { complete(); return; }
      if (mode === "fixture-follow-up") {
        writeFileSync("fixture-follow-up-started", "");
        return;
      }
      if (mode.startsWith("retry-exhausted")) {
        if (nextTurn === 2 && !["retry-exhausted-twice", "retry-exhausted-after-output"].includes(mode)) {
          if (mode === "retry-exhausted-policy") {
            text(JSON.stringify({ approvalPolicy: params.approvalPolicy, sandboxPolicy: params.sandboxPolicy }));
            complete(); return;
          }
          text("connected");
          if (mode === "retry-exhausted-check-history") text(` (${userInputs.size} native input)`);
          complete(); return;
        }
        if (mode === "retry-exhausted-after-output") text("already ran");
        const error = { message: "rate limit exceeded", codexErrorInfo: "usageLimitExceeded" };
        notify("error", { threadId, turnId, error, willRetry: true });
        if (mode === "retry-exhausted-steered" || mode === "retry-exhausted-stopping") return;
        if (mode === "retry-exhausted-question") {
          await ask("item/tool/requestUserInput", { threadId, turnId, itemId: "ask",
            questions: [{ id: "route", question: "Which route?", options: [{ label: "A" }] }] });
        }
        if (mode === "retry-exhausted-approval") {
          await ask("item/permissions/requestApproval", { threadId, turnId, itemId: "approval",
            permissions: { network: { enabled: true } } });
        }
        notify("error", { threadId, turnId, error, willRetry: false });
        if (mode === "retry-exhausted-late-output") {
          notify("item/completed", { threadId, turnId: "stale-turn", item: { id: "stale", type: "agentMessage", text: "stale output" } });
          notify("item/completed", { threadId, turnId, item: { id: "answer", type: "agentMessage", text: "original turn output" } });
        }
        return;
      }
      if (mode.startsWith("fixture:")) {
        for (const frame of JSON.parse(mode.slice(8))) {
          const params = { ...frame.params, threadId, turnId };
          if (params.turn) params.turn = { ...params.turn, id: turnId };
          notify(frame.method, params);
        }
        return;
      }
      if (mode === "mode-configuration") {
        text(JSON.stringify({ thread: threadPermissions, turn: { approvalPolicy: params.approvalPolicy, sandboxPolicy: params.sandboxPolicy } }));
        complete(); return;
      }
      if (mode === "question-feature") {
        text(JSON.stringify({ enabled: process.argv.includes("features.default_mode_request_user_input=true"),
          quiet: process.argv.includes("suppress_unstable_features_warning=true") }));
        complete(); return;
      }
      if (mode === "question-roundtrip") {
        if (!process.argv.includes("features.default_mode_request_user_input=true")) {
          text("request_user_input is unavailable in this mode"); complete(); return;
        }
        const response = ask("item/tool/requestUserInput", { threadId, turnId, itemId: "native-question",
          questions: [{ id: "route", question: "Which route?", options: [{ label: "A" }, { label: "B" }], isOther: true }] }, "request-question");
        text("waiting");
        text(JSON.stringify(await response)); complete(); return;
      }
      if (mode === "full-questions") {
        const form = { threadId, turnId, serverName: "Deploys", mode: "form", message: "Where?",
          requestedSchema: { type: "object", properties: { target: { type: "string" } } } };
        const elicit = params => ask("mcpServer/elicitation/request", { ...form, ...params });
        await elicit({ turnId: null });
        text(JSON.stringify([
          await ask("item/commandExecution/requestApproval", { threadId, turnId, itemId: "blocked", command: "fixture" }),
          await elicit({ threadId: "child", _meta: { codex_approval_kind: "mcp_tool_call" }, requestedSchema: { type: "object", properties: {} } }),
          await elicit({ threadId: "child" }),
          await elicit({ mode: "url", url: "https://example.com/login" }),
        ]));
        complete(); return;
      }
      if (mode === "elicitation-roundtrip") {
        const response = ask("mcpServer/elicitation/request", { threadId, turnId, serverName: "Figma", message: "Figma needs a file to open", mode: "form",
          requestedSchema: { type: "object", properties: { file: { type: "string", title: "File" } }, required: ["file"] } }, "request-elicitation");
        text("waiting");
        text(JSON.stringify(await response)); complete(); return;
      }
      if (mode === "approval-roundtrip") {
        const response = ask("item/commandExecution/requestApproval", { threadId, turnId, itemId: "native-approval", command: "git status" });
        text("waiting"); text(JSON.stringify(await response)); complete(); return;
      }
      if (mode.startsWith("approval-fixture:")) {
        const spec = JSON.parse(mode.slice("approval-fixture:".length));
        for (const event of spec.events ?? []) notify(event.method, { ...event.params, threadId, turnId });
        text(JSON.stringify(await ask(spec.method, { ...spec.params, threadId, turnId }, "approval-fixture")));
        complete(); return;
      }
      if (mode === "configuration") {
        text(JSON.stringify({ worker: "ZEROS_WORKER_TOKEN" in process.env, cursor: "CURSOR_API_KEY" in process.env, claude: "ANTHROPIC_AUTH_TOKEN" in process.env, own: !!process.env.ZEROS_CLOUD_PROXY_TOKEN, tokenInArgs: process.argv.some((arg) => arg.includes(process.env.ZEROS_CLOUD_PROXY_TOKEN)) }));
        complete();
        return;
      }
      if (mode === "application-environment") {
        text(JSON.stringify({ application: process.env.APP_SECRET === "synthetic-app-native", selected: process.env.ZEROS_CLOUD_PROXY_TOKEN === "offline-placeholder",
          worker: "CLOUD_V2_WORKER_TOKEN" in process.env, foreignLogin: "ANTHROPIC_API_KEY" in process.env }));
        complete(); return;
      }
      if (mode === "mcp-configuration") {
        text(JSON.stringify({ config: threadConfig, secretInArgs: process.argv.some(arg => arg.includes("fixture-mcp-secret")) }));
        complete(); return;
      }
      if (mode === "machine-instructions") {
        text(JSON.stringify({ developerInstructions }));
        complete(); return;
      }
      if (mode === "cost-configuration" || mode === "settings-configuration") {
        text(JSON.stringify({ model: params.model, effort: params.effort,
          reasoningEffort: params.collaborationMode?.settings.reasoning_effort, effectiveEffort: threadEffort,
          ...(mode === "settings-configuration" ? { serviceTierForTurn: params.serviceTierForTurn } : {}) }));
        complete();
        return;
      }
      if (["wait", "slow-ack", "ignore-interrupt", "settings", "settings-no-reply"].includes(mode)) { text("working"); return; }
      if (mode === "foreign") {
        text("foreign", "other-chat", "other-turn");
        complete("completed", "other-chat", "other-turn");
        text("stale", threadId, "retired-turn");
        complete("completed", threadId, "retired-turn");
      }
      if (mode === "requests") {
        const replies = [];
        for (const method of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/tool/requestUserInput", "mcpServer/elicitation/request", "unsupported/request"]) {
          replies.push(await ask(method, { threadId, turnId, itemId: "question", questions: [] }));
        }
        text(JSON.stringify(replies));
      } else {
        text(mode === "model" ? params.model : "hello");
      }
      complete();
      return;
    }
    case "thread/compact/start": {
      // Codex runs compaction as its own turn and names it only in notifications.
      if (params.threadId !== threadId) {
        output({ id: frame.id, error: { code: -32602, message: "Unknown thread" } });
        return;
      }
      turnId = `compact-${++nextTurn}`;
      reply(frame.id, {});
      notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
      notify("item/started", { threadId, turnId, item: { type: "contextCompaction", id: "compaction" } });
      if (mode === "hold-compaction") return;
      notify("item/completed", { threadId, turnId, item: { type: "contextCompaction", id: "compaction" } });
      notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { total: { totalTokens: 900 }, last: { totalTokens: 120 }, modelContextWindow: 1000 } });
      complete();
      return;
    }
    case "turn/settings/update":
      if (params.threadId !== threadId || params.turnId !== turnId) {
        output({ id: frame.id, error: { code: -32602, message: "Wrong native turn" } });
        return;
      }
      if (mode === "settings-no-reply") return;
      text(JSON.stringify({ settings: params }));
      reply(frame.id, {});
      return;
    case "turn/interrupt":
      if (params.threadId !== threadId || params.turnId !== turnId) {
        output({ id: frame.id, error: { code: -32602, message: "Wrong native turn" } });
        return;
      }
      reply(frame.id, {});
      if (heldSteer === "read at stop") notify("item/started", { threadId, turnId, item: heldItem });
      if (mode === "retry-exhausted-stopping") {
        const error = { message: "rate limit exceeded", codexErrorInfo: "usageLimitExceeded" };
        notify("error", { threadId, turnId, error, willRetry: false });
        return;
      }
      if (mode !== "ignore-interrupt") complete("interrupted");
      return;
    case "turn/steer":
      if (params.threadId !== threadId || params.expectedTurnId !== turnId) {
        output({ id: frame.id, error: { code: -32602, message: "Wrong native turn" } });
        return;
      }
      if (process.argv.includes("--steer-receipts")) {
        const item = { type: "userMessage", id: "native", clientId: params.clientUserMessageId, content: params.input };
        heldSteer = params.input[0].text;
        heldItem = item;
        notify("item/started", { threadId: "other", turnId, item });
        notify("item/completed", { threadId, turnId: "other", item });
        if (heldSteer === "before ack") notify("item/started", { threadId, turnId, item });
        reply(frame.id, { turnId });
        text(" accepted");
        if (heldSteer === "end") complete();
        if (heldSteer === "read") notify("item/completed", { threadId, turnId, item });
        return;
      }
      reply(frame.id, { turnId });
      if (mode === "retry-exhausted-steered") {
        const error = { message: "rate limit exceeded", codexErrorInfo: "usageLimitExceeded" };
        notify("error", { threadId, turnId, error, willRetry: false });
        return;
      }
      text(params.input.map((part) => part.text ?? "").join(""));
      return;
    default:
      output({ id: frame.id, error: { code: -32601, message: "Unsupported method" } });
  }
});
