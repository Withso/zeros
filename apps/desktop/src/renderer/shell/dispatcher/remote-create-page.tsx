import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown, CornerDownLeft, GitBranch, Plus } from "lucide-react";
import { REMOTE_AGENT_CAPABILITIES, type RemoteAgentProvider, type RemoteAgentRow } from "@zeros/protocol/remote-agents";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import type { RemoteChatChoice } from "../../platform/bridge/remote-chat-queues";
import { activeRemoteHostBridge, type RemoteHostView } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { REMOTE_UNSUPPORTED_MESSAGE } from "../../platform/bridge/remote-unavailable";
import { AgentIcon } from "../../features/agent/agent-icon";
import { PlanModeFrame } from "../../features/agent/composer-pills";
import { COMPOSER_SURFACE_CLS, COMPOSER_SURFACE_RADIUS } from "../../features/agent/composer-shell";
import { ComposerTray } from "../../features/agent/composer-tray";
import { permissionModeShowsFrame } from "../../features/agent/model-catalog";
import { currentRemoteMode, RemoteChatControls } from "../../features/remote-hosts/remote-chat-controls";
import { refusalText, TOO_LONG } from "../../features/remote-hosts/remote-chat-words";
import { remotePromptFits, type RemoteCreateFlow } from "../../features/remote-hosts/remote-create";
import {
  checkCreate, createDrafts, createFor, createsVersion, dropCreate, openCreated, retainCreateAccount, retryCreate, showCreate, startCreate, subscribeCreates,
} from "../../features/remote-hosts/remote-create-here";
import type { RemoteMachine } from "../../features/remote-hosts/remote-workspaces-sync";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { cn } from "../../shared/ui/cn";
import { Button } from "../../shared/ui/primitives/button";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "../../shared/ui/primitives/command";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../shared/ui/primitives/dropdown-menu";
import { PromptInput, toast } from "../../shared/ui/primitives/elements";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { Popover, PopoverContent, PopoverTrigger } from "../../shared/ui/primitives/popover";
import { Textarea } from "../../shared/ui/primitives/textarea";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { repositoryOriginKey } from "../../state/project-identity";
import type { Project } from "../../state/projects-store";
import { useCachedRead } from "../../state/use-cached-read";

const NOTHING = () => {};
const NO_ROWS: ReturnType<NonNullable<ReturnType<typeof activeRemoteHostBridge>>["rows"]["view"]> = [];
const PILL = "text-fg2 h-7 min-w-0 gap-1.5 px-2 text-sm font-normal hover:bg-transparent";
const branchCache = new KeyedAsyncCache<readonly string[]>({ maxEntries: 32 });

export interface RemoteRepository { repositoryId: string; name: string; /** Why nothing can be created in it from here. */ reason?: string; /** A workspace that can answer for its branches. */ key?: string }

/** The repositories this device may create in, named as this person's own project where the computer's owner named its GitHub repository. */
export function remoteRepositories(host: Pick<RemoteHostView, "grant" | "repositoryLabels">, rows: readonly { key: string; github: string | null; repository: { repositoryId: string; name: string } }[],
  projects: readonly Pick<Project, "name" | "originUrl">[]): RemoteRepository[] {
  return Object.entries(host.grant.repositories).filter(([, capabilities]) => capabilities.includes("create-workspace")).map(([repositoryId, capabilities]) => {
    const row = rows.find(entry => entry.repository.repositoryId === repositoryId), origin = row?.github && repositoryOriginKey(row.github);
    const project = origin ? projects.find(entry => repositoryOriginKey(entry.originUrl) === origin) : undefined;
    return {
      repositoryId, name: project?.name ?? row?.repository.name ?? host.repositoryLabels[repositoryId] ?? repositoryId, ...(row && { key: row.key }),
      ...(!REMOTE_AGENT_CAPABILITIES.every(capability => capabilities.includes(capability)) && { reason: refusalText("capability-not-granted") }),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/** Why an agent can't start there now. Undefined: it can. */
export function agentReason({ allowed, runtime, signIn, unavailable }: RemoteAgentRow): string | undefined {
  if (!allowed || unavailable.includes("not-allowed")) return "Not allowed there";
  if (unavailable.includes("not-installed") || !runtime) return "Not installed there";
  if (signIn !== "signed-in" && signIn !== "configured") return "Not signed in there";
  return runtime.supported && !unavailable.length ? undefined : "Not available there";
}

interface Trouble { message: string; action?: { label: string; onClick(): void }; other?: { label: string; onClick(): void } }
/** What a create that did not simply finish says, and what the person can do. Never a second create by itself. */
export function createTrouble(flow: RemoteCreateFlow, name: string, connected: boolean): Trouble | null {
  const { phase, steps, workspaceId } = flow.snapshot(), again = { label: "Start over", onClick: () => dropCreate(flow) };
  const failed = Object.values(steps).find(step => step.status === "failed");
  if (phase === "failed") {
    const message = failed?.status === "failed" ? failed.reason === "agent-unavailable" ? `That agent can’t start on ${name} now.` : refusalText(failed.reason) : refusalText(undefined);
    return workspaceId ? { message, action: { label: "Try again", onClick: () => retryCreate(flow) }, other: { label: "Open workspace", onClick: () => { openCreated(flow); dropCreate(flow); } } } : { message };
  }
  if (phase === "interrupted" || phase === "unreadable") return { message: `${name} may have made the workspace. Look for it in the sidebar first.`, action: again };
  if (phase !== "waiting") return null;
  const step = steps.workspace.status === "uncertain" ? "workspace" : "chat", actions = flow.stepActions(step);
  if (!connected) return { message: `Waiting for ${name}. It may have made the workspace.` };
  if (actions.includes("retry")) return { message: `${name} never got this.`, action: { label: "Try again", onClick: () => retryCreate(flow) }, other: again };
  const check = actions.includes("check-status") && { label: "Check again", onClick: () => checkCreate(flow) };
  return { message: `No answer came back. ${name} may have made the workspace.`, ...(check ? { action: check, other: again } : { action: again }) };
}

export function RemoteCreatePage({ account, machine, active, projects, picker }: {
  account: string; machine: RemoteMachine; active: boolean; projects: readonly Project[]; picker: ReactNode;
}) {
  const { hostId, name } = machine;
  const bridge = useSyncExternalStore(onRemoteRouterChange, activeRemoteHostBridge, () => null);
  const host = useSyncExternalStore(onRemoteRouterChange, () => bridge?.host(hostId), () => undefined);
  const rows = useSyncExternalStore(useCallback(listener => active && bridge ? bridge.rows.subscribe(listener) : NOTHING, [active, bridge]), () => bridge?.rows.view() ?? NO_ROWS, () => NO_ROWS);
  const lists = bridge?.agentLists;
  const agents = useSyncExternalStore(useCallback(listener => active && lists ? lists.subscribe(hostId, listener) : NOTHING, [active, hostId, lists]),
    () => lists?.view(hostId)?.agents, () => undefined);
  useSyncExternalStore(subscribeCreates, createsVersion, createsVersion);
  useEffect(() => retainCreateAccount(account), [account]);

  const repositories = useMemo(() => host ? remoteRepositories(host, rows.filter(row => row.hostId === hostId), projects) : [], [host, hostId, projects, rows]);
  const usable = repositories.filter(row => !row.reason);
  const [chosenRepository, setRepository] = useState<string | null>(null);
  const repository = usable.find(row => row.repositoryId === chosenRepository) ?? (usable.length === 1 || !chosenRepository ? usable[0] : undefined);
  const [base, setBase] = useState<{ repositoryId: string; branch: string } | null>(null);
  const branch = base && base.repositoryId === repository?.repositoryId ? base.branch : null;
  const [chosenAgent, setAgent] = useState<RemoteAgentProvider | null>(null);
  const ready = agents?.filter(row => !agentReason(row)) ?? [];
  const agent = ready.find(row => row.provider === chosenAgent) ?? ready[0];
  const [choices, setChoices] = useState<Partial<Record<RemoteAgentProvider, Partial<RemoteChatChoice>>>>({});
  const choice: RemoteChatChoice = { modeId: null, modelId: null, ...(agent && choices[agent.provider]) };

  const scope = useMemo(() => ({ account, hostId, repositoryId: repository?.repositoryId ?? null }), [account, hostId, repository?.repositoryId]);
  const flow = createFor(scope), text = createDrafts.get(scope)?.text ?? "";
  const phase = flow?.snapshot().phase, busy = phase === "running" || phase === "done";
  useEffect(() => active ? showCreate(scope) : undefined, [active, scope]);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (active) input.current?.focus(); }, [active, hostId]);

  const chooseRepository = (repositoryId: string) => {
    const next = { ...scope, repositoryId };
    // What is typed goes along, unless something is waiting there already.
    if (text && repositoryId !== scope.repositoryId && !createDrafts.get(next)) {
      createDrafts.set(next, { text });
      createDrafts.delete(scope);
    }
    setRepository(repositoryId);
  };
  // Written before a repository was known, here or for another place.
  useEffect(() => {
    if (!scope.repositoryId) return;
    const before = { ...scope, repositoryId: null }, written = createDrafts.get(before);
    if (!written) return;
    if (!createDrafts.get(scope)) createDrafts.set(scope, written);
    createDrafts.delete(before);
  }, [scope]);
  const holding = phase !== undefined && phase !== "failed";
  const can = active && !!host?.connected && !!repository && !!agent && !holding;
  const submit = (hold: boolean) => {
    if (!can) return;
    if (!remotePromptFits(text)) return void toast.error(TOO_LONG);
    startCreate({ scope: { ...scope, repositoryId: repository.repositoryId }, agentId: agent.provider, choice: agent && choices[agent.provider] || {}, hold, ...(branch && { baseBranch: branch }) });
  };
  const cycle = useRef<(() => boolean) | null>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Tab" && event.shiftKey && cycle.current?.()) event.preventDefault();
    if (event.key !== "Enter" || event.shiftKey || event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    submit(event.altKey);
  };
  const refuseFiles = (event: ClipboardEvent | DragEvent, data: DataTransfer | null) => {
    if (!data?.types.includes("Files")) return;
    event.preventDefault();
    if (event.type !== "dragover") toast.info(REMOTE_UNSUPPORTED_MESSAGE);
  };

  const trouble: Trouble | null = flow && !busy ? createTrouble(flow, name, !!host?.connected)
    : busy ? null
      : !host?.connected ? { message: `${name} is offline. Connect it in Settings, Machines.` }
        : !repositories.length ? { message: `No repository on ${name} takes new workspaces from this device.` }
          : !usable.length ? { message: repositories[0]!.reason! }
            : agents && !agent ? { message: `No agent can start on ${name} now.` } : null;
  const guarded = !!agent && permissionModeShowsFrame(agent.provider, currentRemoteMode(agent, choice));
  return (
    <main data-composer-pane="" data-remote-create="" className="bg-bg1 flex min-h-0 min-w-0 flex-1 overflow-hidden" aria-labelledby="create-workspace-title">
      <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-auto p-8">
        <div className="flex w-full max-w-160 flex-col gap-2">
          <h1 id="create-workspace-title" className="sr-only">Create a workspace</h1>
          <div className="flex min-w-0 items-center gap-1 px-1">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" aria-label="Choose repository" disabled={busy || holding || !repositories.length} className={PILL}>
                  <span className="max-w-[180px] truncate">{repository?.name ?? "Choose repository"}</span><ChevronDown className="text-fg2 size-3 shrink-0" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="min-w-56">
                {repositories.map(row => (
                  <DropdownMenuItem key={row.repositoryId} disabled={!!row.reason} onSelect={() => chooseRepository(row.repositoryId)}>
                    <span className="flex min-w-0 flex-1 flex-col"><span className="truncate">{row.name}</span>{row.reason && <span className="text-fg3 text-3xxs">{row.reason}</span>}</span>
                    {row.repositoryId === repository?.repositoryId && <Check className="text-fg1" aria-hidden />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            {repository && <BranchPicker key={repository.repositoryId} repository={repository} pairing={machine.pairing} enrolled={rows.some(row => row.key === repository.key && !!row.access)}
              value={branch} active={active} disabled={busy || holding || !host?.connected} onChange={next => setBase(next ? { repositoryId: repository.repositoryId, branch: next } : null)} />}
            {picker}
          </div>
          <section aria-label="Workspace prompt">
            <ComposerTray message={trouble?.message ?? null} action={trouble?.action} other={trouble?.other}>
              <div className={cn("relative flex w-full min-w-0 flex-col border px-3.5 py-3", COMPOSER_SURFACE_CLS, COMPOSER_SURFACE_RADIUS, guarded && "border-transparent")}
                onDragOver={event => refuseFiles(event, event.dataTransfer)} onDrop={event => refuseFiles(event, event.dataTransfer)} onPaste={event => refuseFiles(event, event.clipboardData)}>
                {guarded && <PlanModeFrame />}
                <PromptInput onSubmit={event => { event.preventDefault(); submit(false); }}>
                  <Textarea ref={input} appearance="bare" className="max-h-60 min-h-16" rows={2} value={text} aria-label="Prompt" placeholder="What do you want to work on?"
                    readOnly={busy || holding} onKeyDown={onKeyDown} onChange={event => createDrafts.set(scope, { text: event.target.value })} />
                  <div data-permission-feedback-boundary="" className="flex items-center gap-1 pt-1">
                    <Tooltip label={REMOTE_UNSUPPORTED_MESSAGE}><IconButton type="button" size="standard" label="Add attachment" aria-disabled onClick={NOTHING}><Plus /></IconButton></Tooltip>
                    <DropdownMenu onOpenChange={open => { if (open) void lists?.refresh(hostId); }}>
                      <DropdownMenuTrigger asChild>
                        <Button type="button" variant="ghost" className={PILL} aria-label="Agent" disabled={busy || holding || !agents?.length}>
                          {agent && <AgentIcon agentId={agent.provider} iconUrl={null} size={12} className="shrink-0" />}
                          <span className="truncate">{agent ? AGENT_PROVIDERS[agent.provider].name : "Agent"}</span><ChevronDown className="size-3" aria-hidden />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" className="min-w-52">
                        {agents?.map(row => {
                          const reason = agentReason(row);
                          return (
                            <DropdownMenuItem key={row.provider} disabled={!!reason} onSelect={() => setAgent(row.provider)}>
                              <AgentIcon agentId={row.provider} iconUrl={null} size={14} className="shrink-0" />
                              <span className="flex-1 truncate">{AGENT_PROVIDERS[row.provider].name}</span>
                              {reason && <span className="text-fg3 text-3xxs">{reason}</span>}
                              {row.provider === agent?.provider && <Check className="text-fg1" aria-hidden />}
                            </DropdownMenuItem>
                          );
                        })}
                      </DropdownMenuContent>
                    </DropdownMenu>
                    {agent && <RemoteChatControls agent={agent} choice={choice} disabled={busy || holding || !host?.connected} cycleRef={cycle}
                      onChoose={change => setChoices(now => ({ ...now, [agent.provider]: { ...now[agent.provider], ...change } }))}
                      onOpen={() => void lists?.refresh(hostId)} onCloseFocus={() => input.current?.focus()} />}
                    <Tooltip label="Create without sending" shortcut="⌥↵">
                      <Button variant="primary" type="submit" className="ml-auto h-7 gap-1.5" loading={busy} disabled={!can}><span>Create</span><CornerDownLeft className="size-3" /></Button>
                    </Tooltip>
                  </div>
                </PromptInput>
              </div>
            </ComposerTray>
          </section>
        </div>
      </div>
    </main>
  );
}

/** Branches as a workspace of the repository lists them: a computer answers for a workspace, not for a repository. */
function BranchPicker({ repository, pairing, enrolled, value, active, disabled, onChange }: {
  repository: RemoteRepository; pairing: string; enrolled: boolean; value: string | null; active: boolean; disabled: boolean; onChange(branch: string | null): void;
}) {
  const [open, setOpen] = useState(false), { key } = repository;
  const { data, loading, error } = useCachedRead(branchCache, open && key ? JSON.stringify([pairing, key, enrolled]) : null, async () => {
    const { local, remote } = await activeRemoteHostBridge()!.checkout(key!, "git.listAllBranches", {});
    // An enrolled computer starts from a published branch by its plain name.
    return [...new Set([...local.names, ...(enrolled ? remote.names.filter(name => name.startsWith("origin/") && name !== "origin/HEAD").map(name => name.slice(7)) : [])])].sort();
  }, { maxAgeMs: 30_000, enabled: active });
  const trigger = (
    <Button type="button" variant="ghost" aria-label="Create from" disabled={disabled} aria-disabled={!key || undefined} className={PILL}>
      <GitBranch className="size-3.5 shrink-0" strokeWidth={1.5} aria-hidden /><span className="max-w-[160px] truncate">{value ?? "Default branch"}</span><ChevronDown className="text-fg2 size-3 shrink-0" />
    </Button>
  );
  if (!key) return <Tooltip label="Its branches show once it has a workspace there">{trigger}</Tooltip>;
  return (
    <Popover open={open && !disabled} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="start" sideOffset={4} className="w-72 p-0" aria-label="Create from">
        <Command>
          <CommandInput placeholder="Search branches…" />
          <CommandList className="max-h-64" aria-busy={loading || undefined}>
            {!loading && <CommandEmpty>{error ? "Couldn’t load its branches." : "No branches match."}</CommandEmpty>}
            {["", ...data ?? []].map(name => (
              <CommandItem key={name} value={name || "Default branch"} onSelect={() => { onChange(name || null); setOpen(false); }}>
                <span className="flex-1 truncate">{name || "Default branch"}</span>{(value ?? "") === name && <Check className="text-fg1 size-3.5" aria-label="Selected" />}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
