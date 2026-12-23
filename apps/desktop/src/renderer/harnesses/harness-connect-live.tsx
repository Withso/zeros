// The window's half of the rehearsal of `zeros connect` (connect-live.test.ts).
// Real: the workspace's details, adding a machine, the question and the
// machines in Settings, over the rehearsal's own Zeros. Imitated: the way
// between pages, and the chat, whose agent is the rehearsal.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";

type Rehearsal = { user: string; organization: string; workspace: string; title: string };
type Bridge = { rehearsalNative(command: string, args: unknown): Promise<unknown>; rehearsalAsk(prompt: string): Promise<{ row?: string; said: string }>;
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
  const React = await import("react"), { createRoot } = await import("react-dom/client");
  const { TooltipProvider } = await import("../shared/ui/primitives");
  const { CloudWorkspaceDetails } = await import("../shell/conversation/cloud-workspace-details");
  const { LocalCommandApprovalHost } = await import("../features/agent/local-command-approvals");
  const { PairedMachines } = await import("../features/settings/paired-machines");
  const { acceptOrganizationSnapshot } = await import("../features/team/team-store");
  const { CloudWorkspaceDocumentSchema } = await import("../platform/cloud-workspace-contract");
  const { restoreCloudWorkspaceCatalog } = await import("../state/cloud-workspace-catalog");
  const { user, organization, workspace: id, title } = bridge.rehearsal;
  const membership = [{ id: organization, slug: "fixture", name: "Fixture", logo: null, role: "owner" as const, isPersonal: false, defaultTeamId: null,
    workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false as const, canCreate: false as const } }];
  acceptOrganizationSnapshot({ user: { id: user, email: "fixture@example.test", displayName: "Fixture", staffRole: null }, organizations: membership, teams: membership });
  const now = new Date().toISOString();
  const workspace = CloudWorkspaceDocumentSchema.parse({ id, organizationId: organization, name: "w-7", status: "stopped", teamId: organization, title, createdBy: user, placement: "cloud",
    version: 1, error: null, deletedAt: null, createdAt: now, updatedAt: now,
    generation: { number: 1, architecture: "arm64", resources: { cpuMillicores: 4000, memoryMiB: 8192, storageMiB: 65536 }, observedState: "stopped", lastObservedAt: null },
    repository: { forge: "github.com", owner: "example", name: "project", revision: "refs/heads/main" },
    capabilities: { canWrite: true, canManage: true, canStart: true, startUnavailableReason: null } });
  restoreCloudWorkspaceCatalog([workspace]);

  function Window() {
    const [page, go] = React.useState<"start" | "home" | "workspace" | "Internal" | "Machines">("start"), [said, say] = React.useState<{ row?: string; said: string }[]>([]), [working, work] = React.useState(0);
    const settings = page === "Internal" || page === "Machines";
    return <main className="bg-bg1 text-fg1 min-h-screen space-y-4 p-8 text-sm">
      {settings ? <button onClick={() => go("start")}>Back</button>
        : <div data-app-rail="" className="space-x-4"><button onClick={() => go("home")}>Home</button><button onClick={() => go("Internal")}>Settings</button></div>}
      {settings && <nav aria-label="Settings sections">{(["Internal", "Machines"] as const).map(tab =>
        <button key={tab} role="tab" aria-selected={page === tab} onClick={() => go(tab)}>{tab}</button>)}</nav>}
      {page === "Internal" && <button role="switch" aria-label="Remote workspaces" aria-checked>On</button>}
      {page === "Machines" && <div className="mx-auto max-w-2xl"><h1>Machines</h1><PairedMachines surfaceActive /></div>}
      {page === "home" && <button aria-label={`Open ${title}`} onClick={() => go("workspace")}>{title}</button>}
      {page === "workspace" && <>
        <CloudWorkspaceDetails folder={`cloud://${organization}/${id}`} workspace={workspace} title={title} name="w-7" />
        {said.map((turn, index) => <article key={index} data-agent-message="">{turn.row && <span>{turn.row}</span>}<p>{turn.said}</p></article>)}
        {working > 0 && <button aria-label="Stop agent">Stop</button>}
        <div data-composer-ask=""><div contentEditable suppressContentEditableWarning className="min-h-16" onKeyDown={event => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          const prompt = event.currentTarget.textContent ?? "";
          event.currentTarget.textContent = "";
          work(count => count + 1);
          void bridge.rehearsalAsk(prompt).then(turn => say(all => [...all, turn])).finally(() => work(count => count - 1));
        }} /></div>
      </>}
      <LocalCommandApprovalHost />
    </main>;
  }
  document.documentElement.dataset.theme = "dark";
  createRoot(document.getElementById("root")!).render(<TooltipProvider><Window /></TooltipProvider>);
}
void main();
