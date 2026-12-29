import { createDraftTarget, editedCreateDraft, useCreateBusy } from "../../state/create-draft-target";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import { REMOTE_AGENT_CAPABILITIES, type RemoteAgentProvider } from "@zeros/protocol/remote-agents";
import { chatSpeed } from "@zeros/protocol/codex-service-tiers";
import type { GithubIssue } from "@zeros/protocol/github-issues";
import { type RemoteChatChoice, withPick } from "../../platform/bridge/remote-chat-queues";
import { activeRemoteHostBridge, type RemoteHostView } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { useComposerEditor, type ComposerEditorApi } from "../../features/agent/composer-editor";
import { beginningOf, useComputerSources } from "../../features/remote-hosts/computer-sources";
import { agentReason, configuredModel, currentRemoteMode, type ModelChange, noAgentReady, offeredAgents, offeredCatalog, pickedModel, shownModel, shownModes, uncheckedAgents, useAgentsAskedAgain, useOwnModels } from "../../features/remote-hosts/offered-agents";
import { useRemoteCommandFilter } from "../../features/remote-hosts/use-remote-chat-agent";
import { remoteBox } from "../../features/remote-hosts/letters-only";
import { agentForNewChat, startChoice } from "../../features/remote-hosts/new-remote-chat";
import { offlineLine, refusalText, TOO_LONG } from "../../features/remote-hosts/remote-chat-words";
import { remotePromptFits } from "../../features/remote-hosts/remote-create";
import { createDrafts, type KeptChoice, remoteDraftKey, type RemoteCreateDraft, type RemoteDraftScope } from "../../features/remote-hosts/remote-create-drafts";
import { createContent, filesAreReady, keptFiles } from "../../features/remote-hosts/remote-create-files";
import {
  createFor, createPicks, createsVersion, createTrouble, pickForCreate, retainCreateAccount, retryCreate, showCreate, startCreate, subscribeCreates, type CreatePicks,
} from "../../features/remote-hosts/remote-create-here";
import { useMachinePage, useManagesAgents } from "../../features/remote-hosts/use-machine-page";
import type { RemoteMachine } from "../../features/remote-hosts/remote-workspaces-sync";
import { useAwayForUpdate } from "../../features/remote-hosts/updating-computers";
import { useFilesAnswer } from "../../features/remote-hosts/use-takes-files";
import { useSettingsEscape } from "../../features/settings/settings-escape";
import { useOpenGithubSettings } from "../../features/settings/use-open-github-settings";
import { useLatestCallback } from "../../shared/lib/use-latest-callback";
import { toast } from "../../shared/ui/primitives/elements";
import { repositoryOriginKey } from "../../state/project-identity";
import type { Project } from "../../state/projects-store";
import { goBackInShellHistory } from "../shell-tabs-actions";
import type { AgentModelSelection } from "./agent-model-picker";
import { attachIssue } from "./create-issue";
import { useCreateOpenFocus } from "./create-open-focus";
import { consumeCreateFromSourceRequest, useCreateFromSourceRequest } from "./create-source-request";
import type { DispatcherBase } from "./dispatcher-source";
import { useCreateAttachmentPreview } from "./use-create-attachment-preview";

const NOTHING = () => {};
const NO_COMMANDS: never[] = [];
const EMPTY: RemoteCreateDraft = { text: "" };
const mark = ({ text, files = [] }: RemoteCreateDraft) => JSON.stringify([text, files.map(file => file.attachmentId)]);
const written = (typed: ReturnType<ComposerEditorApi["serialize"]>): RemoteCreateDraft =>
  typed ? { text: typed.isEmpty ? "" : typed.displayText, files: keptFiles(typed.attachments) } : EMPTY;
const choiceOf = (agent: RemoteAgentProvider, { modelId = null, effort, speed }: Partial<RemoteChatChoice>): KeptChoice => ({ agent, modelId, ...(effort && { effort }), ...(speed && { speed }) });
const NO_ROWS: ReturnType<NonNullable<ReturnType<typeof activeRemoteHostBridge>>["rows"]["view"]> = [];

export interface RemoteRepository {
  repositoryId: string; name: string; /** This person's own project of the same repository. */ project?: Project;
  /** This person may run agents in it. */ agents: boolean; /** A workspace that can answer for its branches. */ key?: string;
}

/** The repositories this device may create in, named as this person's own project where the computer's owner named its GitHub repository. */
export function remoteRepositories(host: Pick<RemoteHostView, "grant" | "repositoryLabels">, rows: readonly { key: string; github: string | null; repository: { repositoryId: string; name: string } }[],
  projects: readonly Project[]): RemoteRepository[] {
  return Object.entries(host.grant.repositories).filter(([, capabilities]) => capabilities.includes("create-workspace")).map(([repositoryId, capabilities]) => {
    const row = rows.find(entry => entry.repository.repositoryId === repositoryId), origin = row?.github && repositoryOriginKey(row.github);
    const project = origin ? projects.find(entry => repositoryOriginKey(entry.originUrl) === origin) : undefined;
    return {
      repositoryId, name: project?.name ?? row?.repository.name ?? host.repositoryLabels[repositoryId] ?? repositoryId, ...(project && { project }), ...(row && { key: row.key }),
      agents: REMOTE_AGENT_CAPABILITIES.every(capability => capabilities.includes(capability)),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/** What Create for another computer shows and does. Its page draws it with the parts of This Mac's and Cloud's. */
export function useComputerCreate({ account, machine, active, projects }: { account: string; machine: RemoteMachine; active: boolean; projects: readonly Project[] }) {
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
  const [, redraw] = useState(0), picked = createPicks(machine.pairing), { choices = {} } = picked;
  const pick = (change: CreatePicks) => { pickForCreate(machine, change); redraw(times => times + 1); };
  const [resume] = useState(() => {
    const target = createDraftTarget(account);
    return target?.placement === "remote" && target.hostId === hostId ? target.project : null;
  });
  const requested = picked.repositoryId ?? resume;
  const repository = repositories.find(row => row.repositoryId === requested) ??
    (repositories.length === 1 || !requested ? repositories.find(row => row.agents) ?? repositories[0] : undefined);
  /** They may run no agent here, so Create makes the workspace alone. */
  const empty = !!repository && !repository.agents;
  const sources = useComputerSources({ account, hostId, name, pairing: machine.pairing, active: active && !!host?.connected, repository: repository && {
    ...repository, enrolled: rows.some(row => row.key === repository.key && !!row.access) } });
  // One of GitHub's says nothing where only the computer's own branches are offered.
  const base = picked.base?.repositoryId === repository?.repositoryId && (sources.waiting || sources.source === "github" || picked.base?.base.source !== "github") ? picked.base?.base ?? null : null;
  /** A new branch from one of the computer's own merges into that one: it takes no other. */
  const merges = sources.source === "github" && base?.source !== "remote";
  const target = merges && picked.target?.repositoryId === repository?.repositoryId ? picked.target?.branch ?? null : null;
  const begins = beginningOf(base, target, sources.defaultBranch);
  const pickBase = (next: DispatcherBase | null) => pick({ base: next && repository ? { repositoryId: repository.repositoryId, base: next } : null });
  const pickTarget = (next: string | null) => pick({ target: next && repository ? { repositoryId: repository.repositoryId, branch: next } : null });
  const [last, setLast] = useState<RemoteDraftScope | null>(requested ? { account, hostId, repositoryId: requested } : null);
  /** The box's repository isn't offered any more, and words for it stand there. */
  const gone = last?.repositoryId && last.account === account && last.hostId === hostId && createDrafts.get(last) && !repositories.some(row => row.repositoryId === last.repositoryId) ? last : null;
  const goneFlow = gone && createFor(gone)?.snapshot().phase;
  /** Offline its list may be an old one, and a message on its way belongs to its own repository. */
  // While choosing a replacement, the unassigned slot may itself hold another text.
  const waits = !!gone && (!host?.connected || (!!goneFlow && goneFlow !== "failed") ||
    (!repository && !!createDrafts.get({ ...gone, repositoryId: null })));
  const shownId = waits ? gone.repositoryId : repository?.repositoryId ?? null;
  const scope = useMemo(() => ({ account, hostId, repositoryId: shownId }), [account, hostId, shownId]);
  const saved = !empty && createDrafts.get(scope) || EMPTY, { text } = saved;
  /** A text brings its own model, while its computer still has it. */
  const keptIn = (rows: typeof agents): KeptChoice | undefined => {
    const { choice } = saved, row = choice && rows?.find(row => row.provider === choice.agent);
    return row && !agentReason(row) && (choice.modelId === null || !row.models || row.models.some(({ id }) => id === choice.modelId)) ? choice : undefined;
  };
  const agentIn = (rows: typeof agents) => agentForNewChat(rows?.filter(row => !agentReason(row)) ?? [], keptIn(rows)?.agent ?? picked.agent ?? null);
  const picksIn = (rows: typeof agents, provider: RemoteAgentProvider) => {
    const kept = keptIn(rows), picks = choices[provider] ?? {};
    if (kept?.agent !== provider) return picks;
    const { agent: _, speed, ...model } = kept;
    return withPick(picks, { ...model, speed: chatSpeed(speed) });
  };
  const agent = agentIn(agents), [asking, setAsking] = useState(false), [unread, setUnread] = useState<string>();
  useOwnModels();
  const choice = agent ? startChoice(agent, picksIn(agents, agent.provider)) : { modeId: null, modelId: null }, shown = agent && !empty ? shownModel(agent, choice) : undefined;
  const pickModel = (provider: RemoteAgentProvider, change: ModelChange) => {
    const next = withPick(choices[provider] ?? {}, change);
    if (saved !== EMPTY) createDrafts.set(scope, { ...saved, choice: choiceOf(provider, next) });
    pick({ agent: provider, choices: { ...choices, [provider]: next } });
  };
  const offered = useMemo(() => offeredAgents(agents ?? []), [agents]);
  const catalog = useMemo(() => offeredCatalog(offered.find(row => row.id === agent?.provider)?.models ?? []), [agent?.provider, offered]);

  const answer = useFilesAnswer(bridge, hostId, active && !!host?.connected), takesFiles = answer ?? bridge?.takesFiles(hostId) ?? false;
  const flow = createFor(scope);
  /** What the box shows. Files that their computer doesn't take stay out of it. */
  const draft = takesFiles ? saved : { text }, drafted = mark(draft);
  const preview = useCreateAttachmentPreview(active, remoteDraftKey(scope));
  useSettingsEscape(active, () => { if (!preview.close()) goBackInShellHistory(); });
  const phase = flow?.snapshot().phase, busy = asking || phase === "running" || phase === "done";
  useCreateBusy(active && busy);
  useEffect(() => active ? showCreate(scope) : undefined, [active, scope]);
  const cycle = useRef<(() => boolean) | null>(null), submitRef = useRef<(hold: boolean) => void>(NOTHING);
  const openGithubSettings = useOpenGithubSettings();
  const offersCommand = useRemoteCommandFilter(agent?.provider ?? "");
  const composer = useComposerEditor({
    agentId: agent?.provider ?? null, agentName: null, agentSupportsImage: false, modelId: null, cwd: null, originUrl: null, availableCommands: NO_COMMANDS, offersCommand,
    attachmentImagesActive: active, sourceFilesOpen: false, suggestionPlacement: "caret", ...remoteBox(takesFiles, true, "create"), stageIntoContextGraph: false, forComputer: true, portableAttachmentSources: true,
    onOpenAttachment: preview.open,
    placeholder: "What do you want to work on?",
    onSubmit: () => submitRef.current(false),
    onAltEnter: () => { submitRef.current(true); return true; },
    onShiftTab: () => cycle.current?.() ?? false,
    onChange: () => {
      const typed = serialize();
      if (!typed) return;
      const now = written(typed);
      if (mark(now) !== drafted) {
        createDrafts.set(scope, { text: now.text, files: takesFiles ? now.files : saved.files,
          choice: saved.choice ?? (picked.agent && choiceOf(picked.agent, choices[picked.agent] ?? {})) });
        if (createDrafts.get(scope)) editedCreateDraft(remoteDraftKey(scope));
      }
      preview.changed(typed.attachments);
    },
    initialContent: useRef(createContent(draft)).current,
  });
  const { editor, serialize, setContent } = composer;
  // Another repository has a message of its own, and Create empties the box.
  const show = useLatestCallback(() => { if (editor && mark(written(serialize())) !== drafted) setContent(createContent(draft)); });
  useLayoutEffect(show, [drafted, editor, show]);
  const openFocus = useCreateOpenFocus(), { take } = openFocus, create = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!active || !empty) return;
    take();
    create.current?.focus();
  }, [active, empty, take]);

  const chooseRepository = (repositoryId: string) => {
    const next = { ...scope, repositoryId };
    if (waits) {
      createDrafts.moveInto(gone, next);
      setLast(next);
    }
    // What is typed goes along, unless something is waiting there already.
    else if (saved !== EMPTY && repositoryId !== scope.repositoryId && !createDrafts.get(next) && repositories.find(row => row.repositoryId === repositoryId)?.agents)
      createDrafts.moveInto(scope, next);
    pick({ repositoryId });
  };
  // Move the visible text first. Unassigned and other removed drafts
  // wait for an empty box, one at a time.
  useLayoutEffect(() => {
    if (waits || empty || busy) return;
    if (gone) createDrafts.moveInto(gone, scope);
    else if (!createDrafts.get(scope)) {
      const pending = { ...scope, repositoryId: null };
      if (!createDrafts.moveInto(pending, scope) && active && host?.connected) {
        const next = createDrafts.projects(scope).find(from =>
          !repositories.some(row => row.repositoryId === from.repositoryId) && !createFor(from));
        if (next) createDrafts.moveInto(next, scope);
      }
    }
    setLast(scope);
  }, [active, busy, empty, gone, host?.connected, repositories, saved, scope, waits]);
  const holding = phase !== undefined && phase !== "failed";
  const updating = useAwayForUpdate(hostId);
  const trouble = flow && !busy ? createTrouble(flow) : null, held = holding ? trouble : null;
  const noAgent = !held && host?.connected && repository && !empty && !agent && agents ? noAgentReady(agents, name, manages) : undefined;
  /** Why Create does nothing now: the line under the box, and its tooltip. */
  const off = held ? held.message
    : host?.takenOff ? `${name} isn’t added on this Mac any more. Add it again in Settings, Machines.`
    : !host?.connected ? offlineLine(updating ? `${name} is updating. You can create here again in a moment.` : `${name} is offline. Connect it in Settings, Machines.`, host?.paused)
      : !repositories.length ? `No repository on ${name} takes new workspaces from this device.`
        : !repository ? "Choose project" : !begins ? "Choose what it merges into." : noAgent;
  /** What a try came to, until the next one. Create may be pressed again. */
  const said = busy || holding || (off && off !== noAgent) ? undefined : unread ?? (trouble && !(noAgent && trouble.agent) ? trouble.message : undefined);
  const alone = empty ? `You can’t run agents on ${name}. Create opens an empty workspace.` : null;
  const behind = answer === false && saved.files ? `${name} takes no files yet, so yours stayed on this Mac.` : null;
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
    if (!active || busy || holding || off || !repository || !begins) return;
    setUnread(undefined);
    const made = { scope: { ...scope, repositoryId: repository.repositoryId }, begins };
    if (empty) return startCreate({ ...made, agentId: null, choice: {}, hold: false });
    if (!remotePromptFits(text)) return void toast.error(TOO_LONG);
    // One that is too large stands in the box, but not in the draft.
    const attachments = () => serialize()?.attachments ?? [];
    if (attachments().length || composer.hasPendingAttachmentReads()) {
      setAsking(true);
      while (composer.hasPendingAttachmentReads()) await composer.waitForAttachmentReads();
      const ready = await filesAreReady(attachments());
      setAsking(false);
      if (!ready || !here.current) return;
    }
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
    const { provider: agentId } = starter, choice = startChoice(starter, picksIn(lists?.view(hostId)?.agents ?? agents, agentId));
    // Its workspace is there: another try is only for what is missing in it.
    if (flow?.snapshot().workspaceId) return retryCreate(flow, { agentId, choice, hold });
    startCreate({ ...made, agentId, choice, hold });
  };
  submitRef.current = hold => void submit(hold);

  // ⇧⌘N and "Create from…" open the menu of the place that is shown.
  const request = useCreateFromSourceRequest(), [menuOpen, setMenuOpen] = useState(false), [sourceRequest, setSourceRequest] = useState<number | null>(null);
  const still = busy || holding;
  useEffect(() => {
    // One for a repository on this Mac or in Cloud brings its own page.
    if (!active || !request || request.projectId !== null) return;
    consumeCreateFromSourceRequest(request.id);
    if (still || !host?.connected) return;
    if (repository) setSourceRequest(request.id);
    else setMenuOpen(repositories.length > 0);
  }, [active, host?.connected, repositories.length, repository, request, still]);

  return {
    composer, preview, openFocus, still,
    project: { rows: repositories, selected: repository, open: menuOpen && active && !still, onOpenChange: setMenuOpen, disabled: still || !repositories.length, onSelect: chooseRepository },
    source: { ...sources, value: base, disabled: still || !host?.connected, onChange: pickBase, request: sourceRequest, onRequestHandled: () => setSourceRequest(null),
      issueActions: takesFiles && !empty ? { onPick: (issue: GithubIssue) => attachIssue(composer, issue), onOpenSettings: openGithubSettings } : undefined },
    target: merges ? { value: target, onChange: pickTarget } : null,
    tray: {
      message: said ?? off ?? alone ?? behind,
      action: trouble?.action ?? (!noAgent || busy ? undefined : uncheckedAgents(agents!).length ? { label: "Retry", onClick: () => void lookAgain() } : managed && { label: "Open Settings", onClick: managed }),
    },
    writable: !empty, attach: takesFiles && !empty ? { label: "Add attachment", disabled: busy || !active } : undefined,
    model: {
      offered, managed, catalog, shown, agent: agent && { id: agent.provider, name: AGENT_PROVIDERS[agent.provider].name }, disabled: empty || still || !host?.connected || !agents?.length,
      onOpen: () => void lists?.refresh(hostId),
      onConfigure: (changed: Parameters<typeof configuredModel>[1]) => { if (agent) pickModel(agent.provider, configuredModel(choice, changed)); },
      onChange: ({ agentId, model }: AgentModelSelection) => {
        const next = agents?.find(row => row.provider === agentId);
        if (next) pickModel(next.provider, pickedModel(next, model || null));
      },
    },
    mode: !empty && agent && agent.permissionModes?.length ? {
      agentId: agent.provider, model: choice.modelId, available: shownModes(agent, choice.modelId), current: currentRemoteMode(agent, choice), disabled: still || !host?.connected, cycle,
      onSelect: (modeId: string) => pick({ choices: { ...choices, [agent.provider]: { ...choices[agent.provider], modeId } } }),
    } : null,
    create: { onCreate: () => void submit(false), busy, off: off && (said ?? off) || undefined, hint: said ?? alone ?? undefined, buttonRef: create },
  };
}
