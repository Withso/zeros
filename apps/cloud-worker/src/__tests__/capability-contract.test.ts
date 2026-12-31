import { afterEach, expect, it } from "vitest";
import { CLOUD_ANSWER_RECEIPTS_FEATURE } from "@zeros/protocol/cloud-v2-prompts";
import { MCP_SERVER_OUTPUT_CAPABILITY, MCP_SERVER_OUTPUT_OP } from "@zeros/protocol/agent-extensions";
import { TERMINAL_COMMANDS_CAPABILITY } from "@zeros/protocol/terminal-command";
import { CloudWorker } from "../worker";
import { CLIENT_A, FakeRelay, browserFrame, config } from "./worker-fixtures";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** One callable request per capability the worker may announce. A new capability must add its probe here. */
const workspaceProbe = (op: string, params: Record<string, unknown> = {}) =>
  () => browserFrame("WORKSPACE_REQUEST", { op, params });
const PROBES: Record<string, () => ReturnType<typeof browserFrame>> = {
  "workspace-resources-v1": workspaceProbe("workspace.resources"),
  "workspace-resources-watch-v1": workspaceProbe("workspace.resources", { watch: false }),
  "workspace-sync-v1": workspaceProbe("sync.snapshot"),
  "sync-batch-v1": workspaceProbe("sync.readBatch", { paths: [] }),
  "sync-have-v2": workspaceProbe("sync.bootstrap", { have: [] }),
  "code-review-v1": workspaceProbe("codeReview.list"),
  [MCP_SERVER_OUTPUT_CAPABILITY]: workspaceProbe(MCP_SERVER_OUTPUT_OP, { serverId: "33333333-3333-4333-8333-333333333333" }),
  [TERMINAL_COMMANDS_CAPABILITY]: () => browserFrame("PTY_CREATE", { sessionId: "no-such-terminal", command: { attach: true } }),
  [CLOUD_ANSWER_RECEIPTS_FEATURE]: () => browserFrame("AGENT_PERMISSION_RESPONSE", {
    chatId: "ended-chat", executionId: "expired-execution", permissionId: "expired-permission",
    response: { outcome: { outcome: "selected", optionId: "allow" } },
  }),
};

// G's dev-VM run found setup-events-v1 announced while workspace.setupInfo answered CLOUD_V2_UNSUPPORTED:
// a capability is announced only when its request path answers.
it("every capability on ENGINE_READY has a request path the worker answers", async () => {
  const f = await repositoryFixture();
  const relay = new FakeRelay();
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => {}, drivers: {}, workspaceServices: { watch: false } });
  cleanups.push(() => worker.dispose());
  worker.start();
  await relay.receive({ ...config, agents: {}, workspace: f.scope.workspace });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const ready = relay.bridge("ENGINE_READY").find(entry => entry.clientId === CLIENT_A)!.frame as { capabilities?: string[] };
  const advertised = ready.capabilities ?? [];
  expect(advertised.length).toBeGreaterThan(0);
  for (const capability of advertised) {
    const probe = PROBES[capability];
    expect(probe, `add a probe for ${capability}`).toBeDefined();
    const frame = probe!();
    await relay.request(CLIENT_A, frame);
    const reply = relay.response(frame.id);
    expect(reply, `${capability}: ${frame.type} got no reply`).toBeDefined();
    expect(reply, capability).not.toMatchObject({ code: "CLOUD_V2_UNSUPPORTED" });
    if (capability === CLOUD_ANSWER_RECEIPTS_FEATURE) {
      expect(reply).toMatchObject({ type: "AGENT_ERROR", code: "session-expired" });
    }
  }
});

it("answers the Setup tab's setup output request instead of refusing it", async () => {
  const f = await repositoryFixture();
  const relay = new FakeRelay();
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => {}, drivers: {}, workspaceServices: { watch: false } });
  cleanups.push(() => worker.dispose());
  worker.start();
  await relay.receive({ ...config, agents: {}, workspace: f.scope.workspace });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const frame = browserFrame("WORKSPACE_REQUEST", { op: "workspace.setupInfo", params: { workspaceId: f.scope.workspace.id } });
  await relay.request(CLIENT_A, frame);
  expect(relay.response(frame.id)).toMatchObject({ type: "WORKSPACE_RESPONSE",
    result: { hasCommand: expect.any(Boolean), state: null, log: "", truncated: false } });
});
