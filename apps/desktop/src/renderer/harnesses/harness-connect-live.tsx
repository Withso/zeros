// The window's half of the rehearsal of `zeros connect` (connect-live.test.ts).
// Real: the workspace's details, adding a machine, the question and the
// machines in Settings, over the rehearsal's own Zeros. Imitated: the way
// between pages, and the chat, whose agent is the rehearsal. With a second
// workspace (workspace-live.test.ts) both are what Zeros says of them, and the
// command's row is the real one. With `files` (file-link-live.test.ts) a file's
// menu and the links are real; the list of files and the terminal are imitated.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";

type Rehearsal = { user: string; organization: string; workspace: string; title: string; other?: string; files?: true };
type Bridge = { rehearsalNative(command: string, args: unknown): Promise<unknown>; rehearsalAsk(prompt: string): Promise<{ row?: string; said: string }>; rehearsalStop(): void;
  rehearsal: Rehearsal; rehearsalEmit(event: string, payload: unknown): void };
const bridge = window as unknown as Bridge, listeners = new Map<string, Set<(payload: unknown) => void>>();
bridge.rehearsalEmit = (event, payload) => { for (const listener of listeners.get(event) ?? []) listener(payload); };
window.__ZEROS_NATIVE__ = {
  on: (event: string, listener: (payload: never) => void) => {
    const all = listeners.get(event) ?? new Set();
    listeners.set(event, all.add(listener as never));
    return () => { all.delete(listener as never); };
  },
  invoke: (command: string, args?: unknown) => {
    if (command === "auth_get_access_token") return Promise.resolve({ access_token: "rehearsal" });
    if (command === "auth_get_session_user") return Promise.resolve({ sub: bridge.rehearsal.user, accountId: bridge.rehearsal.user, email: "fixture@example.test", name: "Fixture", provider: "workos" });
    return bridge.rehearsalNative(command, args ?? {});
  },
} as never;

async function main() {
  const React = await import("react"), { createRoot } = await import("react-dom/client"), { Plus } = await import("lucide-react");
  const { TooltipProvider } = await import("../shared/ui/primitives");
  const { CloudWorkspaceDetails } = await import("../shell/conversation/cloud-workspace-details");
  const { LocalCommandApprovalHost } = await import("../features/agent/local-command-approvals");
  const { PairedMachines } = await import("../features/settings/paired-machines");
  const { acceptOrganizationSnapshot } = await import("../features/team/team-store");
  const { CloudWorkspaceDocumentSchema } = await import("../platform/cloud-workspace-contract");
  const { restoreCloudWorkspaceCatalog } = await import("../state/cloud-workspace-catalog");
  const { getCloudV2Workspace, cloudV2Document } = await import("../platform/cloud-v2");
  const { cloudScopedId } = await import("../platform/bridge/cloud-workspace-key");
  const { workspaceNumberName } = await import("../shared/lib/workspace-name");
  const { EventRowRenderer } = await import("../features/agent/renderers/event-row-renderer");
  const { FileItemContextMenu } = await import("../shell/workbench/file-item-menu");
  const { LinkFilesDialogHost } = await import("../shell/file-links/link-files-dialog");
  const { Toaster } = await import("../shared/ui/primitives/elements");
  const { user, organization, workspace: id, title, other, files } = bridge.rehearsal;
  const membership = [{ id: organization, slug: "fixture", name: "Fixture", logo: null, role: "owner" as const, isPersonal: false, defaultTeamId: null,
    workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false as const, canCreate: false as const } }];
  acceptOrganizationSnapshot({ user: { id: user, email: "fixture@example.test", displayName: "Fixture", staffRole: null }, organizations: membership, teams: membership });
  const now = new Date().toISOString();
  const workspace = CloudWorkspaceDocumentSchema.parse({ id, organizationId: organization, name: "w-7", status: "stopped", teamId: organization, title, createdBy: user, placement: "cloud",
    version: 1, error: null, deletedAt: null, createdAt: now, updatedAt: now,
    generation: { number: 1, architecture: "arm64", resources: { cpuMillicores: 4000, memoryMiB: 8192, storageMiB: 65536 }, observedState: "stopped", lastObservedAt: null },
    repository: { forge: "github.com", owner: "example", name: "project", revision: "refs/heads/main" },
    capabilities: { canWrite: true, canManage: true, canStart: true, startUnavailableReason: null } });
  type Document = typeof workspace;
  const read = async () => Promise.all([id, other!].map(async workspaceId => cloudV2Document(await getCloudV2Workspace({ organizationId: organization, workspaceId }, "harness")) as Document));
  const first = other ? await read() : [workspace];
  restoreCloudWorkspaceCatalog(first);

  /** The row of the command a message asks for, as the agent's own call. */
  const Row = ({ prompt, ended, chat }: { prompt: string; ended?: string; chat: string }) => {
    const asked = /with workspace "(.+?)" and this exact command, unchanged: (.+?) Set no working directory/.exec(prompt);
    if (!asked) return ended ? <span>{ended}</span> : null;
    const message = { kind: "tool", id: prompt, toolCallId: prompt, nativeToolCallId: prompt, title: "mcp__zeros_workspace__RunLocalCommand", toolKind: "mcp", createdAt: 1, updatedAt: 2,
      status: ended === undefined ? "in_progress" : "completed", rawInput: { workspace: asked[1], command: asked[2] }, content: ended ? [{ type: "content", content: { type: "text", text: ended } }] : [] };
    return <EventRowRenderer message={message as never} ctx={{ isStreaming: ended === undefined, editBaselines: new Map(), chatId: chat } as never} />;
  };

  const Files = ({ workspaceId }: { workspaceId: string }) => {
    const [seen, see] = React.useState<{ files: string[]; screens: Record<string, string> }>({ files: [], screens: {} }), [listed, list] = React.useState(false), [menu, offer] = React.useState(false);
    const [terminals, add] = React.useState<string[]>([]), typed = React.useRef("");
    React.useEffect(() => {
      const timer = setInterval(() => void bridge.rehearsalNative("rehearsal_seen", { workspaceId, terminals }).then(next => see(next as typeof seen)), 200);
      return () => clearInterval(timer);
    }, [workspaceId, terminals]);
    return <>
      <div><button onClick={() => list(true)}>Files</button> <button aria-label="New tab" onClick={() => offer(true)}><Plus className="size-3" /></button></div>
      {menu && <div role="menu"><button role="menuitem" onClick={() => { offer(false); list(false); add(all => [...all, crypto.randomUUID()]); }}>Terminal</button></div>}
      {listed ? seen.files.map(path => <FileItemContextMenu key={path} cwd={`cloud://${organization}/${workspaceId}`} path={path} folder={path.endsWith("/")}><div data-item-path={path}>{path}</div></FileItemContextMenu>)
        : terminals.slice(-1).map(terminal => <div key={terminal} className="xterm" tabIndex={0} onKeyDown={event => {
          if (event.key.length === 1) typed.current += event.key;
          if (event.key !== "Enter") return;
          void bridge.rehearsalNative("rehearsal_type", { workspaceId, terminal, line: typed.current });
          typed.current = "";
        }}><div ref={rows => rows?.classList.add("xterm-rows")}>{(seen.screens[terminal] ?? "$").split("\n").map((row, index) => <div key={index}>{row}</div>)}</div></div>)}
    </>;
  };

  function Window() {
    const [page, go] = React.useState<"start" | "home" | "workspace" | "Internal" | "Machines">("start"), [said, say] = React.useState<{ prompt: string; row?: string; said: string }[]>([]), [working, work] = React.useState<string[]>([]);
    const [documents, show] = React.useState(first), [opened, open] = React.useState(id), chat = opened === id, shown = documents.find(item => item.id === opened)!;
    React.useEffect(() => {
      if (!other) return;
      const timer = setInterval(() => void read().then(next => { restoreCloudWorkspaceCatalog(next); show(next); }, () => {}), 500);
      return () => clearInterval(timer);
    }, []);
    const settings = page === "Internal" || page === "Machines";
    return <main className="bg-bg1 text-fg1 min-h-screen space-y-4 p-8 text-sm">
      {settings ? <button onClick={() => go("start")}>Back</button>
        : <div data-app-rail="" className="space-x-4"><button onClick={() => go("home")}>Home</button><button onClick={() => go("Internal")}>Settings</button></div>}
      {settings && <nav aria-label="Settings sections">{(["Internal", "Machines"] as const).map(tab =>
        <button key={tab} role="tab" aria-selected={page === tab} onClick={() => go(tab)}>{tab}</button>)}</nav>}
      {page === "Internal" && <button role="switch" aria-label="Remote workspaces" aria-checked>On</button>}
      {page === "Machines" && <div className="mx-auto max-w-2xl"><h1>Machines</h1><PairedMachines surfaceActive /></div>}
      {page === "home" && documents.map(item => <button key={item.id} aria-label={`Open ${item.title}`} onClick={() => { open(item.id); go("workspace"); }}>{item.title}</button>)}
      {page === "workspace" && <>
        <CloudWorkspaceDetails key={opened} folder={`cloud://${organization}/${opened}`} workspace={shown} title={shown.title ?? title} name={other ? workspaceNumberName(shown)! : "w-7"} />
        {files && <Files key={`files ${opened}`} workspaceId={opened} />}
        {!files && chat && said.map((turn, index) => <article key={index} data-agent-message="">{turn.row !== undefined && <Row prompt={turn.prompt} ended={turn.row} chat={cloudScopedId({ organizationId: organization, workspaceId: id }, "chat")} />}<p>{turn.said}</p></article>)}
        {chat && working.map(prompt => <Row key={prompt} prompt={prompt} chat={cloudScopedId({ organizationId: organization, workspaceId: id }, "chat")} />)}
        {chat && working.length > 0 && <button aria-label="Stop agent" onClick={() => bridge.rehearsalStop()}>Stop</button>}
        {!files && chat && <div data-composer-ask=""><div contentEditable suppressContentEditableWarning className="min-h-16" onKeyDown={event => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          const prompt = event.currentTarget.textContent ?? "";
          event.currentTarget.textContent = "";
          work(all => [...all, prompt]);
          void bridge.rehearsalAsk(prompt).then(turn => say(all => [...all, { prompt, ...turn }])).finally(() => work(all => all.filter(item => item !== prompt)));
        }} /></div>}
      </>}
      <LocalCommandApprovalHost />
      {files && <><LinkFilesDialogHost /><Toaster /></>}
    </main>;
  }
  document.documentElement.dataset.theme = "dark";
  createRoot(document.getElementById("root")!).render(<TooltipProvider><Window /></TooltipProvider>);
}
void main();
