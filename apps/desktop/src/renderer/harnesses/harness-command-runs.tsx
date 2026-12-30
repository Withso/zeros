// Commands in a chat's replies: the real chat page and terminal panel over an engine in memory that runs nothing. Each command has a
// script of what it prints. ?in=cloud or studio (another computer; else this Mac), ?asleep, ?stuck (the shell waits for an answer before it runs anything), ?more, ?light, ?writing (the reply is still being
// written), ?file (with the workspace's README in Files).
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import "./isolated-editor-drafts";
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { TerminalCommandEnd } from "@zeros/protocol/terminal-command";
import { AgentChat } from "../features/agent/agent-chat";
import { loadAgents } from "../features/agent/agents-cache";
import { closeActivityForSession } from "../features/agent/session-close-lifecycle";
import { ActionsCtx, type SessionsActions } from "../features/agent/sessions-context";
import { useChatSession } from "../features/agent/sessions-hooks";
import { BLANK, useSessionsStore } from "../features/agent/sessions-store";
import { startFileRuns } from "../features/command-runs/file-runs";
import { commandRuns, startCommandRuns } from "../features/command-runs/runs";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import { cloudWorkspaceKey, isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange, setRemoteRouter } from "../platform/bridge/remote-router";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import type { RuntimeClient } from "../platform/bridge/ws-client";
import { setPrefs } from "../shared/theme/store";
import { TooltipProvider } from "../shared/ui/primitives";
import { Toaster } from "../shared/ui/primitives/elements/toast";
import { useTerminalStore } from "../shell/terminal/terminal-store";
import { DiffWorkerPoolProvider } from "../shell/workbench/diff-worker-pool";
import { defaultScopeFor } from "../shell/workbench/tab-model";
import { WorkbenchTabFrame } from "../shell/workbench/tab-status";
import { FilesTab } from "../shell/workbench/tabs/files-tab";
import { TerminalPanel } from "../shell/workbench/tabs/terminal-tab";
import { triggerGitRefresh } from "../shell/use-git-refresh-key";
import { acceptCloudWorkspaceDocument, cloudWorkspaceDocument } from "../state/cloud-workspace-catalog";
import { upsertProject } from "../state/projects-store";
import { useWorkspaceStore } from "../state/workspace-store";

const query = new URLSearchParams(location.search), cloud = query.get("in") === "cloud", studio = query.get("in") === "studio";
const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const HOST = "33333333-3333-4333-8333-333333333333", there = { hostId: HOST, workspaceId: target.workspaceId };
const folder = cloud ? cloudWorkspaceKey(target) : studio ? remoteWorkspaceKey(there) : "/Users/arun/zeros/workspaces/web/boston", chatId = "command-runs";
const cloudState = (status: "ready" | "stopped", canStart = true) => {
  const { organizationId, workspaceId } = target;
  acceptCloudWorkspaceDocument({
    id: workspaceId, organizationId, teamId: organizationId, createdBy: organizationId, name: "lisbon", placement: "cloud", status,
    version: (cloudWorkspaceDocument(target)?.version ?? 0) + 1, error: null, deletedAt: null, createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z",
    capabilities: { canWrite: true, canManage: true, canStart, startUnavailableReason: null },
    repository: { forge: "github.com", owner: "acme", name: "web", revision: "refs/heads/main" },
    generation: { number: 1, architecture: "x86_64", observedState: "running", resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 }, lastObservedAt: null },
  });
};
if (cloud) cloudState(query.has("asleep") ? "stopped" : "ready");
upsertProject({ repoRoot: "/Users/arun/code/web", name: "web", isGitRepository: true, originUrl: "https://github.com/acme/web.git" });

let readme: string | null = [
  "# Web", "The site, and the sign-in that goes with it.", "## Start", "```bash\npnpm install\n```", "```bash\npnpm dev --filter web\n```", "## Test", "Run the tests of one part:",
  "```sh\n$ pnpm vitest run auth\n```", "Sessions last 30 days:", "```ts\nexport const SESSION_DAYS = 30;\n```",
].join("\n\n");
const fileRead = () => readme === null ? { kind: "error", path: "README.md", bytes: 0, error: "file no longer exists on disk" } : { kind: "text", path: "README.md", bytes: readme.length, content: readme };

// ── The engine ──────────────────────────────────────────
interface Shell { sessionId: string; cwd: string; command: boolean; output: string; end?: TerminalCommandEnd; shown: boolean; answered?: true; timers: ReturnType<typeof setTimeout>[]; createdAt: number }
const listeners = new Map<string, Set<(message: never) => void>>(), shells = new Map<string, Shell>(), sent: Record<string, unknown>[] = [];
const emit = (type: string, payload: Record<string, unknown> = {}) => { for (const listener of listeners.get(type) ?? []) listener({ type, ...payload } as never); };
let answers = true;
const QUESTION = "[oh-my-zsh] Would you like to update? [Y/n] ", stuck = query.has("stuck"), waits = (shell: Shell) => stuck && !shell.answered && { start: "silent" as const };
const print = (shell: Shell, data: string) => { shell.output += data; if (answers) emit("PTY_DATA", { sessionId: shell.sessionId, data, command: true }); };
const finish = (shell: Shell, end: TerminalCommandEnd) => {
  if (shell.end) return;
  shell.end = end;
  for (const timer of shell.timers.splice(0)) clearTimeout(timer);
  if (!answers) return;
  emit("PTY_DATA", { sessionId: shell.sessionId, data: "", commandEnd: end });
  if (shell.shown) emit("PTY_DATA", { sessionId: shell.sessionId, data: PROMPT });
};
const PROMPT = "\x1b[1;32m~/web\x1b[0m $ ";
type Step = [ms: number, data: string | TerminalCommandEnd];
const dots = (done: number) => `\r\x1b[2K \x1b[32m${"█".repeat(done)}\x1b[90m${"░".repeat(20 - done)}\x1b[0m ${done * 5}%`;
const SCRIPTS: Record<string, Step[]> = {
  "pnpm dev --filter web": [[700, "\x1b[2m$ vite --port 5173\x1b[0m\r\n\r\n"], [500, "  \x1b[1;32mVITE\x1b[0m v7.1.4  ready in 312 ms\r\n\r\n  \x1b[32m➜\x1b[0m  Local:   \x1b[36mhttp://localhost:5173/\x1b[0m\r\n"],
    ...Array.from({ length: 200 }, (_, i): Step => [900, `\x1b[2m${String(i + 1).padStart(3)}\x1b[0m \x1b[36m[vite]\x1b[0m page reload src/login/session.ts\r\n`])],
  "pnpm vitest run auth": [[500, "\r\n \x1b[1;36mRUN\x1b[0m  v3.2.4\r\n\r\n"], ...Array.from({ length: 20 }, (_, i): Step => [60, dots(i + 1)]),
    [80, "\r\x1b[2K \x1b[32m✓\x1b[0m src/auth/session.test.ts \x1b[2m(18 tests)\x1b[0m\r\n \x1b[31m❯\x1b[0m src/auth/redirect.test.ts \x1b[2m(6 tests | \x1b[31m1 failed\x1b[0;2m)\x1b[0m\r\n   \x1b[31m× keeps the session after 登录 ✅\x1b[0m\r\n\r\n \x1b[2m     Tests\x1b[0m  \x1b[1;31m1 failed\x1b[0m \x1b[2m|\x1b[0m \x1b[1;32m23 passed\x1b[0m\r\n"], [60, { exitCode: 1 }]],
  "echo \"Hello from $(hostname)\" && date && uname -sr": [[300, "Hello from 4542db26-b69\r\nWed Dec 30 05:21:29 UTC 2026\r\nLinux 6.18.67\r\n"], [30, { exitCode: 0 }]],
  "git status --short\ngit log --oneline -3": [[200, " \x1b[32mM\x1b[m src/login.ts\r\n\x1b[33m465a3c4\x1b[m Fix the login redirect loop\r\n"], [30, { exitCode: 0 }]],
  "vim src/login.ts": [[300, "\x1b[?1049h\x1b[2J\x1b[H\"src/login.ts\" 42L"]],
  "true": [[250, { exitCode: 0 }]],
};
const LONG = "docker run --rm --name web-preview -p 5173:5173 -v \"$PWD:/app\" -w /app -e NODE_ENV=development -e SESSION_DAYS=30 node:24 pnpm dev --filter web";
const run = (shell: Shell, text: string) => {
  let at = 0;
  for (const [ms, step] of SCRIPTS[text] ?? [[200, `${text}\r\n`], [50, { exitCode: 0 }]] as Step[])
    shell.timers.push(setTimeout(() => typeof step === "string" ? print(shell, step) : finish(shell, step), at += ms));
};
const lose = (shell: Shell) => { for (const timer of shell.timers.splice(0)) clearTimeout(timer); shells.delete(shell.sessionId); emit("PTY_EXIT", { sessionId: shell.sessionId, exitCode: 0, signal: null }); };
const request = async (message: Record<string, unknown>) => {
  sent.push(message);
  if (elsewhere?.claims(message as never)) return elsewhere.request(message as never);
  if (!answers) throw new Error("Offline fixture");
  if (message.type === "PTY_LIST") return { type: "PTY_LIST_RESULT", terminals: [...shells.values()].filter(({ shown, cwd }) => shown && (message.workspaceId ? cwd === message.workspaceId : !isCloudWorkspace(cwd))) };
  if (message.type === "PTY_CREATE") {
    const sessionId = String(message.sessionId), command = message.command as { run?: string; attach?: true; show?: true } | undefined;
    let shell = shells.get(sessionId);
    if (!shell && (command?.attach || command?.show)) return { type: "PTY_EXIT", sessionId, reason: "not-found", exitCode: 0, signal: null };
    const found = !!shell;
    if (!shell) {
      shells.set(sessionId, shell = { sessionId, cwd: String(message.cwd), command: !!command, output: "", shown: !command, timers: [], createdAt: Date.now() });
      if (command?.run && !stuck) run(shell, command.run);
    }
    if (command?.show) { shell.shown = true; queueMicrotask(() => emit("PTY_TERMINALS_CHANGED")); }
    await new Promise(resolve => setTimeout(resolve, 40));
    return { type: "PTY_CREATED", sessionId, cwd: shell.cwd, pid: 1, cols: message.cols, rows: message.rows, shell: "zsh", reattached: found,
      replay: stuck ? QUESTION : shell.command ? shell.output + (shell.end ? PROMPT : "") : PROMPT, ...(command && { command: { output: shell.output, ...waits(shell), ...(shell.end && { end: shell.end }) } }) };
  }
  if (message.op === "file.read") return { type: "WORKSPACE_RESPONSE", result: fileRead() };
  if (message.op === "file.tree") return { type: "WORKSPACE_RESPONSE", result: { files: ["README.md"], designDirectories: [] } };
  if (message.op === "git.status") return { type: "WORKSPACE_RESPONSE", result: { staged: [], unstaged: [], untracked: [], conflicted: [], conflictState: null } };
  if (message.op === "settings.resolve") return { type: "WORKSPACE_RESPONSE", result: { effective: {}, sources: {}, warnings: [] } };
  if (message.op === "workspace.list") return { type: "WORKSPACE_RESPONSE", result: { workspaces: [] } };
  return { type: "WORKSPACE_RESPONSE", result: {} };
};
const send = (message: Record<string, unknown>) => {
  sent.push(message);
  const shell = shells.get(String(message.sessionId));
  if (!shell) return;
  if (message.type === "PTY_WRITE" && waits(shell)) { shell.answered = true; print(shell, ""); run(shell, "true"); } else if (message.type === "PTY_WRITE") { shell.output += String(message.data); emit("PTY_DATA", { sessionId: shell.sessionId, data: message.data }); }
  if (message.type === "PTY_KILL") {
    if (!message.stop) return lose(shell);
    setTimeout(() => { print(shell, "^C\r\n"); finish(shell, { exitCode: 130, stopped: true }); }, 400);
  }
};
const status = new Set<() => void>();
const bridge = {
  executionIdentity: { kind: "local", sidecar: "active" }, get status() { return answers ? "connected" : "disconnected"; }, request, requestConnected: request, send, supportsEngineCapability: () => true,
  on: (type: string, listener: (message: never) => void) => { listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)); return () => { listeners.get(type)?.delete(listener); }; },
  onStatusChange: (listener: () => void) => { status.add(listener); return () => { status.delete(listener); }; },
} as unknown as RuntimeClient;
// Files of another computer are only asked for through the app's own client.
if (studio && query.has("file")) Object.setPrototypeOf(Object.assign(bridge, { statusForWorkspace: () => bridge.status, onWorkspaceStatusChange: (_folder: string, listener: () => void) => bridge.onStatusChange!(listener) }), WorkspaceRuntimeClient.prototype);
// ── Another computer, which names its terminals itself and is asked for what they print ──
const computer = (): RemoteHostView => ({
  hostId: HOST, name: "studio", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: answers, organizationId: null, reconnects: true, state: null,
  grant: { repositories: { web: ["read", "terminal"] } }, pairing: "a".repeat(32),
});
const ok = (result?: unknown) => ({ ok: true, result }), refused = (reason: string) => ({ ok: false, reason });
const page = (text: string, after = 0) => ({ output: text.slice(after, after + 32_768), next: Math.min(text.length, after + 32_768), gap: false });
const elsewhere = studio ? new RemoteHostBridge({ active: () => true, commands: {
  list: async () => ({ enabled: true, hosts: [computer()] }), resync: async () => ok(), history: async () => refused("not-available"),
  open: async () => ok({ scope: {
    placement: "remote", accountId: "acct", owner: "personal", ownerId: "acct", projectId: "web", repositoryId: "web", workspaceId: there.workspaceId, chatId: there.workspaceId,
    hostId: HOST, profileId: target.organizationId, deviceId: target.organizationId, grantEpoch: 1, pairingId: "alias", bindingGeneration: 1, accessRevision: "grant-1",
  } }),
  operations: async () => ok({ operations: ["workspace.list", "workspace.access", "PTY_LIST", "PTY_CREATE", "PTY_WRITE", "PTY_RESIZE", "PTY_KILL", "checkout.read", "checkout.list"].map(operation => ({ operation, revision: operation === "PTY_CREATE" ? 2 : 1, state: "available" })) }),
  read: async (_host: string, operation: string, _to: unknown, asked: { terminalId?: string; after?: number; command?: true }) => {
    if (operation === "workspace.list") return ok({ workspaces: [{ workspaceId: there.workspaceId, branch: "zeros/lisbon", title: "lisbon", status: "in-progress", repository: { repositoryId: "web", name: "web" } }] });
    if (operation === "workspace.access") return ok({ workspaceId: there.workspaceId, accessRevision: "revision-1", github: "acme/web", sharing: null, may: { capabilities: ["read", "terminal"], share: false, agents: false, terminal: "full", untrackedFiles: false } });
    if (operation === "checkout.list") return ok({ paths: ["README.md"], truncated: false });
    if (operation === "checkout.read") return readme === null ? refused("failed") : ok({ path: "README.md", digest: "a".repeat(64), encoding: "base64", base64: btoa(readme) });
    if (operation !== "PTY_LIST") return refused("not-available");
    if (!asked.terminalId) return ok({ terminals: [...shells.values()].filter(({ shown }) => shown).map(({ sessionId }) => ({ terminalId: sessionId })) });
    const shell = shells.get(asked.terminalId);
    if (!shell) return refused("failed");
    return ok({ terminalId: shell.sessionId, ...page(stuck && !asked.command ? QUESTION : shell.output + (asked.command || !shell.end && shell.command ? "" : PROMPT), asked.after), ...(asked.command && waits(shell)), ...(asked.command && shell.end && { ended: shell.end }) });
  },
  operate: async (_host: string, operation: string, _to: unknown, params: { terminalId?: string; command?: string; stop?: true }) => {
    const terminalId = params.terminalId ?? crypto.randomUUID();
    sent.push({ type: operation, cwd: folder, ...params, ...(params.command && { command: { run: params.command } }) });
    if (operation === "PTY_CREATE" && !params.terminalId) {
      const shell: Shell = { sessionId: terminalId, cwd: folder, command: !!params.command, output: "", shown: !params.command, timers: [], createdAt: Date.now() };
      shells.set(terminalId, shell);
      if (params.command && !stuck) run(shell, params.command);
    } else if (operation === "PTY_CREATE" && shells.has(terminalId)) shells.get(terminalId)!.shown = true;
    else if (operation === "PTY_KILL") send({ type: operation, sessionId: terminalId, stop: params.stop });
    return ok({ terminalId });
  },
} as unknown as RemoteHostCommands }) : null;
elsewhere?.apply({ kind: "hosts", enabled: true, hosts: [computer()] });
setRemoteRouter(elsewhere);
elsewhere?.rows.subscribe(() => {});
onRemoteRouterChange(frame => { if (typeof frame?.type === "string") emit(frame.type, frame); });
window.__ZEROS_NATIVE__ = { on: () => () => {}, invoke: async <T,>(command: string) => (command === "read_file" ? fileRead() : null) as T };
setActiveBridge(bridge);

// ── The chat ────────────────────────────────────────────
const began = Date.now() - 200_000, fence = (text: string, lang = "bash") => `\`\`\`${lang}\n${text}\n\`\`\``;
const say = (id: string, text: string, role: "user" | "agent" = "agent"): AgentMessage => ({ id, kind: "text", role, text, createdAt: began + Number(id) * 1_000, ...(role === "agent" && { phase: "final_answer" as const }) });
const REPLY = `Start the app, then sign in with Safari:\n\n${fence("pnpm dev --filter web")}\n\nThe tests for sign-in run with:\n\n${fence("$ pnpm vitest run auth", "sh")}\n\nBoth work from this workspace’s folder.`;
const more = query.has("more") ? [say("3", "And on the machine itself?", "user"), say("4", [
  "What it runs on:", fence("echo \"Hello from $(hostname)\" && date && uname -sr"), "In a container:", fence(LONG), "What changed:", fence("git status --short\ngit log --oneline -3", "zsh"),
  "To look at the file:", fence("vim src/login.ts"), "Nothing to see:", fence("true"), "This printed something, so it has no Run:", fence("$ node -v\nv24.1.0"), fence("const days = 30;", "ts"),
].join("\n\n"))] : [];
const messages = [say("1", "How do I try the fix myself?", "user"), say("2", query.has("writing") ? "" : REPLY), ...more], store = useSessionsStore.getState;
useWorkspaceStore.setState({ chats: [{ id: chatId, folder, agentId: "claude", agentName: "Claude", title: "Fix the login redirect loop", model: null, effort: "medium", permissionMode: "auto", createdAt: began, updatedAt: began }], activeChatId: chatId, activePage: "workspace" });
store().setSession(chatId, { ...BLANK, agentId: "claude", agentName: "Claude", cwd: folder, status: query.has("writing") ? "streaming" : "ready", sessionId: chatId, executionId: chatId, transcriptState: "resident", hasTranscript: true, messages });
if (query.has("writing")) {
  let shown = 0;
  const text = `${REPLY}\n\n${"Sign in, close the browser, and open it again. You are still signed in, and the login page doesn’t come back.\n\n".repeat(12)}`;
  const timer = setInterval(() => {
    shown += 6;
    store().patchSession(chatId, { messages: [messages[0]!, { ...say("2", text.slice(0, shown)), createdAt: Date.now() }], ...(shown >= text.length && { status: "ready" as const }) });
    if (shown >= text.length) clearInterval(timer);
  }, 40);
}
if (query.has("file")) {
  const scope = defaultScopeFor(folder), files = scope.tabs.find(({ type }) => type === "files")!;
  useWorkspaceStore.setState({ workbenchByScope: { [folder]: { ...scope, activeId: files.id, tabs: scope.tabs.map(tab => tab === files ? { ...tab, filePath: "README.md", title: "README.md" } : tab) } } });
}
const agents = [{ id: "claude", name: "Claude", installed: true, authenticated: true, version: "1", description: "" }];
const actions = {
  listAgents: async () => agents, getSession: id => store().sessions[id], getSendGeneration: () => 0,
  getCloseActivity: id => closeActivityForSession(store().sessions[id], { localSendInFlight: false, queuedCount: 0 }),
  hydrateChat: async () => {}, ensureSession: async () => {}, holdQueue: () => {}, releaseQueue: () => {},
} satisfies Partial<SessionsActions>;
await loadAgents(actions.listAgents);
startCommandRuns();
startFileRuns();
Object.assign(window, { commandRunsFixture: {
  sent, print: (data: string) => { for (const shell of shells.values()) if (!shell.end) print(shell, data); }, runs: commandRuns, terminals: () => useTerminalStore.getState().sessions, shells: () => [...shells.values()].map(({ sessionId, cwd, shown, end }) => ({ sessionId, cwd, shown, end })),
  file: (content: string | null) => { readme = content; triggerGitRefresh(folder); },
  online: (value: boolean) => { answers = value; for (const listener of status) listener(); elsewhere?.apply({ kind: "hosts", enabled: true, hosts: [computer()] }); }, die: () => { for (const shell of [...shells.values()]) lose(shell); }, cloudState,
  messages: (next: (now: AgentMessage[]) => AgentMessage[]) => store().patchSession(chatId, { messages: next(store().sessions[chatId]!.messages) }),
} });

function Chat() {
  return <AgentChat chatId={chatId} session={useChatSession(chatId)} onBack={() => {}} surfaceActive headerActions={<></>} />;
}
function Files() {
  const tab = useWorkspaceStore(state => state.workbenchByScope[folder]?.tabs.find(({ type }) => type === "files"));
  return tab ? <WorkbenchTabFrame tab={tab} folder={folder} active><FilesTab tab={tab} active scope={folder} /></WorkbenchTabFrame> : null;
}
function Page() {
  const container = useRef<HTMLDivElement>(null), [open, setOpen] = useState(true);
  return <main data-zeros-root className="bg-bg1 text-fg1 flex h-screen">
    <section aria-label="Chat" className="border-border1 flex min-w-0 flex-1 flex-col border-r">
      <button type="button" className="text-fg3 h-10 shrink-0 px-4 text-left text-xs" onClick={() => setOpen(value => !value)}>Fix the login redirect loop</button>
      {open && <Chat />}
    </section>
    <section aria-label="Workbench" ref={container} className="relative flex w-140 flex-col overflow-hidden">
      <div className="min-h-0 flex-1">{query.has("file") && <Files />}</div>
      <TerminalPanel folderKey={folder} chatCwd={folder} surfaceActive containerRef={container} workbenchHost={null} />
    </section>
  </main>;
}
setPrefs({ mode: query.has("light") ? "light" : "dark" });
createRoot(document.getElementById("root")!).render(<ActionsCtx.Provider value={actions as unknown as SessionsActions}><TooltipProvider><Toaster /><DiffWorkerPoolProvider><Page /></DiffWorkerPoolProvider></TooltipProvider></ActionsCtx.Provider>);
