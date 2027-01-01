import { expect, it } from "vitest";
import * as shared from "@zeros/protocol/cloud-v2-relay";
// Test-only: the control plane deploys independently and mirrors Zod 4 in Zod 3.
import * as control from "../../../control-plane/src/cloud/contract";
import * as sharedPrompts from "@zeros/protocol/cloud-v2-prompts";
import * as controlPrompts from "../../../control-plane/src/cloud/prompt-contract";
import { CLIENT_A, WORKSPACE_ID, config } from "./worker-fixtures";
import { CloudV2ControlFrameSchema as legacyWorkerFrame } from "../../../control-plane/src/cloud/__fixtures__/worker-contract-before-identity";

it("keeps private review identity optional, bounded and strict across independently deployed peers", () => {
  const codeReview = { userId: CLIENT_A, userName: "Fixture reviewer" };
  for (const contract of [shared, control]) {
    for (const value of [undefined, { userId: CLIENT_A }, codeReview]) {
      const frame = { ...config, ...(value ? { codeReview: value } : {}) };
      expect(contract.CloudV2ControlFrameSchema.parse(frame)).toEqual(frame);
    }
    for (const value of [null, {}, { userId: "foreign" }, { ...codeReview, userName: "" }, { ...codeReview, userName: "  " },
      { ...codeReview, userName: "x".repeat(257) }, { ...codeReview, userName: "line\nbreak" }, { ...codeReview, actor: "chosen" }])
      expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, codeReview: value }).success).toBe(false);
  }
  expect(shared.CloudV2ControlFrameSchema.parse(legacyWorkerFrame.parse(config))).toEqual(config);
  expect(legacyWorkerFrame.safeParse({ ...config, codeReview }).success).toBe(false);
});

it("keeps optional managed Git identity bounded and identical across the independently deployed contracts", () => {
  const identity = { name: "Fixture Contributor", email: "123+contributor@users.noreply.github.com" };
  for (const contract of [shared, control]) {
    for (const gitIdentity of [undefined, null, identity])
      expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, ...(gitIdentity === undefined ? {} : { gitIdentity }) }).success).toBe(true);
    for (const gitIdentity of [{ ...identity, name: "" }, { ...identity, name: "x".repeat(257) },
      { ...identity, name: "bad\nname" }, { ...identity, email: "123+name@evil.test" }, { ...identity, token: "private" }])
      expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, gitIdentity }).success).toBe(false);
  }
  expect(shared.CloudV2ControlFrameSchema.parse(legacyWorkerFrame.parse(config))).toEqual(config);
  expect(legacyWorkerFrame.safeParse({ ...config, gitIdentity: identity }).success).toBe(false);
});

it("keeps the standalone control-plane constants identical to the worker contract", () => {
  for (const name of ["CLOUD_V2_RELAY_PROTOCOL", "CLOUD_V2_WORKER_PORT", "CLOUD_V2_WORKER_BRIDGE_PATH", "CLOUD_V2_WORKER_BRIDGE_PROTOCOL", "CLOUD_V2_MAX_FRAME_BYTES", "CLOUD_V2_MAX_HISTORY_ROWS", "GITHUB_TOKEN_HOLD_FEATURE", "GITHUB_TOKEN_LONG_HOLD_FEATURE", "HISTORY_CADENCE_FEATURE", "HISTORY_GZIP_FEATURE", "CLOUD_V2_HISTORY_GZIP_MAX_RATIO", "MCP_TOOL_PERMISSIONS_WORKER_FEATURE", "MCP_ALWAYS_ALLOW_WORKER_FEATURE", "MCP_TOOL_ACCOUNT_WORKER_FEATURE", "AGENT_HANDOVERS_WORKER_FEATURE"] as const)
    expect(control[name]).toBe(shared[name]);
});

it("keeps user-token recovery optional and validates the digest identically on both deployments", () => {
  const request = { t: "request", id: CLIENT_A, kind: "github-token", purpose: "gh" };
  for (const contract of [shared, control]) {
    expect(contract.CloudV2ControlFrameSchema.safeParse(config).success).toBe(true);
    expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, githubUserTokens: 1 }).success).toBe(true);
    expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, githubUserTokens: 2 }).success).toBe(false);
    expect(contract.CloudV2WorkerFrameSchema.safeParse(request).success).toBe(true);
    expect(contract.CloudV2WorkerFrameSchema.safeParse({ ...request, failedTokenSha256: "a".repeat(64) }).success).toBe(true);
    for (const failedTokenSha256 of ["", "A".repeat(64), "a".repeat(63), "a".repeat(64) + "\n", null])
      expect(contract.CloudV2WorkerFrameSchema.safeParse({ ...request, failedTokenSha256 }).success).toBe(false);
  }
  expect(legacyWorkerFrame.safeParse({ ...config, githubUserTokens: 1 }).success).toBe(false);
});

const history = { t: "history", messages: { chatId: "native-chat", rows: [{ msgId: "native-row", kind: "user", payload: "{}", createdAt: 1 }] } };
const cases = {
  CloudV2WorkerFrameSchema: [
    { t: "hello", protocol: 2, workerVersion: "fixture", capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: ["codex", "claude", "cursor"] } },
    { t: "frame", clientId: "*", frame: { type: "DB_CHANGED" } }, history,
    { t: "idle", idle: true }, { t: "request", id: CLIENT_A, kind: "github-token" }, { t: "stop-ack", id: CLIENT_A },
  ],
  CloudV2ControlFrameSchema: [config, { ...config, promptOutbox: 1 }, { t: "prompts" }, { t: "open", clientId: CLIENT_A }, { t: "close", clientId: CLIENT_A },
    { t: "frame", clientId: CLIENT_A, frame: { type: "AGENT_CANCEL" } }, { t: "stop", id: CLIENT_A },
    { t: "reply", id: CLIENT_A, token: "synthetic-github-token", expiresAt: 1 }, { t: "refusal", id: CLIENT_A, code: "unavailable" }],
  CloudV2WorkerHelloSchema: [{ protocol: 2, bootId: WORKSPACE_ID, runtimeSha256: "a".repeat(64) }],
  CloudV2WorkerHistorySchema: [{ ...history, bootId: WORKSPACE_ID, sequence: 1 }],
  CloudV2WorkerActivitySchema: [{ idle: false }],
  CloudV2WorkerActivityReplySchema: [{ loginRevision: "3", state: "running" }],
  CloudV2WorkerTimingSchema: ["worker_checkout", "worker_workspace_state", "worker_workspace_metadata", "worker_workspace_remote", "worker_workspace_poll", "worker_workspace_watch"]
    .map(phase => ({ phase, durationMs: 42 })),
  RuntimeMcpServerSchema: [
    { id: WORKSPACE_ID, name: "fixture", transport: "stdio", command: "tool", args: ["literal arg"], cwd: "~", env: { KEY: "fixture" }, listen_url: "http://127.0.0.1:3333/mcp" },
    { id: WORKSPACE_ID, name: "fixture", transport: "http", url: "https://example.test/mcp", headers: { "X-Key": "fixture" }, auth: "oauth", disabled_tools: ["blocked"] },
    { id: WORKSPACE_ID, name: "fixture", transport: "sse", url: "https://example.test/sse" },
    { id: WORKSPACE_ID, name: "fixture", transport: "stdio", command: "tool", tool_permissions: { v: 1, defaults: { read_only: "allow", changes: "ask" }, tools: { drop: "off" } } },
    { id: WORKSPACE_ID, name: "fixture", transport: "http", url: "https://example.test/mcp", disabled_tools: ["drop"], tool_permissions: { v: 1, tools: { drop: "off", write: "ask", read: "allow" } } },
    { id: WORKSPACE_ID, name: "fixture", transport: "http", url: "https://example.test/mcp", tool_permissions: { v: 1 }, member_tool_permissions: { v: 1, defaults: { changes: "ask" }, tools: { read: "off" } } },
    { id: WORKSPACE_ID, name: "fixture", transport: "http", url: "https://example.test/mcp", auth: "oauth", tool_permissions: { v: 1, tools: { write: "ask" } }, account: "ada@acme.example" },
  ],
} as const;

it.each(Object.keys(cases) as Array<keyof typeof cases>)("keeps %s acceptance and strictness in sync", name => {
  for (const value of cases[name]) {
    expect(shared[name].safeParse(value).success).toBe(true);
    expect(control[name].parse(value)).toEqual(shared[name].parse(value));
    for (const invalid of [null, {}, { ...value, unrelated: true }]) {
      expect(shared[name].safeParse(invalid).success).toBe(false);
      expect(control[name].safeParse(invalid).success).toBe(false);
    }
  }
});

it("keeps optional MCP capability/config bounds identical and rejects secret-bearing extension fields", () => {
  const server = cases.RuntimeMcpServerSchema[1];
  const capabilities = cases.CloudV2WorkerFrameSchema[0].capabilities;
  for (const contract of [shared, control]) {
    expect(contract.CloudV2WorkerFrameSchema.safeParse({ ...cases.CloudV2WorkerFrameSchema[0], capabilities: { ...capabilities, mcp: 1 } }).success).toBe(true);
    expect(contract.CloudV2WorkerFrameSchema.safeParse({ ...cases.CloudV2WorkerFrameSchema[0], capabilities: { ...capabilities, mcp: 2 } }).success).toBe(false);
    expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, mcpServers: cases.RuntimeMcpServerSchema }).success).toBe(true);
    expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, mcpServers: Array.from({ length: 129 }, () => server) }).success).toBe(false);
    for (const patch of [{ name: "x".repeat(129) }, { id: "11111111-1111-9111-1111-111111111111" }, { refresh_token: "forbidden" },
      { headers: Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`KEY_${i}`, "fixture"])) }, { headers: { KEY: "x".repeat(16385) } }])
      expect(contract.RuntimeMcpServerSchema.safeParse({ ...server, ...patch }).success).toBe(false);
  }
});

it("keeps optional MCP tool permissions strict and bounded identically on both deployments", () => {
  const server = cases.RuntimeMcpServerSchema[2];
  for (const contract of [shared, control]) {
    for (const tool_permissions of [{ v: 1 }, { v: 1, defaults: {} }, { v: 1, tools: Object.fromEntries(Array.from({ length: 1024 }, (_, i) => [`t${i}`, "allow"])) }])
      expect(contract.RuntimeMcpServerSchema.safeParse({ ...server, tool_permissions }).success).toBe(true);
    for (const tool_permissions of [null, {}, { v: 2 }, { v: 1, extra: true }, { v: 1, defaults: { writes: "ask" } }, { v: 1, defaults: { changes: "deny" } },
      { v: 1, tools: { drop: "deny" } }, { v: 1, tools: { "": "off" } }, { v: 1, tools: { ["x".repeat(257)]: "off" } },
      { v: 1, tools: Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`t${i}`, "off"])) }])
      expect(contract.RuntimeMcpServerSchema.safeParse({ ...server, tool_permissions }).success).toBe(false);
  }
  for (const contract of [shared, control])
    for (const member_tool_permissions of [null, {}, { v: 2 }, { v: 1, tools: { drop: "deny" } }])
      expect(contract.RuntimeMcpServerSchema.safeParse({ ...server, member_tool_permissions }).success).toBe(false);
  // Workers already in the field reject the field, so it is sent only on opt-in.
  const { tool_permissions: _permissions, ...legacy } = cases.RuntimeMcpServerSchema[4];
  expect(legacyWorkerFrame.safeParse({ ...config, mcpServers: [legacy] }).success).toBe(true);
  expect(legacyWorkerFrame.safeParse({ ...config, mcpServers: [cases.RuntimeMcpServerSchema[4]] }).success).toBe(false);
});

it("keeps a turn lease's mcpEditable bounded identically on both deployments (mcp-always-allow-v1)", () => {
  const lease = { contextId: WORKSPACE_ID, userId: WORKSPACE_ID, generation: "1", expiresAt: 1, agents: { claude: { apiKey: "fixture-claude-api-key" } }, gitIdentity: null,
    mcpServers: [cases.RuntimeMcpServerSchema[1]] };
  for (const contract of [shared, control]) {
    expect(contract.CloudV2TurnLeaseSchema.safeParse(lease).success).toBe(true);
    expect(contract.CloudV2TurnLeaseSchema.safeParse({ ...lease, mcpEditable: [WORKSPACE_ID] }).success).toBe(true);
    for (const mcpEditable of [["not-an-id"], Array.from({ length: 129 }, () => WORKSPACE_ID), WORKSPACE_ID, null])
      expect(contract.CloudV2TurnLeaseSchema.safeParse({ ...lease, mcpEditable }).success).toBe(false);
  }
});

it("offers the person's own computers only as 1, in the configuration and in a turn's lease (agent-handovers-v1)", () => {
  const lease = { contextId: WORKSPACE_ID, userId: WORKSPACE_ID, generation: "1", expiresAt: 1, agents: { claude: { apiKey: "fixture-claude-api-key" } }, gitIdentity: null };
  for (const contract of [shared, control]) for (const agentHandovers of [undefined, 1, 0, 2, true]) {
    const offered = agentHandovers === undefined ? {} : { agentHandovers }, fits = agentHandovers === undefined || agentHandovers === 1;
    expect(contract.CloudV2TurnLeaseSchema.safeParse({ ...lease, ...offered }).success).toBe(fits);
    expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, ...offered }).success).toBe(fits);
  }
  expect(legacyWorkerFrame.safeParse({ ...config, agentHandovers: 1 }).success).toBe(false);
});

it("keeps the MCP account name bounded and display-only identically on both deployments", () => {
  const server = cases.RuntimeMcpServerSchema[6];
  for (const contract of [shared, control]) {
    for (const account of ["Work", "x".repeat(128), "Ada Lovelace (Acme)"])
      expect(contract.RuntimeMcpServerSchema.safeParse({ ...server, account }).success).toBe(true);
    for (const account of ["", "x".repeat(129), "ada\nadmin", "tab\tname", 1, null])
      expect(contract.RuntimeMcpServerSchema.safeParse({ ...server, account }).success).toBe(false);
  }
  // Workers already in the field reject the field, so it is sent only on opt-in.
  const { tool_permissions: _permissions, ...plain } = server, { account: _account, ...released } = plain;
  expect(legacyWorkerFrame.safeParse({ ...config, mcpServers: [released] }).success).toBe(true);
  expect(legacyWorkerFrame.safeParse({ ...config, mcpServers: [plain] }).success).toBe(false);
});

it("rejects stale protocol, malformed revisions and oversized or unordered history inputs on both sides", () => {
  for (const contract of [shared, control]) {
    expect(contract.CloudV2WorkerHelloSchema.safeParse({ ...cases.CloudV2WorkerHelloSchema[0], protocol: 1 }).success).toBe(false);
    for (const loginRevision of ["-1", "01", "", 1])
      expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, loginRevision }).success).toBe(false);
    for (const sequence of [-1, 0, 0.5, Number.MAX_SAFE_INTEGER + 1])
      expect(contract.CloudV2WorkerHistorySchema.safeParse({ ...cases.CloudV2WorkerHistorySchema[0], sequence }).success).toBe(false);
    expect(contract.CloudV2WorkerHistorySchema.safeParse({ ...cases.CloudV2WorkerHistorySchema[0],
      messages: { ...history.messages, rows: Array.from({ length: 501 }, () => history.messages.rows[0]) } }).success).toBe(false);
  }
});

it("keeps optional workspace setup and its bounds identical on both config schemas", () => {
  for (const contract of [shared, control]) {
    for (const setup of [undefined, "", "pnpm install", "x".repeat(8000)])
      expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, workspace: { ...config.workspace, setup } }).success).toBe(true);
    for (const setup of ["x".repeat(8001), null, 1])
      expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, workspace: { ...config.workspace, setup } }).success).toBe(false);
  }
});

it("keeps the negotiated history cadence closed and identical on both config schemas, and unknown to older workers", () => {
  for (const contract of [shared, control]) {
    expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, historyCadence: "turn-30s" }).success).toBe(true);
    for (const historyCadence of ["conductor", "turn-60s", 1, null])
      expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, historyCadence }).success).toBe(false);
  }
  expect(legacyWorkerFrame.safeParse({ ...config, historyCadence: "turn-30s" }).success).toBe(false);
});

it("keeps the gzip history batch offer closed and identical on both config schemas, and unknown to older workers", () => {
  for (const contract of [shared, control]) {
    expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, historyBatch: 1, historyGzip: 1 }).success).toBe(true);
    for (const historyGzip of [0, 2, true, "gzip", null])
      expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, historyGzip }).success).toBe(false);
  }
  expect(legacyWorkerFrame.safeParse({ ...config, historyGzip: 1 }).success).toBe(false);
});

it("keeps the optional checkout-v2 base commit identical on both config schemas", () => {
  for (const contract of [shared, control]) {
    for (const baseCommit of [undefined, "a".repeat(40)])
      expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, workspace: { ...config.workspace, baseCommit } }).success).toBe(true);
    for (const baseCommit of ["", "a".repeat(39), "a".repeat(41), "A".repeat(40), "g".repeat(40), "main", null, 1])
      expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, workspace: { ...config.workspace, baseCommit } }).success).toBe(false);
  }
});

it("keeps durable HTTP prompt bounds and strict schemas identical across Zod versions", () => {
  const payload = { chatId: "chat", userMessageId: CLIENT_A, agentId: "codex", model: "gpt-6-luna", effort: "low",
    prompt: [{ type: "text", text: "ok" }], startedAt: 1 };
  const receipt = { workspaceId: WORKSPACE_ID, chatId: "chat", userMessageId: CLIENT_A,
    sequence: "1", epoch: "0", workspaceState: "running", acceptedAt: new Date(0).toISOString() };
  const examples = {
    CloudV2PromptSchema: payload,
    CloudV2PromptReceiptSchema: receipt,
    CloudV2PromptPullSchema: { waitMs: 60_000, held: [CLIENT_A] },
    CloudV2PromptPullReplySchema: { prompts: [{ payload, receipt, deliveryId: CLIENT_A }], stops: [] },
    CloudV2PromptBeginSchema: { userMessageId: CLIENT_A, deliveryId: CLIENT_A, dispatchId: WORKSPACE_ID },
    CloudV2PromptOutcomeSchema: { userMessageId: CLIENT_A, dispatchId: WORKSPACE_ID, state: "completed" },
    CloudV2PromptStopSchema: { chatId: "chat", throughEpoch: "1" },
  };
  expect(controlPrompts.CLOUD_V2_MAX_PROMPT_BYTES).toBe(sharedPrompts.CLOUD_V2_MAX_PROMPT_BYTES);
  expect(controlPrompts.CLOUD_V2_PROMPT_PUSH_POLL_MS).toBe(60_000);
  expect(sharedPrompts.CLOUD_V2_PROMPT_PUSH_POLL_MS).toBe(60_000);
  for (const key of Object.keys(examples) as Array<keyof typeof examples>) {
    expect(controlPrompts[key].parse(examples[key])).toEqual(sharedPrompts[key].parse(examples[key]));
    for (const invalid of [null, {}, { ...examples[key], unknown: true }]) {
      expect(controlPrompts[key].safeParse(invalid).success).toBe(false);
      expect(sharedPrompts[key].safeParse(invalid).success).toBe(false);
    }
  }
  for (const schemas of [controlPrompts, sharedPrompts]) {
    expect(schemas.CloudV2PromptSchema.safeParse({ ...payload, chatId: "cloud:foreign" }).success).toBe(false);
    for (const waitMs of [0, 25_000, 25_001, 60_000])
      expect(schemas.CloudV2PromptPullSchema.safeParse({ waitMs }).success).toBe(true);
    for (const waitMs of [-1, 0.5, 60_001])
      expect(schemas.CloudV2PromptPullSchema.safeParse({ waitMs }).success).toBe(false);
    expect(schemas.CloudV2PromptOutcomeSchema.safeParse({ userMessageId: CLIENT_A, deliveryId: CLIENT_A, state: "accepted" }).success).toBe(false);
  }
});

it("keeps negotiated worker push frames strict and excludes caller-supplied authority", () => {
  const activity = { t: "activity", id: CLIENT_A, idle: true };
  const controls = [{ t: "push", prompts: true }, { t: "push", prompts: false },
    { t: "activity-reply", id: CLIENT_A, state: "running", loginRevision: "0", prompts: false }];
  for (const contract of [shared, control]) {
    expect(contract.CloudV2WorkerFrameSchema.parse(activity)).toEqual(activity);
    for (const frame of controls) expect(contract.CloudV2ControlFrameSchema.parse(frame)).toEqual(frame);
    for (const authority of [{ workspaceId: WORKSPACE_ID }, { bootId: CLIENT_A }, { accessEpoch: "0" }, { token: "synthetic" }])
      expect(contract.CloudV2WorkerFrameSchema.safeParse({ ...activity, ...authority }).success).toBe(false);
    expect(contract.CloudV2WorkerFrameSchema.safeParse({ ...activity, idle: "true" }).success).toBe(false);
    expect(contract.CloudV2ControlFrameSchema.safeParse({ ...controls[2], loginRevision: "-1" }).success).toBe(false);
  }
  expect(legacyWorkerFrame.safeParse(config).success).toBe(true);
  expect(legacyWorkerFrame.safeParse(controls[0]).success).toBe(false);
});

it("keeps targeted Stop separate from worker Stops and acknowledgements in both contracts", () => {
  const stop = { chatId: "chat", throughEpoch: "0" }, reply = { chatId: "chat", epoch: "1" };
  const target = { ...stop, expectedSequence: "9007199254740993" };
  for (const schemas of [sharedPrompts, controlPrompts]) {
    expect(schemas.CLOUD_PROMPT_STOP_TARGET_FEATURE).toBe("prompt-stop-target-v1");
    expect(schemas.CloudV2TargetedStopSchema.safeParse(target).success).toBe(false);
    expect(schemas.CloudV2TargetedStopSchema.safeParse({ ...stop, expectedUserMessageId: "message-1" }).success).toBe(false);
    const bound = { ...target, expectedUserMessageId: "message-1" };
    expect(schemas.CloudV2TargetedStopSchema.parse(bound)).toEqual(bound);
    expect(schemas.CloudV2TargetedStopSchema.safeParse({ ...target, expectedUserMessageId: "" }).success).toBe(false);
    expect(schemas.CloudV2PromptStopSchema.safeParse(bound).success).toBe(false);
    expect(schemas.CloudV2PromptStopSchema.safeParse(target).success).toBe(false);
    expect(schemas.CloudV2TargetedStopSchema.safeParse(stop).success).toBe(false);
    expect(schemas.CloudV2TargetedStopReplySchema.safeParse(reply).success).toBe(false);
    for (const result of ["stopped", "already_finished", "newer_turn"]) {
      expect(schemas.CloudV2TargetedStopReplySchema.parse({ ...reply, result })).toEqual({ ...reply, result });
      expect(schemas.CloudV2PromptStopReplySchema.safeParse({ ...reply, result }).success).toBe(false);
    }
  }
});

it("preserves optional attachment groups through both durable prompt contracts without weakening bounds", () => {
  const segment = { type: "attachment", name: "frame.jpg", mimeType: "image/jpeg", kind: "image",
    delivery: "reference", diskPath: ".context/local/attachments/att-1/frame.jpg", attachmentId: "att-1" };
  const payload = { chatId: "chat", userMessageId: CLIENT_A, agentId: "codex",
    prompt: [{ type: "text", text: "Review the frames" }], startedAt: 1 };
  for (const schemas of [sharedPrompts, controlPrompts]) {
    // Older clients still submit the same individual attachment segments.
    const legacy = { ...payload, bubble: { segments: [segment] } };
    expect(schemas.CloudV2PromptSchema.parse(legacy)).toEqual(legacy);
    for (const group of [{ id: "group-frames", name: "Video frames" }, { id: "g".repeat(160), name: "n".repeat(512) }]) {
      const grouped = { ...payload, bubble: { segments: [{ ...segment, group }] } };
      expect(schemas.CloudV2PromptSchema.safeParse(grouped).success).toBe(true);
      expect(schemas.CloudV2PromptSchema.parse(grouped)).toEqual(grouped);
    }
    for (const group of [null, {}, { id: "", name: "frames" }, { id: "g".repeat(161), name: "frames" },
      { id: "g", name: "" }, { id: "g", name: "n".repeat(513) }, { id: "g", name: "frames", unrelated: true }])
      expect(schemas.CloudV2PromptSchema.safeParse({ ...payload, bubble: { segments: [{ ...segment, group }] } }).success).toBe(false);
  }
});

it("keeps prompt speed optional and closed across worker and server", () => {
  const prompt = { chatId: "chat", userMessageId: "message", agentId: "codex", prompt: [{ type: "text", text: "Go" }], startedAt: 1 };
  for (const schemas of [sharedPrompts, controlPrompts]) {
    expect(schemas.CLOUD_PROMPT_SPEED_FEATURE).toBe("prompt-speed-v1");
    for (const speed of ["off", "fast"]) expect(schemas.CloudV2PromptSchema.parse({ ...prompt, speed })).toEqual({ ...prompt, speed });
    for (const speed of ["ultrafast", "other", true, null]) expect(schemas.CloudV2PromptSchema.safeParse({ ...prompt, speed }).success).toBe(false);
  }
});

it("keeps optional interaction negotiation and frozen prompt modes identical and closed", () => {
  for (const contract of [shared, control]) {
    for (const agentInteractions of [undefined, 1]) expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, agentInteractions }).success).toBe(true);
    for (const agentInteractions of [null, 0, 2, true, "1"]) expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, agentInteractions }).success).toBe(false);
  }
  const prompt = { chatId: "chat", userMessageId: "prompt", agentId: "codex", prompt: [{ type: "text", text: "Plan it" }], startedAt: 1 };
  for (const permissionMode of [undefined, "plan", "bypass"]) {
    const value = { ...prompt, permissionMode };
    expect(controlPrompts.CloudV2PromptSchema.parse(value)).toEqual(sharedPrompts.CloudV2PromptSchema.parse(value));
  }
  for (const permissionMode of [null, "auto", "read-only", 1]) {
    expect(controlPrompts.CloudV2PromptSchema.safeParse({ ...prompt, permissionMode }).success).toBe(false);
    expect(sharedPrompts.CloudV2PromptSchema.safeParse({ ...prompt, permissionMode }).success).toBe(false);
  }
  expect(legacyWorkerFrame.safeParse({ ...config, agentInteractions: 1 }).success).toBe(false);
});

it("keeps Bot bindings private to feature-aware workers and strict across peers", () => {
  const botParent = { chatId: CLIENT_A, fast: true };
  for (const contract of [shared, control]) {
    const frame = { ...config, botParent };
    expect(contract.CloudV2ControlFrameSchema.parse(frame)).toEqual(frame);
    expect(contract.CloudV2ControlFrameSchema.safeParse({ ...config, botParent: { ...botParent, token: "invalid" } }).success).toBe(false);
  }
});

it("preserves the projectless binding and empty repository list across both peers", () => {
  const botParent = { chatId: CLIENT_A, fast: false, projectless: true };
  const workspace = { ...config.workspace, repository: "bot", checkoutPath: "/home/user/bot", branch: "bot", baseBranch: "bot", repositories: [] };
  const frame = { ...config, agents: { cursor: { apiKey: "fixture" } }, promptOutbox: 1, agentInteractions: 1, botParent, workspace };
  for (const contract of [shared, control]) {
    expect(contract.CloudV2ControlFrameSchema.parse(frame)).toEqual(frame);
    for (const invalid of [{ ...frame, botParent: undefined }, { ...frame, botParent: { chatId: CLIENT_A, fast: false } },
      { ...frame, workspace: config.workspace }, { ...frame, workspace: { ...workspace, repositories: undefined } },
      ...[{ repository: "fixture/repo" }, { checkoutPath: "/other" }, { branch: "main" }, { baseBranch: "main" }, { setup: "unexpected" },
        { root: "/home/user" }, { baseCommit: "a".repeat(40) }, { github: { repositoryId: "1", repository: "fixture/repo", previousRepositories: [] } }]
        .map(extra => ({ ...frame, workspace: { ...workspace, ...extra } }))])
      expect(contract.CloudV2ControlFrameSchema.safeParse(invalid).success).toBe(false);
    for (const projectless of [false, 1, "true"])
      expect(contract.CloudV2ControlFrameSchema.safeParse({ ...frame, botParent: { ...botParent, projectless } }).success).toBe(false);
  }
  expect(legacyWorkerFrame.safeParse(frame).success).toBe(false);
});

it("takes the names of renamed repositories alike on both peers, by number and well formed only", () => {
  const frame = (repositoryNames: unknown) => ({ ...config, workspace: { ...config.workspace, repositoryNames } });
  for (const contract of [shared, control]) {
    const names = frame([{ repositoryId: "43", names: ["withso/site", "withso/web"] }]);
    expect(contract.CloudV2ControlFrameSchema.parse(names)).toEqual(names);
    for (const invalid of [[], [{ repositoryId: "43", names: [] }], [{ repositoryId: "0", names: ["withso/web"] }], [{ repositoryId: "43", names: ["../web/x"] }],
      [{ names: ["withso/web"] }], [{ repositoryId: "43", names: ["withso/web"], folder: "web" }]])
      expect(contract.CloudV2ControlFrameSchema.safeParse(frame(invalid)).success, JSON.stringify(invalid)).toBe(false);
  }
});
