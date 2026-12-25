import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown, CornerDownLeft, GitBranch, Plus } from "lucide-react";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import { REMOTE_AGENT_CAPABILITIES, type RemoteAgentProvider } from "@zeros/protocol/remote-agents";
import { withPick } from "../../platform/bridge/remote-chat-queues";
import { activeRemoteHostBridge, type RemoteHostView } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { REMOTE_UNSUPPORTED_MESSAGE, RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { ComposerTray } from "../../features/agent/composer-tray";
import { PermissionToggle, PlanModeFrame } from "../../features/agent/composer-pills";
import { COMPOSER_SURFACE_CLS, COMPOSER_SURFACE_RADIUS } from "../../features/agent/composer-shell";
import { permissionModeShowsFrame } from "../../features/agent/model-catalog";
import { agentReason, configuredModel, currentRemoteMode, type ModelChange, noAgentReady, offeredAgents, offeredCatalog, pickedModel, shownModel, uncheckedAgents, useAgentsAskedAgain, useOwnModels } from "../../features/remote-hosts/offered-agents";
import { agentForNewChat, startChoice } from "../../features/remote-hosts/new-remote-chat";
import { offlineLine, refusalText, TOO_LONG } from "../../features/remote-hosts/remote-chat-words";
import { remotePromptFits } from "../../features/remote-hosts/remote-create";
import {
  createDrafts, createFor, createPicks, createsVersion, createTrouble, pickForCreate, retainCreateAccount, retryCreate, showCreate, startCreate, subscribeCreates, type CreatePicks,
} from "../../features/remote-hosts/remote-create-here";
import { useMachinePage, useManagesAgents } from "../../features/remote-hosts/use-machine-page";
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
import { AgentModelPicker } from "./agent-model-picker";
import { shownModes } from "../../features/remote-hosts/offered-agents";

const NOTHING = () => {};
const NO_ROWS: ReturnType<NonNullable<ReturnType<typeof activeRemoteHostBridge>>["rows"]["view"]> = [];
const PILL = "text-fg2 h-7 min-w-0 gap-1.5 px-2 text-sm font-normal hover:bg-transparent";
const branchCache = new KeyedAsyncCache<readonly string[]>({ maxEntries: 32 });

export interface RemoteRepository { repositoryId: string; name: string; /** This person may run agents in it. */ agents: boolean; /** A workspace that can answer for its branches. */ key?: string }

/** The repositories this device may create in, named as this person's own project where the computer's owner named its GitHub repository. */
export function remoteRepositories(host: Pick<RemoteHostView, "grant" | "repositoryLabels">, rows: readonly { key: string; github: string | null; repository: { repositoryId: string; name: string } }[],
  projects: readonly Pick<Project, "name" | "originUrl">[]): RemoteRepository[] {
  return Object.entries(host.grant.repositories).filter(([, capabilities]) => capabilities.includes("create-workspace")).map(([repositoryId, capabilities]) => {
    const row = rows.find(entry => entry.repository.repositoryId === repositoryId), origin = row?.github && repositoryOriginKey(row.github);
    const project = origin ? projects.find(entry => repositoryOriginKey(entry.originUrl) === origin) : undefined;
    return {
      repositoryId, name: project?.name ?? row?.repository.name ?? host.repositoryLabels[repositoryId] ?? repositoryId, ...(row && { key: row.key }),
      agents: REMOTE_AGENT_CAPABILITIES.every(capability => capabilities.includes(capability)),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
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
  useAgentsAskedAgain(hostId, active);
  useSyncExternalStore(subscribeCreates, createsVersion, createsVersion);
  useEffect(() => retainCreateAccount(account), [account]);

  const managed = useMachinePage(hostId, active), manages = useManagesAgents(hostId, active);
  const repositories = useMemo(() => host ? remoteRepositories(host, rows.filter(row => row.hostId === hostId), projects) : [], [host, hostId, projects, rows]);
  const [picked, setPicked] = useState(() => createPicks(machine.pairing)), { base, choices = {} } = picked;
  const pick = (change: CreatePicks) => { pickForCreate(machine, change); setPicked(createPicks(machine.pairing)); };
  const repository = repositories.find(row => row.repositoryId === picked.repositoryId) ??
    (repositories.length === 1 || !picked.repositoryId ? repositories.find(row => row.agents) ?? repositories[0] : undefined);
  /** They may run no agent here, so Create makes the workspace alone. */
  const empty = !!repository && !repository.agents;
  const branch = base && base.repositoryId === repository?.repositoryId ? base.branch : null;
  const agentIn = (rows: typeof agents) => agentForNewChat(rows?.filter(row => !agentReason(row)) ?? [], picked.agent ?? null);
  const agent = agentIn(agents), [asking, setAsking] = useState(false), [unread, setUnread] = useState<string>();
  useOwnModels();
  const choice = agent ? startChoice(agent, choices[agent.provider] ?? {}) : { modeId: null, modelId: null }, shown = agent && !empty ? shownModel(agent, choice) : undefined;
  const pickModel = (provider: RemoteAgentProvider, change: ModelChange) => pick({ agent: provider, choices: { ...choices, [provider]: withPick(choices[provider] ?? {}, change) } });
  const offered = useMemo(() => offeredAgents(agents ?? []), [agents]);
  const catalog = useMemo(() => offeredCatalog(offered.find(row => row.id === agent?.provider)?.models ?? []), [agent?.provider, offered]);

  const scope = useMemo(() => ({ account, hostId, repositoryId: repository?.repositoryId ?? null }), [account, hostId, repository?.repositoryId]);
  const flow = createFor(scope), text = empty ? "" : createDrafts.get(scope)?.text ?? "";
  const phase = flow?.snapshot().phase, busy = asking || phase === "running" || phase === "done";
  useEffect(() => active ? showCreate(scope) : undefined, [active, scope]);
  const input = useRef<HTMLTextAreaElement>(null);
  const create = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (active) (empty ? create : input).current?.focus(); }, [active, empty, hostId]);

  const chooseRepository = (repositoryId: string) => {
    const next = { ...scope, repositoryId };
    // What is typed goes along, unless something is waiting there already.
    if (text && repositoryId !== scope.repositoryId && !createDrafts.get(next) && repositories.find(row => row.repositoryId === repositoryId)?.agents) {
      createDrafts.set(next, { text });
      createDrafts.delete(scope);
    }
    pick({ repositoryId });
  };
  // Written before a repository was known, here or for another place.
  useEffect(() => {
    if (!scope.repositoryId || empty) return;
    const before = { ...scope, repositoryId: null }, written = createDrafts.get(before);
    if (!written) return;
    if (!createDrafts.get(scope)) createDrafts.set(scope, written);
    createDrafts.delete(before);
  }, [scope, empty]);
  const holding = phase !== undefined && phase !== "failed";
  const trouble = flow && !busy ? createTrouble(flow) : null, held = holding ? trouble : null;
  const noAgent = !held && host?.connected && repository && !empty && !agent && agents ? noAgentReady(agents, name, manages) : undefined;
  /** Why Create does nothing now: the line under the box, and its tooltip. */
  const off = held ? held.message
    : host?.takenOff ? `${name} isn’t added on this Mac any more. Add it again in Settings, Machines.`
    : !host?.connected ? offlineLine(`${name} is offline. Connect it in Settings, Machines.`, host?.paused)
      : !repositories.length ? `No repository on ${name} takes new workspaces from this device.`
        : !repository ? "Choose repository" : noAgent;
  /** What a try came to, until the next one. Create may be pressed again. */
  const said = busy || holding || (off && off !== noAgent) ? undefined : unread ?? (trouble && !(noAgent && trouble.agent) ? trouble.message : undefined);
  const alone = empty ? `You can’t run agents on ${name}. Create opens an empty workspace.` : null;
  // A newer list says more than why the last one didn't come.
  useEffect(() => setUnread(undefined), [agents]);
  /** Its agents anew, also those it couldn't look at a moment ago. */
  const lookAgain = async () => {
    setAsking(true);
    setUnread(undefined);
    const failed = await bridge?.agents(hostId, { refresh: true }).then(() => undefined, (error: unknown) => refusalText(error instanceof RemoteRefusedError ? error.reason : undefined, name));
    await lists?.refresh(hostId);
    setAsking(false);
    setUnread(failed);
  };
  const here = useRef(false);
  useEffect(() => { here.current = active; return () => { here.current = false; }; }, [active]);
  const submit = async (hold: boolean) => {
    if (!active || busy || holding || off || !repository) return;
    setUnread(undefined);
    const made = { scope: { ...scope, repositoryId: repository.repositoryId }, ...(branch && { baseBranch: branch }) };
    if (empty) return startCreate({ ...made, agentId: null, choice: {}, hold: false });
    let starter = agent;
    if (!starter) {
      // Its agents were not read yet, or couldn't be.
      setAsking(true);
      await lists?.refresh(hostId);
      setAsking(false);
      if (!here.current) return;
      const rows = lists?.view(hostId)?.agents;
      starter = agentIn(rows);
      // With a list, the line under the box says that none can.
      if (!starter) return rows ? undefined : setUnread(refusalText(undefined));
    }
    const { provider: agentId } = starter, choice = startChoice(starter, choices[agentId] ?? {});
    // Its workspace is there: another try is only for what is missing in it.
    if (flow?.snapshot().workspaceId) return retryCreate(flow, { agentId, choice, hold });
    if (!remotePromptFits(text)) return void toast.error(TOO_LONG);
    startCreate({ ...made, agentId, choice, hold });
  };
  const cycle = useRef<(() => boolean) | null>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Tab" && event.shiftKey && cycle.current?.()) event.preventDefault();
    if (event.key !== "Enter" || event.shiftKey || event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    void submit(event.altKey);
  };
  const refuseFiles = (event: ClipboardEvent | DragEvent, data: DataTransfer | null) => {
    if (!data?.types.includes("Files")) return;
    event.preventDefault();
    if (event.type !== "dragover") toast.info(REMOTE_UNSUPPORTED_MESSAGE);
  };

  const guarded = !empty && !!agent && permissionModeShowsFrame(agent.provider, currentRemoteMode(agent, choice));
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
                  <DropdownMenuItem key={row.repositoryId} onSelect={() => chooseRepository(row.repositoryId)}>
                    <span className="flex-1 truncate">{row.name}</span>
                    {row.repositoryId === repository?.repositoryId && <Check className="text-fg1" aria-hidden />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            {repository && <BranchPicker key={repository.repositoryId} repository={repository} pairing={machine.pairing} enrolled={rows.some(row => row.key === repository.key && !!row.access)}
              value={branch} active={active} disabled={busy || holding || !host?.connected} onChange={next => pick({ base: next ? { repositoryId: repository.repositoryId, branch: next } : null })} />}
            {picker}
          </div>
          <section aria-label="Workspace prompt">
            <ComposerTray message={said ?? off ?? alone} action={trouble?.action ?? (!noAgent || busy ? undefined : uncheckedAgents(agents!).length ? { label: "Retry", onClick: () => void lookAgain() } : managed && { label: "Open Settings", onClick: managed })}>
              <div className={cn("relative flex w-full min-w-0 flex-col border px-3.5 py-3", COMPOSER_SURFACE_CLS, COMPOSER_SURFACE_RADIUS, guarded && "border-transparent")}
                onDragOver={event => refuseFiles(event, event.dataTransfer)} onDrop={event => refuseFiles(event, event.dataTransfer)} onPaste={event => refuseFiles(event, event.clipboardData)}>
                {guarded && <PlanModeFrame />}
                <PromptInput onSubmit={event => { event.preventDefault(); void submit(false); }}>
                  <Textarea ref={input} appearance="bare" className="max-h-60 min-h-12" rows={2} value={text} aria-label="Prompt" placeholder={empty ? "" : "What do you want to work on?"}
                    disabled={empty} readOnly={busy || holding} onKeyDown={onKeyDown} onChange={event => createDrafts.set(scope, { text: event.target.value })} />
                  <div data-permission-feedback-boundary="" className="flex items-center gap-1 pt-1">
                    <Tooltip label={REMOTE_UNSUPPORTED_MESSAGE}><IconButton type="button" size="standard" label="Add attachment" aria-disabled onClick={NOTHING}><Plus /></IconButton></Tooltip>
                    <AgentModelPicker agents={null} offered={offered} onManageOffered={managed} initialize={catalog}
                      value={shown && agent ? { agentId: agent.provider, agentName: AGENT_PROVIDERS[agent.provider].name, model: shown.model } : null}
                      effort={shown?.effort ?? null} fast={!!shown?.fast} speed={shown?.speed} disabled={empty || busy || holding || !host?.connected || !agents?.length}
                      onOpen={() => void lists?.refresh(hostId)} onCloseFocus={() => input.current?.focus()}
                      onConfigure={(_, changed) => agent && pickModel(agent.provider, configuredModel(choice, changed))}
                      onChange={({ agentId, model }) => {
                        const next = agents?.find(row => row.provider === agentId);
                        if (next) pickModel(next.provider, pickedModel(next, model || null));
                      }} />
                    {!empty && agent && !!agent.permissionModes?.length && (
                      <PermissionToggle agentId={agent.provider} model={choice.modelId} availableModes={shownModes(agent, choice.modelId)} currentModeId={currentRemoteMode(agent, choice)}
                        disabled={busy || holding || !host?.connected} cycleRef={cycle}
                        onSelectMode={modeId => pick({ choices: { ...choices, [agent.provider]: { ...choices[agent.provider], modeId } } })} />
                    )}
                    <Tooltip label={said ?? off ?? alone ?? "Create without sending"} shortcut={said || off || alone ? undefined : "⌥↵"}>
                      <Button ref={create} variant="primary" type="submit" className="ml-auto h-7 gap-1.5" loading={busy} aria-disabled={!!off || undefined}><span>Create</span><CornerDownLeft className="size-3" /></Button>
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
