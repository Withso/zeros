import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { chatCompacting } from "../../features/agent/agent-activity";
import { BLANK, useSessionsStore } from "../../features/agent/sessions-store";
import type { Workspace } from "../../platform/git";
import type { StatusNote } from "../../state/status-note";
import { agentSignalOfChats, readSidebarWorkspaceSignals, sidebarChatIdsByWorkspace } from "../use-sidebar-workspace-signals";
import { sidebarRowStatus } from "../sidebar-workspace-row-meta";

const parse = (name: string) => {
  const file = new URL(`../${name}.tsx`, import.meta.url);
  return ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
};
const sidebar = parse("app-sidebar");
const row = parse("sidebar-workspace-row");
let rowFunction!: ts.FunctionDeclaration;
let rowAttributes!: ts.JsxAttributes;
function visit(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "SidebarWorkspaceRow") rowFunction = node;
  if (ts.isJsxSelfClosingElement(node) && node.tagName.getText() === "SidebarWorkspaceRow") rowAttributes = node.attributes;
  ts.forEachChild(node, visit);
}
visit(sidebar);
visit(row);
const inputNames = new Set(["chatIds", "activityChatIds"]);
const inputs = rowAttributes.properties.flatMap((attribute) =>
  ts.isJsxAttribute(attribute) && inputNames.has(attribute.name.getText(sidebar))
    ? [attribute.getText(sidebar).replace(/=\{([\s\S]*)\}$/, ": ($1)")]
    : []);
const signalNames = new Set(["liveTurn", "remoteTurn", "compacting", "activity", "ownWorking", "working", "awaitingKind", "unread", "remoteUnread", "rowStatus"]);
const statements = rowFunction.body!.statements.filter((statement) =>
  ts.isVariableStatement(statement) &&
  statement.declarationList.declarations.some((declaration) => signalNames.has(declaration.name.getText(row))));
const code = ts.transpileModule(`
  globalThis.read = (${rowFunction.parameters[0]!.getText(row)}) => {
    ${statements.map((statement) => statement.getText(row)).join("\n")}
    return { rowStatus, unread, working };
  };
  globalThis.props = { ${inputs.join(",")} };
`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

afterEach(() => useSessionsStore.setState(useSessionsStore.getInitialState()));

it("includes a closed side chat in workspace activity without widening unread", () => {
  const workspace = { id: "work", path: "/repo/current" } as Workspace;
  const chats = [
    { id: "open", folder: workspace.path },
    { id: "closed-side", folder: workspace.path, kind: "side", archived: true },
    { id: "closed-session", folder: workspace.path, kind: "chat", archived: true },
  ];
  const activity = sidebarChatIdsByWorkspace(chats, [workspace], { includeClosedSideChats: true });
  const unread = sidebarChatIdsByWorkspace(chats, [workspace]);
  useSessionsStore.getState().setSession("closed-side", { ...BLANK, status: "streaming", agentId: "claude" });
  expect(activity.get(workspace.id)).toEqual(["open", "closed-side"]);
  expect(unread.get(workspace.id)).toEqual(["open"]);
  const signal = readSidebarWorkspaceSignals(activity, unread, new Map())(workspace.id);
  expect(signal).toMatchObject({ working: true, unread: false });
});

it.each([
  ["Personal Local", "/personal/repo"],
  ["organization Local", "/organization/repo"],
  ["legacy Cloud", "cloud://organization/repo"],
  ["durable Cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
])("keeps the rendered %s row active when only the closed side chat works", (_placement, folder) => {
  const workspace = { id: "work", path: folder } as Workspace;
  const chats = [
    { id: "parent", folder },
    { id: "closed-side", folder, kind: "side", archived: true },
  ];
  const chatIdsByWorkspace = sidebarChatIdsByWorkspace(chats, [workspace]);
  const activityIdsByWorkspace = sidebarChatIdsByWorkspace(chats, [workspace], { includeClosedSideChats: true });
  const unread = vi.fn((ids: readonly string[]) => ids.includes("closed-side"));
  const signal = (ids: readonly string[]) => agentSignalOfChats(ids, useSessionsStore.getState());
  const context = {
    chatIdsByWorkspace, activityIdsByWorkspace, item: { workspace }, EMPTY_WORKSPACE_CHAT_IDS: [],
    useAnyChatWorkingActivity: (ids: readonly string[]) => signal(ids).working ? "running" : null,
    useAnyChatCompacting: (ids: readonly string[]) => ids.some((id) => chatCompacting(useSessionsStore.getState().sessions[id])),
    useAnyChatAwaitingKind: (ids: readonly string[]) => signal(ids).awaiting,
    useAnyChatUnread: unread, sidebarRowStatus, archiving: false, editing: false, note: null, workspace, useCloudLiveTurn: () => null, useRemoteActivity: () => null, useRemoteWorkspaceUnread: () => false,
    setupAcknowledged: false, runFailed: false, setupFailureShown: () => false, cloudStatus: null, cloudAsleep: false, cloudSending: false,
  };
  const harness = runInNewContext(code + "; ({ read, props });", context) as {
    read: (props: object) => { rowStatus: { label: string } | null; unread: boolean };
    props: object;
  };
  const read = () => harness.read({ workspace, ...harness.props });
  useSessionsStore.getState().setSession("parent", { ...BLANK, status: "ready" });
  useSessionsStore.getState().setSession("closed-side", { ...BLANK, status: "streaming", agentId: "claude" });
  expect(read()).toMatchObject({ rowStatus: { label: "Working" }, unread: false });
  expect(unread).toHaveBeenLastCalledWith(["parent"]);
  useSessionsStore.getState().setSession("closed-side", {
    ...BLANK, status: "streaming", agentId: "claude",
    pendingQuestions: [{ request: { blocking: true } }] as never,
  });
  expect(read()).toMatchObject({ rowStatus: { label: "Needs input" }, unread: false });
  // Compact now outside a turn: the chat is ready, its compaction row runs.
  const compaction = { id: "compact", kind: "tool", toolCallId: "compact", title: "Compacting..", toolKind: "compaction", rawInput: { trigger: "manual" } };
  useSessionsStore.getState().setSession("closed-side", { ...BLANK, status: "ready", agentId: "codex", messages: [{ ...compaction, status: "in_progress" }] as never });
  expect(read()).toMatchObject({ rowStatus: { label: "Compacting" }, working: true });
  useSessionsStore.getState().setSession("closed-side", { ...BLANK, status: "streaming", agentId: "codex", messages: [{ ...compaction, status: "in_progress" }] as never });
  expect(read()).toMatchObject({ rowStatus: { label: "Compacting" }, working: true });
  useSessionsStore.getState().setSession("closed-side", { ...BLANK, status: "ready", messages: [{ ...compaction, status: "completed" }] as never });
  expect(read()).toEqual({ rowStatus: null, unread: false, working: false });
  expect(harness.read({ workspace, chatIds: ["closed-side"] }).unread).toBe(true);
});

it("shows that a cloud chat waits when one of the person's computers asks them, also before its session is read", () => {
  const chat = "cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:chat";
  const signal = () => agentSignalOfChats([chat], useSessionsStore.getState());
  const { setAskingChats, setSession } = useSessionsStore.getState();
  expect(signal()).toEqual({ awaiting: null, working: false, sending: false });
  setAskingChats(new Set([chat]));
  expect(signal()).toEqual({ awaiting: "approval", working: false, sending: false });
  setSession(chat, { ...BLANK, status: "streaming", agentId: "claude" });
  expect(signal()).toEqual({ awaiting: "approval", working: false, sending: false });
  // A question of the agent's own is answered with words, so it comes first.
  setSession(chat, { ...BLANK, status: "streaming", agentId: "claude", pendingQuestions: [{ request: { blocking: true } }] as never });
  expect(signal().awaiting).toBe("input");
  setSession(chat, { ...BLANK, status: "streaming", agentId: "claude" });
  const before = useSessionsStore.getState();
  setAskingChats(new Set([chat]));
  expect(useSessionsStore.getState().askingChats).toBe(before.askingChats);
  setAskingChats(new Set());
  expect(signal()).toEqual({ awaiting: null, working: true, sending: false });
});

it("shows another Mac's cloud turn on the row when this Mac knows none of its chats", () => {
  const workspace = { id: "work", path: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" } as Workspace;
  let liveTurn: "working" | "waiting" | null = "working";
  const context = {
    chatIdsByWorkspace: new Map([[workspace.id, []]]), activityIdsByWorkspace: new Map([[workspace.id, []]]), item: { workspace },
    EMPTY_WORKSPACE_CHAT_IDS: [], useAnyChatWorkingActivity: () => null, useAnyChatAwaitingKind: () => null, useAnyChatCompacting: () => false,
    useAnyChatUnread: () => false, sidebarRowStatus, archiving: false, editing: false, note: null, workspace, useCloudLiveTurn: () => liveTurn, useRemoteActivity: () => null, useRemoteWorkspaceUnread: () => false,
    setupAcknowledged: false, runFailed: false, setupFailureShown: () => false, cloudStatus: null, cloudAsleep: false, cloudSending: false,
  };
  const harness = runInNewContext(code + "; ({ read, props });", context) as {
    read: (props: object) => { rowStatus: { label: string } | null }; props: object;
  };
  const read = () => harness.read({ workspace, ...harness.props }).rowStatus;
  expect(read()).toMatchObject({ label: "Working" });
  liveTurn = "waiting";
  expect(read()).toMatchObject({ label: "Needs input" });
  liveTurn = null;
  expect(read()).toBeNull();
});

// R13-10: after a silent-worker stop the chat and the live state can still say working; the machine is stopping or
// stopped, so the row shows the lifecycle (and no loader) until a wake. A wake this Mac started, or a send it still
// holds (cloudSendInFlight), is work starting: the row says so at once.
it("shows a stopped cloud row asleep while a stale chat says working, and working for this Mac's wake or send", () => {
  const workspace = { id: "work", path: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" } as Workspace;
  let cloudStatus: string | null = "ready", cloudAsleep = false, cloudSending = false, note: StatusNote | null = null;
  const context = {
    chatIdsByWorkspace: new Map([[workspace.id, ["chat"]]]), activityIdsByWorkspace: new Map([[workspace.id, ["chat"]]]), item: { workspace },
    EMPTY_WORKSPACE_CHAT_IDS: [], useAnyChatWorkingActivity: () => "running", useAnyChatAwaitingKind: () => null, useAnyChatCompacting: () => false,
    useAnyChatUnread: () => false, sidebarRowStatus, archiving: false, editing: false, workspace, useCloudLiveTurn: () => "working", useRemoteActivity: () => null, useRemoteWorkspaceUnread: () => false,
    setupAcknowledged: false, runFailed: false, setupFailureShown: () => false,
    get note() { return note; }, get cloudStatus() { return cloudStatus; }, get cloudAsleep() { return cloudAsleep; }, get cloudSending() { return cloudSending; },
  };
  const harness = runInNewContext(code + "; ({ read, props });", context) as {
    read: (props: object) => { rowStatus: { label: string } | null; working: boolean }; props: object;
  };
  const read = () => harness.read({ workspace, ...harness.props });
  expect(read()).toMatchObject({ rowStatus: { label: "Working" }, working: true });
  for (cloudStatus of ["stopping", "stopped"]) {
    cloudAsleep = true;
    expect(read()).toMatchObject({ rowStatus: { label: "Asleep" }, working: false });
    // A status that waits outlives the machine; one about work doesn't.
    note = { text: "Which plan?", waiting: true, turnId: "turn", at: 1 };
    expect(read()).toMatchObject({ rowStatus: { label: "Which plan?", tone: "attention" }, working: false });
    note = { ...note, waiting: false };
    expect(read()).toMatchObject({ rowStatus: { label: "Asleep" } });
    note = null;
    cloudSending = true;
    expect(read()).toMatchObject({ rowStatus: { label: "Working" }, working: true });
    cloudSending = false;
    // cloudWorkspaceAsleep is false while this Mac's wake request is in flight.
    cloudAsleep = false;
    expect(read()).toMatchObject({ rowStatus: { label: "Working" }, working: true });
  }
  cloudStatus = "waking";
  expect(read()).toMatchObject({ rowStatus: { label: "Working" }, working: true });
});
