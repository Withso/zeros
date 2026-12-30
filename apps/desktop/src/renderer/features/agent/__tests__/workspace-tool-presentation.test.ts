import type { WorkspaceOperation } from "@zeros/protocol/workspace-tools";
import { foldMcpServerCalls } from "../renderers/mcp-server-calls";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AgentMessage, AgentToolMessage } from "../use-agent-session";
import { metaForEvent } from "../renderers/event-meta";
import { EventRowRenderer } from "../renderers/event-row-renderer";
import { TurnEventList } from "../turn-event-list";
import { toolPresentationReady } from "../renderers/tool-readiness";
import { workspaceToolMeta } from "../renderers/workspace-tool-presentation";
import { summaryIcons } from "../renderers/tool-summary";
import { Laptop, Plug, Terminal } from "lucide-react";
import { acceptLocalCommandApprovalsForTests, acceptLocalCommandsElsewhereForTests, resetLocalCommandApprovalsForTests, type LocalCommandApprovalView } from "../../../platform/local-commands";
import { cloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import { TooltipProvider } from "../../../shared/ui/primitives";

const catalogStatus = vi.hoisted(() => new Map<string, string>());
vi.mock("../../../state/cloud-workspace-catalog", async original => ({ ...await original<object>(),
  cloudWorkspaceDocumentById: (id: string) => catalogStatus.has(id) ? { id, status: catalogStatus.get(id) } : undefined }));

const args = { command: "xcrun simctl list devices | grep Booted", description: "List booted simulators", mac: "Studio" };
const tool = (rawInput: unknown, title: string, status: AgentToolMessage["status"] = "completed", text?: string, toolKind = "mcp") =>
  ({ kind: "tool", id: "t", toolCallId: "t", nativeToolCallId: "t", title, toolKind, status, rawInput, createdAt: 1, updatedAt: 2,
    content: text ? [{ type: "content", content: { type: "text", text } }] : [] }) as unknown as AgentToolMessage;
const shapes: Array<[string, unknown, string]> = [
  ["codex", { server: "zeros_workspace", tool: "RunLocalCommand", arguments: args }, "zeros_workspace:RunLocalCommand"],
  ["claude", args, "mcp__zeros_workspace__RunLocalCommand"],
  ["cursor", { providerIdentifier: "zeros_workspace", toolName: "RunLocalCommand", args }, "MCP RunLocalCommand"],
];
const row = (message: AgentToolMessage) => renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(EventRowRenderer as never, { message, ctx: { editBaselines: new Map() } }) }));
/** A running turn as the chat draws it: its current call is on the line at its end. */
const runningLine = (events: AgentMessage[], chatId: string) => words(renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(TurnEventList, {
  events, isActive: true, isStreaming: true, showActivity: true, ctx: { isStreaming: true, activeTurnStartedAt: 1, editBaselines: new Map(), pendingPermission: null,
    pendingQuestionToolCallIds: new Set(), subagentChildren: new Map(), chatId } as never }) })));
const words = (html: string) => html.replace(/<[^>]+>/g, "\n").split("\n").map(part => part.trim()).filter(Boolean);

describe("workspace operations in the transcript", () => {
  const call = (operation: string, input = {}, status: AgentToolMessage["status"] = "completed", text?: string) =>
    tool({ server: "zeros_workspace", tool: "CallWorkspaceTool", arguments: { operation, input } }, "zeros_workspace:CallWorkspaceTool", status, text);

  const steps: Record<WorkspaceOperation, [string, string]> = {
    "repository.list": ["Repos listed", "Listing repos"],
    "model.list": ["Models listed", "Listing models"],
    "workspace.list": ["Workspaces listed", "Listing workspaces"],
    "workspace.get": ["Workspace status", "Checking workspace"],
    "workspace.create": ["Workspace created", "Creating workspace"],
    "workspace.rename": ["Workspace renamed", "Renaming workspace"],
    "workspace.archive": ["Workspace archived", "Archiving workspace"],
    "workspace.unarchive": ["Workspace unarchived", "Unarchiving workspace"],
    "workspace.wake": ["Workspace started", "Starting workspace"],
    "workspace.sleep": ["Workspace stopped", "Stopping workspace"],
    "session.list": ["Chats listed", "Listing chats"],
    "session.create": ["Chat created", "Creating chat"],
    "session.status": ["Chat status", "Checking chat"],
    "session.cancel": ["Chat stopped", "Stopping chat"],
    "session.wait": ["Waited for chat", "Waiting for chat"],
    "permission.check": ["Access checked", "Checking access"],
    "message.list": ["Chat read", "Reading chat"],
    "message.get": ["Message read", "Reading message"],
    "message.send": ["Message sent", "Sending message"],
    "message.forward": ["Message forwarded", "Forwarding message"],
    "events.subscribe": ["Following chat", "Following chat"],
    "events.next": ["Updates checked", "Checking updates"],
    "artifact.share": ["File shared", "Sharing file"],
    "artifact.get": ["File read", "Reading file"],
    "artifact.list": ["Files listed", "Listing files"],
    "decision.create": ["Question asked", "Asking question"],
    "decision.list": ["Questions listed", "Listing questions"],
    "decision.resolve": ["Question answered", "Answering question"],
  };
  it.each(Object.entries(steps))("names %s when running and done", (operation, [done, running]) => {
    expect(words(row(call(operation, {}, "in_progress")))).toEqual([running]);
    expect(words(row(call(operation)))).toEqual([done]);
  });

  it("shows the requested name on the live line and the saved row, ahead of a returned name", () => {
    const input = { name: " Fix Safari sign-in ", workspaceId: "w-1" };
    const running = call("session.create", input, "in_progress");
    expect(runningLine([running], "chat-1")).toEqual(["Creating chat", "Fix Safari sign-in"]);
    expect(words(row(call("session.create", input, "completed", '{"ok":true,"data":{"name":"other"}}'))))
      .toEqual(["Chat created", "Fix Safari sign-in"]);
  });

  it("uses a returned name from text or structured content, never an ID or a link", () => {
    const data = { name: "atlanta", workspaceId: "w-1", link: "https://example.test" };
    expect(words(row(call("workspace.create", {}, "completed", JSON.stringify({ ok: true, data })))))
      .toEqual(["Workspace created", "atlanta"]);
    const chat = call("session.create");
    chat.rawOutput = { structuredContent: { ok: true, data: { name: "Check Firefox sign-in", sessionId: "c-1" } } };
    expect(words(row(chat))).toEqual(["Chat created", "Check Firefox sign-in"]);
    expect(words(row(call("session.create", {}, "completed", '{"ok":true,"data":{"sessionId":"c-1"}}')))).toEqual(["Chat created"]);
  });

  it("keeps Local calls separate and leaves a foreign server alone", () => {
    const list = tool({}, "mcp__zeros_local__ListWorkspaceTools");
    const send = tool({ providerIdentifier: "zeros_local", toolName: "CallWorkspaceTool", args: { operation: "message.send" } }, "MCP CallWorkspaceTool");
    const items = [list, send].map((event, i) => ({ kind: "event", id: String(i), event }));
    expect(foldMcpServerCalls(items, new Set())).toEqual(items);
    expect(words(row(list))).toEqual(["Zeros tools listed"]);
    expect(words(row(send))).toEqual(["Message sent"]);
    expect(workspaceToolMeta(tool({ server: "foreign", tool: "CallWorkspaceTool", arguments: { operation: "message.send" } }, send.title))).toBeNull();
  });

  it("keeps the step beside Error and names future operations", () => {
    const failed = row(call("session.create", { name: "Retry" }, "failed"));
    expect(words(failed)).toEqual(["Error", "Chat created"]);
    expect(failed.match(/<span data-tool-preview=""[^>]*>/)?.[0]).toContain("bg-bg2 text-fg2");
    expect(words(row(call("session.future")))).toEqual(["Zeros tool", "session.future"]);
    expect(words(row(tool({}, "mcp__zeros_workspace__ListWorkspaceTools", "pending")))).toEqual(["Listing Zeros tools"]);
  });
});

describe("zeros_workspace tools in the transcript", () => {
  it.each(shapes)("names RunLocalCommand by its description, with the command, for %s", (_provider, rawInput, title) => {
    // Running with its arguments known: the description and the command, and no approval claim.
    const running = metaForEvent(tool(rawInput, title, "in_progress") as unknown as AgentMessage);
    expect(running).toMatchObject({ label: "List booted simulators", target: "xcrun simctl list devices | grep Booted" });
    expect(running.trailing).toBeUndefined();
    // Waiting only when main really holds this chat's approval.
    expect(workspaceToolMeta(tool(rawInput, title, "in_progress"), { waitingOn: "Studio" })?.trailing).toBe("Waiting for approval on Studio");
    // A successful ending adds no words: reason, icons, title and command.
    expect(metaForEvent(tool(rawInput, title, "completed", "outcome: completed\nmac: Studio\nexit code: 0\n") as unknown as AgentMessage).trailing).toBeUndefined();
  });

  it("tells each ending in plain words on a neutral row, never a red Error or the raw tool name", () => {
    const ending = (status: AgentToolMessage["status"], text: string) => metaForEvent(tool(args, "mcp__zeros_workspace__RunLocalCommand", status, text) as unknown as AgentMessage);
    expect(ending("completed", "outcome: completed\nmac: Studio\nexit code: 3\n").trailing).toBe("Failed with exit code 3");
    for (const [outcome, said] of [["denied", "Denied"], ["mac_not_connected", "Mac not connected"], ["command_timed_out", "Timed out"], ["approval_timed_out", "Approval timed out"],
      ["cancelled", "Stopped"], ["interrupted", "Interrupted"], ["no_target", "No Mac to run on"], ["disabled", "Local commands are off"]] as const)
      expect(ending("failed", `outcome: ${outcome}\nmac: Studio\n`)).toMatchObject({ trailing: said, tone: "ok" });
    expect(ending("failed", "outcome: failed\nmac: Studio\nerror: cwd_not_found\n").trailing).toBe("Folder not found");
    expect(ending("failed", '{"code":"LOCAL_COMMAND_UNKNOWN","message":"x"}').trailing).toBe("Outcome unknown");
    const html = row(tool(args, "mcp__zeros_workspace__RunLocalCommand", "failed", "outcome: denied\nmac: Studio\n"));
    expect(words(html)).toEqual(expect.arrayContaining(["List booted simulators", "Denied"]));
    expect(html).not.toMatch(/>Error<|mcp__/);
  });

  it("gives NotifyUser, GetTerminalOutput and GetWorkspaceDiff human titles, never mcp__ text, and leaves foreign servers alone", () => {
    const meta = (name: string, input: Record<string, unknown>) => metaForEvent(tool(input, `mcp__zeros_workspace__${name}`) as unknown as AgentMessage);
    expect(meta("NotifyUser", { title: "Ready for review", message: "m", kind: "review" }).label).toBe("Notified you: Ready for review");
    expect(meta("GetTerminalOutput", { source: "run_script" })).toMatchObject({ label: "Read terminal output", target: "run script" });
    expect(meta("GetWorkspaceDiff", { stat: true }).label).toBe("Read changed files");
    expect(meta("GetWorkspaceDiff", { file: "src/a.ts" })).toMatchObject({ label: "Read workspace diff", target: "src/a.ts" });
    expect(meta("CreateReviewComment", {}).label).toBe("Create Review Comment");
    for (const name of ["NotifyUser", "GetTerminalOutput", "GetWorkspaceDiff"]) expect(row(tool({}, `mcp__zeros_workspace__${name}`))).not.toContain("mcp__");
    expect(metaForEvent(tool({ server: "foreign", tool: "RunLocalCommand", arguments: args }, "mcp__zeros_workspace__RunLocalCommand") as unknown as AgentMessage).label).not.toBe("List booted simulators");
  });

  it("hides Claude's ToolSearch row that only loads zeros_workspace tools, and keeps any other", () => {
    const search = (query: string) => tool({ query }, "ToolSearch", "completed", undefined, "tool_search");
    expect(toolPresentationReady(search("select:mcp__zeros_workspace__RunLocalCommand"))).toBe(false);
    expect(toolPresentationReady(search("select:mcp__zeros_workspace__RunLocalCommand,mcp__zeros_workspace__NotifyUser"))).toBe(false);
    expect(toolPresentationReady(search("select:zeros_workspace:GetWorkspaceDiff"))).toBe(false);
    expect(toolPresentationReady(search("select:ExitPlanMode"))).toBe(true);
    expect(toolPresentationReady(search("select:mcp__zeros_workspace__RunLocalCommand,ExitPlanMode"))).toBe(true);
    expect(toolPresentationReady(search("local command"))).toBe(true);
  });

  it("shows RunLocalCommand's reason as a muted line above the row (wire v1.3), and nothing without one", () => {
    const withReason = row(tool({ ...args, reason: "The simulator only runs on the Mac." }, "mcp__zeros_workspace__RunLocalCommand", "in_progress"));
    expect(words(withReason)[0]).toBe("The simulator only runs on the Mac.");
    expect(withReason).toMatch(/<p[^>]*class="text-fg3[^"]*"[^>]*data-local-command-reason=""/);
    expect(row(tool(args, "mcp__zeros_workspace__RunLocalCommand", "in_progress"))).not.toContain("data-local-command-reason");
    // Codex and Cursor carry it in their argument envelopes.
    expect(words(row(tool({ server: "zeros_workspace", tool: "RunLocalCommand", arguments: { ...args, reason: "Needs Xcode." } }, "zeros_workspace:RunLocalCommand")))[0]).toBe("Needs Xcode.");
  });

  it("shows a laptop and then a terminal prompt as two glyphs, on the row and in a group's summary, never the MCP plug", () => {
    for (const [, rawInput, title] of shapes) {
      const meta = metaForEvent(tool(rawInput, title, "completed", "outcome: completed\nmac: Studio\nexit code: 0\n") as unknown as AgentMessage);
      expect([meta.Icon, meta.SecondIcon]).toEqual([Laptop, Terminal]);
      const html = row(tool(rawInput, title, "completed", "outcome: completed\nmac: Studio\nexit code: 0\n"));
      expect(html.indexOf("lucide-laptop")).toBeGreaterThan(-1);
      expect(html.indexOf("lucide-laptop")).toBeLessThan(html.indexOf("lucide-terminal"));
      expect(summaryIcons([tool(rawInput, title) as unknown as AgentMessage])).toEqual([Laptop, Terminal]);
    }
    // A group of only zeros_workspace tools never shows the plug.
    const group = ["NotifyUser", "GetTerminalOutput", "GetWorkspaceDiff", "CreateReviewComment"].map(name => tool({ title: "t" }, `mcp__zeros_workspace__${name}`) as unknown as AgentMessage);
    expect(summaryIcons(group)).not.toContain(Plug);
    // A foreign MCP tool keeps it.
    expect(summaryIcons([tool({ server: "github", tool: "x", arguments: {} }, "github:x") as unknown as AgentMessage])).toContain(Plug);
  });

  it("removes Ran on <Mac> from a successful row and keeps plain words for every other ending", () => {
    const done = words(row(tool(args, "mcp__zeros_workspace__RunLocalCommand", "completed", "outcome: completed\nmac: Studio\nexit code: 0\n")));
    expect(done).toContain("List booted simulators");
    expect(done.join(" ")).not.toMatch(/Ran on/);
  });

  it("never shows a tool search while it is pending, for any query, and shows a finished one only when it loaded other tools", () => {
    const search = (rawInput: unknown, status: AgentToolMessage["status"], output?: unknown) =>
      ({ ...tool(rawInput, "ToolSearch", status, undefined, "tool_search"), ...(output ? { rawOutput: output } : {}) }) as AgentToolMessage;
    for (const status of ["pending", "in_progress"] as const)
      for (const input of [{}, { query: "" }, { query: "local command" }, { query: "select:ExitPlanMode" }])
        expect(toolPresentationReady(search(input, status))).toBe(false);
    expect(toolPresentationReady(search({ query: "select:ExitPlanMode" }, "completed"))).toBe(true);
    expect(toolPresentationReady(search({ query: "local command" }, "completed",
      [{ type: "tool_reference", tool_name: "mcp__zeros_workspace__RunLocalCommand" }]))).toBe(false);
    expect(toolPresentationReady(search({ query: "plan" }, "completed", [{ type: "tool_reference", tool_name: "ExitPlanMode" }]))).toBe(true);
  });

  it("says it waits for approval only while main holds this chat's approval for this command; otherwise a pending call is the running row", () => {
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
    const chatId = cloudScopedId(target, "chat-1");
    const rowIn = (message: AgentToolMessage, chat: string | null) => renderToStaticMarkup(createElement(TooltipProvider, {
      children: createElement(EventRowRenderer as never, { message, ctx: { isStreaming: true, editBaselines: new Map(), chatId: chat } }) }));
    const approval = { requestId: "r", workspaceId: target.workspaceId, workspaceName: "w-1", workspaceTitle: null, chatId: "chat-1", chatTitle: "Chat",
      macName: "Studio", command: args.command, timeoutMs: 60_000, approvalDeadline: "2026-11-11T10:00:00Z" } as LocalCommandApprovalView;
    const running = tool(args, "mcp__zeros_workspace__RunLocalCommand", "in_progress");
    try {
      acceptLocalCommandApprovalsForTests([]);   // Always allow: nothing waits
      expect(words(rowIn(running, chatId))).toEqual(["List booted simulators", "xcrun simctl list devices | grep Booted"]);
      acceptLocalCommandApprovalsForTests([approval]);
      expect(words(rowIn(running, chatId))).toContain("Waiting for approval on Studio");
      // Another chat's approval, or another command's, is not this row's.
      expect(rowIn(running, cloudScopedId(target, "chat-2"))).not.toContain("Waiting for approval");
      acceptLocalCommandApprovalsForTests([{ ...approval, command: "ls" }]);
      expect(rowIn(running, chatId)).not.toContain("Waiting for approval");
      // Arguments not known yet: the generic title, without any approval claim.
      acceptLocalCommandApprovalsForTests([]);
      expect(words(rowIn(tool({}, "mcp__zeros_workspace__RunLocalCommand", "pending"), chatId))).toEqual(["Run a command on your Mac"]);
    } finally { acceptLocalCommandApprovalsForTests([]); }
  });

  it.each(shapes)("says on the running line what the turn's command waits for, alone and under a collapsed group, for %s", (_provider, rawInput, title) => {
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
    const approval = { requestId: "r", workspaceId: target.workspaceId, workspaceName: "w-1", workspaceTitle: null, chatId: "chat-1", chatTitle: "Chat",
      macName: "Studio", command: args.command, timeoutMs: 60_000, approvalDeadline: "2026-11-11T10:00:00Z" } as LocalCommandApprovalView;
    const call = tool(rawInput, title, "in_progress");
    const earlier = { ...tool({ command: "ls" }, "ls", "completed", undefined, "execute"), id: "earlier", toolCallId: "earlier" };
    const live = (events: AgentMessage[], chat = "chat-1") => runningLine(events, cloudScopedId(target, chat));
    try {
      for (const events of [[call], [earlier, call]]) {
        acceptLocalCommandApprovalsForTests([approval]);
        expect(live(events).slice(-3)).toEqual([args.description, args.command, "Waiting for approval on Studio"]);
        expect(live(events, "chat-2")).not.toContain("Waiting for approval on Studio");
        acceptLocalCommandApprovalsForTests([]);
        expect(live(events).slice(-2)).toEqual([args.description, args.command]);
      }
    } finally { resetLocalCommandApprovalsForTests(); }
  });

  it("says that a call ended with its stopped turn, never that something is still coming, until its own ending arrives", () => {
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" }, chatId = cloudScopedId(target, "chat-1");
    const id = "33333333-3333-4333-8333-333333333333", input = { command: "make", workspace: "Fix export" };
    const running = tool(input, "mcp__zeros_workspace__RunLocalCommand", "in_progress");
    const inTurn = (message: AgentToolMessage, isStreaming: boolean, more: object = {}) => words(renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(TurnEventList, {
      events: [message], isActive: true, isStreaming, showActivity: true, ctx: { isStreaming, activeTurnStartedAt: 1, editBaselines: new Map(), pendingPermission: null,
        pendingQuestionToolCallIds: new Set(), subagentChildren: new Map(), chatId, ...more } as never }) })));
    try {
      catalogStatus.set(id, "waking");
      acceptLocalCommandApprovalsForTests([{ requestId: "r", workspaceId: target.workspaceId, workspaceName: "w-1", workspaceTitle: null, chatId: "chat-1", chatTitle: "Chat", macName: "w-9",
        target: { id, title: "Fix export", asleep: true }, command: "make", timeoutMs: 60_000, approvalDeadline: "2026-11-11T10:00:00Z" } as LocalCommandApprovalView]);
      acceptLocalCommandApprovalsForTests([]);
      expect(inTurn(running, true)).toEqual(["Run a command in Fix export", "make", "Waking w-9"]);
      expect(inTurn(running, false)).toEqual(["Run a command in Fix export", "make", "Stopped"]);
      expect(inTurn(tool(args, "mcp__zeros_workspace__RunLocalCommand", "in_progress"), false).at(-1)).toBe("Stopped");
      // Its own ending says more.
      expect(inTurn(tool(input, "mcp__zeros_workspace__RunLocalCommand", "failed", "outcome: failed\nworkspace: w-9\nerror: workspace_not_started\n"), false).at(-1)).toBe("Couldn’t wake w-9");
      // Saved rows shown before the chat is read again don't know whether their turn still runs.
      expect(inTurn(tool(args, "mcp__zeros_workspace__RunLocalCommand", "in_progress"), false, { transcriptReadOnly: true }).at(-1)).toBe(args.command);
    } finally { resetLocalCommandApprovalsForTests(); catalogStatus.clear(); }
  });

  it("names another workspace, waits for the answer, then wakes it only once the question was answered and it still sleeps", () => {
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
    const id = "33333333-3333-4333-8333-333333333333", input = { command: "make", workspace: "Fix export" };
    const asRow = (message: AgentToolMessage, chat = "chat-1") => renderToStaticMarkup(createElement(TooltipProvider, {
      children: createElement(EventRowRenderer as never, { message, ctx: { isStreaming: true, editBaselines: new Map(), chatId: cloudScopedId(target, chat) } }) }));
    const running = tool(input, "mcp__zeros_workspace__RunLocalCommand", "in_progress");
    const question = { requestId: "r", workspaceId: target.workspaceId, workspaceName: "w-1", workspaceTitle: null, chatId: "chat-1", chatTitle: "Chat", macName: "w-9",
      target: { id, title: "Fix export", asleep: true }, command: "make", timeoutMs: 60_000, approvalDeadline: "2026-11-11T10:00:00Z" } as LocalCommandApprovalView;
    const catalog = (status: string) => { catalogStatus.set(id, status); };
    try {
      catalog("stopped");
      expect(words(asRow(running))).toEqual(["Run a command in Fix export", "make"]);
      acceptLocalCommandApprovalsForTests([question]);
      expect(words(asRow(running))).toEqual(["Run a command in Fix export", "make", "Waiting for approval"]);
      expect(runningLine([running], cloudScopedId(target, "chat-1"))).toEqual(words(asRow(running)));
      expect(asRow(running)).toContain("lucide-cloud");
      acceptLocalCommandApprovalsForTests([]);
      for (const status of ["stopped", "stopping", "waking", "setting_up"]) { catalog(status); expect(words(asRow(running))).toEqual(["Run a command in Fix export", "make", "Waking w-9"]); expect(runningLine([running], cloudScopedId(target, "chat-1"))).toEqual(words(asRow(running))); }
      expect(asRow(running, "chat-2")).not.toContain("Waking");
      expect(asRow(tool({ ...input, command: "ls" }, "mcp__zeros_workspace__RunLocalCommand", "in_progress"))).not.toContain("Waking");
      for (const status of ["ready", "busy"]) { catalog(status); expect(words(asRow(running))).toEqual(["Run a command in Fix export", "make"]); }
      const ended = (text: string) => words(asRow(tool(input, "mcp__zeros_workspace__RunLocalCommand", "failed", text))).at(-1);
      expect(ended("outcome: failed\nworkspace: w-9\nw-9 couldn’t be started. The command was not run.\nerror: workspace_not_started\n")).toBe("Couldn’t wake w-9");
      expect(ended("outcome: failed\nerror: workspace_not_found\n")).toBe("Could not start");
      expect(ended("outcome: failed\nworkspace: w-9\nerror: cwd_not_found\n")).toBe("Folder not found");
      expect(ended("outcome: denied\nworkspace: w-9\n")).toBe("Denied");
    } finally { resetLocalCommandApprovalsForTests(); catalogStatus.clear(); }
  });

  it("says where a command waits that another app answers, for its chat and its computer, without showing it", () => {
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
    const rowIn = (input: object, chat = "chat-1", status: AgentToolMessage["status"] = "in_progress") => renderToStaticMarkup(createElement(TooltipProvider, {
      children: createElement(EventRowRenderer as never, { message: tool(input, "mcp__zeros_workspace__RunLocalCommand", status), ctx: { isStreaming: true, editBaselines: new Map(), chatId: cloudScopedId(target, chat) } }) }));
    try {
      acceptLocalCommandsElsewhereForTests([{ requestId: "r", workspaceId: target.workspaceId, chatId: "chat-1", macName: "build-box" }]);
      expect(words(rowIn({ command: "make", device: "build-box" }))).toEqual(["Run a command on build-box", "make", "Waiting for approval on build-box"]);
      expect(runningLine([tool({ command: "make", device: "build-box" }, "mcp__zeros_workspace__RunLocalCommand", "in_progress")], cloudScopedId(target, "chat-1")).at(-1)).toBe("Waiting for approval on build-box");
      for (const other of [rowIn({ command: "make", device: "other-box" }), rowIn({ command: "make" }), rowIn({ command: "make", device: "build-box" }, "chat-2")])
        expect(other).not.toContain("Waiting for approval");
    } finally { acceptLocalCommandsElsewhereForTests([]); }
  });
});
