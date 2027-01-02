import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { bareInlineSlashCommand, composerCommandsFor, slashCommandKind, zerosRunsCommand, type AvailableCommand } from "@zeros/protocol/agent-events";
import type { AgentRestartResult } from "../sessions-context";
import { sendPastPermission } from "../session-reload-lifecycle";
import { CHAT_NOTES } from "./helpers/chat-notes";

// The chat's real send, command and restart callbacks, up to where a message would be sent.
const ast = ts.createSourceFile("agent-chat.tsx", readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const pieces: string[] = [];
(function collect(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer) {
    const name = node.name.getText(ast), value = node.initializer;
    if (["runInlineSlashCommand", "restartClaude"].includes(name) && ts.isCallExpression(value)) pieces.push(`globalThis.${name} = ${value.arguments[0]!.getText(ast)};`);
    if (name === "runSend") pieces.push(`globalThis.runSend = ${value.getText(ast)};`);
  }
  ts.forEachChild(node, collect);
})(ast);
expect(pieces).toHaveLength(3);
const code = ts.transpileModule(pieces.join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function harness({ agentId = "claude", commands = [], result = "restarted", attachments = [] as object[], planReview = false, provisioning = false }: {
  agentId?: string; commands?: AvailableCommand[]; result?: AgentRestartResult; attachments?: object[]; planReview?: boolean; provisioning?: boolean;
} = {}) {
  let text = "/restart";
  const reached = new Error("sent as a message");
  const restartAgent = vi.fn(async () => result);
  const toast = { success: vi.fn(), info: vi.fn(), error: vi.fn() };
  const clearComposer = vi.fn(), setConfirmRestart = vi.fn(), denyPlanReview = vi.fn();
  const prepareSessionCommands = vi.fn(() => new Promise<never>(() => {}));
  const context: Record<string, unknown> = {
    bareInlineSlashCommand, slashCommandKind, zerosRunsCommand, sendPastPermission, toast, ...CHAT_NOTES, clearComposer, setConfirmRestart, denyPlanReview,
    sentSlashCommands: composerCommandsFor(agentId, commands), chatId: "chat", chatThread: { id: "chat", agentId, folder: "/repo" },
    session: { agentId, status: planReview ? "streaming" : "ready", transcriptState: "resident", pendingPermission: planReview ? {} : null },
    planReview: planReview ? {} : null, workspaceProvisioning: provisioning, agentSessions: { restartAgent, getSendGeneration: () => 0 },
    prepareSessionCommands, backgroundChatToast: (_chat: string, options: object) => options,
    cloudComputerV2: false, isCloudWorkspace: () => false, hasPendingTextAttachmentDelivery: () => false, composerAttachmentsReading: () => false,
    transcriptAttachesRef: { current: new Set() }, transcriptParkedChatRef: { current: null }, dispatch: vi.fn(),
    useSessionsStore: { getState: () => ({ sessions: { chat: { transcriptState: "resident" } } }) },
    serializeComposerState: () => ({ displayText: text, attachments, segments: [] }), followSent: vi.fn(),
    // The first thing past the commands: whatever gets here goes to the agent as text.
    useWorkspaceStore: { getState: () => { throw reached; } },
  };
  vm.runInNewContext(code, context);
  return {
    restartAgent, toast, clearComposer, setConfirmRestart, denyPlanReview, prepareSessionCommands,
    pick: (name: string) => (context.runInlineSlashCommand as (name: string) => boolean)(name),
    restart: (stop: boolean) => (context.restartClaude as (stop: boolean) => Promise<void>)(stop),
    /** "command" when it ran, "message" when it goes to the agent. */
    send: async (value = "/restart") => {
      text = value;
      try { await (context.runSend as () => Promise<void>)(); return "command"; } catch (error) { if (error === reached) return "message"; throw error; }
    },
  };
}

describe("/restart in the composer", () => {
  it("restarts Claude and clears what was typed", async () => {
    const h = harness();
    await expect(h.send(" /restart ")).resolves.toBe("command");
    expect(h.restartAgent).toHaveBeenCalledExactlyOnceWith("chat", { stop: false });
    expect(h.clearComposer).toHaveBeenCalledOnce();
    // Reading the new process's commands can take longer than its restart, or give up.
    await vi.waitFor(() => expect(h.toast.success).toHaveBeenCalledExactlyOnceWith("Claude restarted", { id: "agent-restart-chat" }));
    expect(h.prepareSessionCommands).toHaveBeenCalledOnce();
    expect(h.setConfirmRestart).not.toHaveBeenCalled();
  });

  it.each([
    ["words after it", { text: "/restart now please" }],
    ["an attachment", { attachments: [{ id: "file" }] }],
    ["another agent", { agentId: "codex" }],
    ["another agent", { agentId: "cursor" }],
    ["the person's own command", { commands: [{ name: "restart", description: "Restart the dev server", kind: "command" as const }] }],
    ["the person's own skill", { commands: [{ name: "restart", description: "Restart the dev server", kind: "skill" as const }] }],
  ])("sends it as a message with %s", async (_label, { text, ...options }: { text?: string } & Parameters<typeof harness>[0]) => {
    const h = harness(options);
    await expect(h.send(text)).resolves.toBe("message");
    if (!text && !options?.attachments) expect(h.pick("restart")).toBe(false);
    expect(h.restartAgent).not.toHaveBeenCalled();
    expect(h.clearComposer).not.toHaveBeenCalled();
  });

  it("leaves a plan waiting for review alone until the person agrees to stop", async () => {
    const h = harness({ planReview: true, result: "busy" });
    await expect(h.send()).resolves.toBe("command");
    expect(h.denyPlanReview).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(h.setConfirmRestart).toHaveBeenCalledExactlyOnceWith(true));
    expect(h.toast.success).not.toHaveBeenCalled();
    // Another command still answers the review first, as before.
    await expect(h.send("/compact")).resolves.toBe("command");
    expect(h.denyPlanReview).toHaveBeenCalledOnce();
  });

  it.each(["failed", "cancelled"] as const)("claims nothing when the restart is %s", async result => {
    const h = harness({ result });
    await h.restart(false);
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.prepareSessionCommands).not.toHaveBeenCalled();
    expect(h.setConfirmRestart).not.toHaveBeenCalled();
  });

  it("says so, without an error, while the workspace is being created", async () => {
    const h = harness({ provisioning: true });
    await expect(h.send()).resolves.toBe("command");
    expect(h.restartAgent).not.toHaveBeenCalled();
    expect(h.toast.info).toHaveBeenCalledOnce();
    expect(h.toast.error).not.toHaveBeenCalled();
  });
});
