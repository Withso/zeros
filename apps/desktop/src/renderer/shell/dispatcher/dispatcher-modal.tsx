import { createDraftTarget, createNoteOwner, onWorkspaceCreated, useCreateBusy, useCreateOpening } from "../../state/create-draft-target";
import { useOrganizationProjects } from "../../state/use-organization-projects";
// Create owns a draft before either a Local checkout or a cloud VM exists.
// Project/source select its destination; attachment previews use app storage.

import { useCreateOpenFocus } from "./create-open-focus";
import { useSettingsEscape } from "../../features/settings/settings-escape";
import { goBackInShellHistory } from "../shell-tabs-actions";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Cloud, Laptop } from "lucide-react";
import type { GithubIssue } from "@zeros/protocol/github-issues";

import { toast } from "../../shared/ui/primitives/elements";
import { Tabs, TabsList, TabsTrigger } from "../../shared/ui/primitives/tabs";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { ComposerTray } from "../../features/agent/composer-tray";
import { isFeatureEnabled } from "../../config/release-channel";
import { requestProviderSettings, requestUserSettingsSection } from "../../features/settings/settings-navigation";
import { useOpenGithubSettings } from "../../features/settings/use-open-github-settings";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { machineShownHere } from "../../features/remote-hosts/machine-owner";
import { createDrafts } from "../../features/remote-hosts/remote-create-drafts";
import { copyForComputer } from "../../features/remote-hosts/remote-create-files";
import { lastCreateMachine, machineOwner, pickForCreate, rememberCreateMachine } from "../../features/remote-hosts/remote-create-here";
import { remoteMachines, useRemoteMachines, type RemoteMachine } from "../../features/remote-hosts/remote-workspaces-sync";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { useMyUserId } from "../../platform/team-sharing-state";
import { CreateComputerPage } from "./create-computer-page";
import { RunOnMenu } from "./run-on-menu";
import { setCreateModelChoice } from "./create-model-choice";
import { cloudDraftProjectOf, useCloudDraftProject } from "./use-cloud-draft-project";
import { createPlacementFromValue, rememberCreatePlacement, resolveCreatePlacement, useSavedCreatePlacement, type CreatePlacement } from "./create-placement";
import { connectCloudAgentMessage, createTrayState, gitSetupNotice } from "./create-tray";
import { recordCloudProjectAccess } from "./cloud-project-access";

import {
  notifyWorkspacesChanged,
  peekWorkspacesFor,
  reloadWorkspacesFor,
  watchTimedOutWorkspaceCreate,
} from "../../state/use-projects";
import {
  beginPendingCreate,
  clearWorkspaceSettling,
  finishPendingCreate,
  markWorkspaceSettling,
} from "../../state/pending-workspaces";
import { pendingWorkspaceIdentity } from "../../shared/lib/workspace-name";
import { rememberPublishOffer, takePublishOffer, type Project } from "../../state/projects-store";
import { findProjectForFolder } from "../../state/workspace-resolution";
import {
  useWorkspaceDispatch,
  useChats,
  useActiveChatId,
  useWorkspaceStore,
} from "../../state/store";
import { persistDraftsNow } from "../../state/persist-composer-drafts";
import type { ChatThread } from "../../state/store";
import { cloudDispatcherPayload, createDispatcherChat } from "./dispatcher-chat";
import { useCloudCreate } from "./cloud-create";
import { cloudCreateRequest } from "./cloud-create-request";
import { cloudCreateFailureToastId, getCloudCreateRecovery, registerVisibleCreateDraft, visibleCreateDraftKey, rejectedCloudCreateInput, showCloudCreateFailure, watchCloudCreateOutcome } from "./cloud-create-outcome";
import { ControlPlaneError } from "../../features/team/control-plane";
import { CloudComputerRepositoryPicker } from "./cloud-computer-repository-picker";
import { LocalProjectPicker } from "./local-project-picker";
import { useGithubLevels } from "../../features/settings/cloud-github-levels";
import { CloudComputerSourcePicker, CloudCreateTarget, computerBranchBase, computerSourceReadKey, warmComputerSources } from "./cloud-computer-source";
import { CloudProjectPicker, CloudProjectRepositoriesMenu } from "./cloud-project-picker";
import { AddRepositoriesDialog, NewProjectDialog } from "../../features/settings/cloud-project-page";
import { patchCloudProject } from "../../features/settings/cloud-github-levels";
import { projectRepositoryInputs, updateCloudProject } from "../../platform/cloud-github-levels";
import type { DispatcherBase } from "./dispatcher-source";
import { CloudComputerV2CreateNotice } from "../../features/settings/cloud-computer-v2-create-gate";
import { createCloudWorkspaceWithPending } from "../../state/cloud-workspace-create";
import { cloudProjectForFolder, cloudWorkspaceDocument } from "../../state/cloud-workspace-catalog";
import { placeNewWorkspace } from "../../state/sidebar-section-actions";
import { forgetSectionWorkspaces } from "../../state/sidebar-sections";
import { cloudWorkspaceKey, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { spawnPreparedDefaultChat } from "../../state/spawn-default-chat";
import { prepareProjectFolder } from "../project-folder-setup";
import { createPreparedWorkspace } from "../create-prepared-workspace";
import { offerGithubPublish, useOptionalAddProject, type AddProjectOptions } from "../add-project-provider";
import {
  hasConfirmedAgents,
  loadAgents,
  useAgentsSnapshot,
} from "../../features/agent/agents-cache";
import { useBridgeStatus } from "../../platform/bridge/use-bridge";
import { dbDeleteUnusedChat } from "../../features/agent/agent-history-client";
import { discardQueuedContextGraphWrites } from "../../features/agent/composer-editor/context-graph-staging";
import { useAgentSessions } from "../../features/agent/sessions-hooks";
import {
  workspacePrepareCreate,
  isGitErrorShape,
  isWorkspaceOpStillRunning,
} from "../../platform/git";
import {
  DispatcherComposer,
  type DispatcherComposerConfiguration,
  type DispatcherCreatePayload,
} from "./dispatcher-composer";
import {
  CreateFromSource,
  LocalCreateTarget,
  warmCreateSourceProject,
} from "./create-from-source";
import {
  localSourceForCloud,
  sourceForProject,
  type DispatcherSourceSelection,
} from "./dispatcher-source";
import {
  consumeCreateFromSourceRequest,
  requestCreateFromSource,
  resolveCreateFromSourceRequest,
  useCreateFromSourceRequest,
} from "./create-source-request";
import {
  consumeCreateLinkRequest,
  resolveCreateLinkRequest,
  useCreateLinkRequest,
} from "./create-link-request";
import { useLatestCallback } from "../../shared/lib/use-latest-callback";
import {
  getActiveCloudOrganizationIdSnapshot,
  getActiveOrganizationIdSnapshot,
  getActiveOrganizationSnapshot,
  getOrganizationStoreGeneration,
  useActiveOrganization,
  useTeams,
} from "../../features/team/team-store";
import { canCreateWorkspaceIn, localWorkShowsEverywhere, localWorkspaceOwner } from "../../features/team/organization-capabilities";
import { cloudOrganizationFor } from "../../features/team/cloud-owner";
import { AuthContext } from "../../features/auth/auth-context";
import { CloudWorkspacePausedNotice, useOrganizationCloudPaused } from "../../features/team/cloud-workspace-pause";
import { CreatePage } from "./create-page";
import { restoreCreateSection, settleCreateSection, useCreateSection } from "./create-section";
import { CreateSectionPicker } from "./create-section-picker";
import { CreateStartBanners } from "./create-start-banners";
import { useNativeRuntime } from "../../platform/runtime";
import { CONTROL_PLANE_URL } from "../../features/team/control-plane";
import { createComposerDraftKey, createComposerDraftOwner, createComposerDrafts, parseCreateComposerDraftKey, type CreateComposerDraft, type CreateDraftScope } from "../../state/create-composer-drafts";
import { useCreateAttachmentPreview } from "./use-create-attachment-preview";
import { beginCloudCreate, cloudCreateChoices, cloudCreatePending, cloudCreateSection, endCloudCreate, keepCloudCreateChoices, useCloudCreatePending } from "../../state/cloud-create-requests";
import { cloudCreateConfiguration, missingCloudAgent, useCloudCreateAgents } from "./cloud-create-agents";

interface DispatcherPageProps {
  /** Retained Home surfaces stay mounted. Gate effects and selection resets to
   * the visible Create route so hidden pages remain inert. */
  active: boolean;
  /** Repository context supplied by the app sidebar, when available. */
  initialProjectId?: string | null;
  /** Shared add-project flows (from AddProjectProvider) inside the project picker. */
  onOpenProject: (options?: AddProjectOptions) => void;
  onOpenGithubProject: (options?: AddProjectOptions) => void;
  onQuickStart: (options?: AddProjectOptions) => void;
}

/** Resolve the project to pre-select: the one the active chat lives in (so
 *  "+ Create" while working in repo X targets X), else the first project. */
function resolveInitialProjectId(
  projects: Project[],
  chats: ChatThread[],
  activeChatId: string | null,
): string | null {
  const remembered = createComposerDrafts.selectedProject("local", "local");
  const saved = projects.find(project => project.repoRoot === remembered);
  if (saved) return saved.id;
  if (activeChatId) {
    const folder = chats.find((c) => c.id === activeChatId)?.folder;
    if (folder) {
      const owner = findProjectForFolder(folder, projects);
      if (owner) return owner.id;
    }
  }
  return projects[0]?.id ?? null;
}

const subscribeDrafts = (listener: () => void) => createComposerDrafts.subscribe(listener);

export function DispatcherPage(props: DispatcherPageProps) {
  const opening = useCreateOpening();
  return <CreateOpening key={opening} {...props} />;
}

function CreateOpening(props: DispatcherPageProps) {
  const paused = useOrganizationCloudPaused();
  const { active, initialProjectId } = props;
  const machines = useRemoteMachines(), account = useMyUserId(), { projects } = useOrganizationProjects();
  useActiveOrganization();
  const [openedFor] = useState(createNoteOwner);
  // From a workspace on another computer, Create starts there, with its repository.
  const there = () => {
    const target = initialProjectId ? parseRemoteWorkspaceKey(initialProjectId) : null, machine = target && remoteMachines().find(row => row.hostId === target.hostId);
    if (!machine) return null;
    const repositoryId = activeRemoteHostBridge()?.rows.view().find(row => row.key === initialProjectId)?.repository.repositoryId;
    if (repositoryId) pickForCreate(machine, { repositoryId });
    return machine.pairing;
  };
  // Only the opening chooses a draft. Typing or changing a project in the
  // open page must never route the person back to the initial choice.
  const [resume, setResume] = useState(() => !initialProjectId ? createDraftTarget(account) : null);
  const [pairing, setPairing] = useState(() => {
    if (initialProjectId) return there();
    if (resume?.placement === "remote") {
      const machine = machines.find(row => row.hostId === resume.hostId);
      if (machine && resume.project) pickForCreate(machine, { repositoryId: resume.project });
      return machine?.pairing ?? null;
    }
    return resume ? null : lastCreateMachine();
  });
  const dispatch = useWorkspaceDispatch();
  const choose = (next: string | null) => {
    setResume(null);
    rememberCreateMachine(next);
    setPairing(next);
    // Create comes back to the computer, not to the repository it was opened from.
    if (next && initialProjectId) dispatch({ type: "OPEN_CREATE_PAGE", projectId: null });
  };
  // A repository chosen in the sidebar is on this Mac or in Cloud.
  const routed = useRef<string | null | undefined>(null);
  useLayoutEffect(() => {
    if (initialProjectId && routed.current !== initialProjectId) {
      setResume(null);
      const next = there();
      rememberCreateMachine(next);
      setPairing(next);
      if (next) dispatch({ type: "OPEN_CREATE_PAGE", projectId: null });
    }
    routed.current = initialProjectId;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once for each place it is opened from
  }, [initialProjectId]);
  if (paused) return <main className="p-8"><CloudWorkspacePausedNotice /></main>;
  const machine = machines.find(row => row.pairing === pairing), owner = machine && machineOwner(machine);
  if (machine && account && (owner === undefined || machineShownHere(owner))) return (
    <CreateComputerPage key={machine.pairing} account={account} machine={machine} active={active} projects={projects}
      picker={<RunOnMenu machines={machines} value={machine} disabled={!active} onMachine={next => choose(next.pairing)}
        onPlacement={placement => { rememberCreatePlacement(placement); choose(null); }} />} />
  );
  const here = !initialProjectId && openedFor === createNoteOwner() && resume?.placement !== "remote" ? resume : null;
  return <ActiveDispatcherPage {...props} resume={here} onChoosePlacement={() => setResume(null)} onRunOnMachine={(next, written) => {
    // A copy. What was written stays where it was.
    const scope = { account: account ?? "", hostId: next.hostId, repositoryId: null };
    if (written && !createDrafts.get(scope)) createDrafts.set(scope, copyForComputer(written));
    choose(next.pairing);
  }} />;
}

/** Where "Manage repositories" leads: the Cloud Computer before connection levels; the
 * organization's Connections page for every member of a multi-person organization (a
 * default one included); otherwise Integrations, which holds both groups. */
export function githubManageSection(leveled: boolean, connections: { solo: boolean } | null | undefined) {
  if (!leveled) return "cloud-computer" as const;
  return connections && !connections.solo ? "org-github" as const : "integrations" as const;
}

function ActiveDispatcherPage({
  active,
  resume,
  onChoosePlacement,
  initialProjectId,
  onRunOnMachine,
  onOpenProject,
  onOpenGithubProject,
  onQuickStart,
}: DispatcherPageProps & { resume: CreateDraftScope | null; onChoosePlacement(): void; onRunOnMachine(machine: RemoteMachine, written: CreateComposerDraft | undefined): void }) {
  const { projects: ownerProjects } = useOrganizationProjects();
  // unified-workspaces lists cloud repositories under an organization too; the
  // This Mac side shows local projects only.
  const unified = localWorkShowsEverywhere();
  const localProjects = useMemo(
    () => ownerProjects.filter(project => !isCloudWorkspace(project.repoRoot)),
    [ownerProjects],
  );
  const projects = unified ? localProjects : ownerProjects;
  const agents = useAgentsSnapshot();
  const sessions = useAgentSessions();
  const dispatch = useWorkspaceDispatch();
  const chats = useChats();
  const activeChatId = useActiveChatId();
  const nativeRuntime = useNativeRuntime();

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    () => projects.find(project => project.id === initialProjectId)?.id ??
      (resume?.placement === "local" ? projects.find(project => project.repoRoot === resume.project)?.id : null) ??
      resolveInitialProjectId(projects, chats, activeChatId),
  );
  // ⇧⌘N without a repository opens the repository menu; the pick then opens
  // its source picker.
  const sourceAfterRepository = useRef(false);
  const followRepositoryWithSource = (projectId: string | null = null) => {
    if (!sourceAfterRepository.current) return;
    sourceAfterRepository.current = false;
    requestCreateFromSource(projectId);
  };
  const selectProject = (projectId: string, repoRoot?: string) => {
    if (repoRoot) carryEditedDraft(repoRoot);
    setSelectedProjectId(projectId);
    followRepositoryWithSource(projectId);
    dispatch({ type: "OPEN_CREATE_PAGE", projectId });
  };
  const selectAddedProject = (project: Project) => selectProject(project.id, project.repoRoot);
  const [sourceSelection, setSourceSelection] =
    useState<DispatcherSourceSelection | null>(null);
  const [computerSource, setComputerSource] = useState<{ owner: string; base: DispatcherBase } | null>(null);
  // "Merge into", kept for the repository (Local project or cloud source owner) it was chosen for.
  const [targetChoice, setTargetChoice] = useState<{ owner: string; branch: string; ref: string | null } | null>(null);
  const [cloudTargetChoice, setCloudTargetChoice] = useState<{ owner: string; branch: string } | null>(null);
  const [computerCreateNotice, setComputerCreateNotice] = useState<{ owner: string; message: string } | null>(null);
  const [projectMenuOpen, setProjectMenuOpenState] = useState(false);
  const setProjectMenuOpen = useCallback((open: boolean) => {
    if (!open) sourceAfterRepository.current = false;
    setProjectMenuOpenState(open);
  }, []);
  // Projects: New project and Add repositories, opened from Create.
  const [projectDialog, setProjectDialog] = useState<"new" | "add" | null>(null);
  const [composerConfiguration, setComposerConfiguration] = useState<DispatcherComposerConfiguration>();
  const [busy, setBusy] = useState(false);
  useCreateBusy(active && busy);
  // The page mounts each time Create opens; its prompt takes focus once.
  const openFocus = useCreateOpenFocus();
  const createInFlight = useRef(false);
  const openingRevision = useRef(createComposerDrafts.latestRevision);
  const wasActiveRef = useRef(false);
  const lastInitialProjectIdRef = useRef<string | null | undefined>(undefined);

  // Warm the agent registry each time the page becomes active (route through
  // loadAgents — a raw sessions.listAgents() round-trips the engine but never
  // fills the agents-cache snapshot this page renders from, so on a cold
  // cache the model pill would sit in "loading" forever). Gated on a
  // connected bridge like settings-page; the status flip re-runs it.
  const bridgeStatus = useBridgeStatus();
  useEffect(() => {
    if (!active || bridgeStatus !== "connected") return;
    void loadAgents((force) => sessions.listAgents(force)).catch(() => {});
    // `sessions` identity churns with provider state; the ref-free read here
    // is safe because the effect only fires on open/connect edges.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, bridgeStatus]);

  // Pick the requested repository before paint whenever Create becomes active
  // or the top-bar retargets the already-open page. A removed project falls
  // through to the retained valid choice, active-chat owner, then first repo.
  useLayoutEffect(() => {
    const honorRouteTarget =
      active &&
      (!wasActiveRef.current ||
        lastInitialProjectIdRef.current !== initialProjectId);
    // A Local menu pick also publishes a route, with its project already selected.
    if (honorRouteTarget && (!wasActiveRef.current || (initialProjectId && initialProjectId !== selectedProjectId))) {
      openingRevision.current = createComposerDrafts.latestRevision;
    }
    wasActiveRef.current = active;
    lastInitialProjectIdRef.current = initialProjectId;
    if (!active) return;
    setSelectedProjectId((prev) =>
      honorRouteTarget &&
      initialProjectId &&
      projects.some((p) => p.id === initialProjectId)
        ? initialProjectId
        : prev && projects.some((p) => p.id === prev)
          ? prev
          : resolveInitialProjectId(projects, chats, activeChatId),
    );
  }, [active, activeChatId, chats, initialProjectId, projects, selectedProjectId]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId],
  );

  const addProject = useOptionalAddProject();
  const needsGitSetup = selectedProject?.isGitRepository === false;
  const base = needsGitSetup
    ? null
    : sourceForProject(sourceSelection, selectedProject);
  const contextProject = ownerProjects.find(project => project.id === initialProjectId);
  // Sidebar Create supplies the repository currently being worked in. Once
  // the user picks another repository below, clear that route hint so it
  // cannot override their newer persisted selection after a reload.
  const contextTarget = parseCloudWorkspaceKey(contextProject?.repoRoot);
  const contextDocument = contextTarget?.organizationId === getActiveCloudOrganizationIdSnapshot() ? cloudWorkspaceDocument(contextTarget) : undefined;
  const cloudHint = resume?.placement === "cloud" ? resume.project : null;
  const preferredCloudRepository = contextDocument ? `${contextDocument.repository.owner}/${contextDocument.repository.name}`.toLowerCase()
    : cloudHint?.startsWith("project:") ? null : cloudHint;
  // A sidebar route into Create names its project's side; otherwise the last
  // choice, or the cloud when this Mac has no projects yet.
  const machines = useRemoteMachines();
  const savedPlacement = useSavedCreatePlacement();
  const activeOrganization = useActiveOrganization();
  const { me } = useTeams();
  const cloudFeature = isFeatureEnabled("cloud-workspaces");
  const routedPlacement: CreatePlacement | null = contextProject
    ? isCloudWorkspace(contextProject.repoRoot) ? "cloud" : "local"
    : null;
  const chosenPlacement = resolveCreatePlacement({
    savedPlacement: cloudFeature ? routedPlacement ?? resume?.placement ?? savedPlacement : null,
    cloudAvailable: cloudFeature,
    cloudCreatable: canCreateWorkspaceIn(activeOrganization, "cloud"),
    hasLocalProjects: localProjects.length > 0,
  });
  const intent = initialProjectId ?? (preferredCloudRepository
    ? `cloud-repository:${getActiveCloudOrganizationIdSnapshot()}:github.com:${preferredCloudRepository}` : null);
  const cloud = useCloudCreate(active, computerSource, preferredCloudRepository, intent,
    unified ? chosenPlacement : undefined, contextDocument?.project?.id ?? (cloudHint?.startsWith("project:") ? cloudHint.slice(8) : null));
  const severalRepositories = !!cloud.project && cloud.project.repositories.length > 1;
  const computerReadKey = cloud.computerOwner && cloud.computerRepository
    ? computerSourceReadKey(cloud.computerOwner, cloud.computerRepository) : null;
  // Ownership selects the backend synchronously; an unavailable cloud backend
  // never falls back to creating an organization workspace on this device.
  const placement = cloud.computerMode ? "cloud" : "local";
  const placementReason = placement === "cloud" ? cloud.reason : null;
  const localTargetOwner = selectedProject ? JSON.stringify([selectedProject.id, selectedProject.repoRoot]) : null;
  const localTarget = targetChoice && targetChoice.owner === localTargetOwner ? targetChoice : null;
  // A project of several repositories gives each its own branch; it has no single target.
  const cloudTarget = !severalRepositories && cloudTargetChoice && cloudTargetChoice.owner === cloud.sourceOwner ? cloudTargetChoice.branch : null;
  // Switching a draft with a local-only branch to Cloud keeps that pick, so
  // Cloud explains why it can't be used instead of clearing it silently.
  const carriedLocalSource = useRef<string | null>(null);
  useEffect(() => {
    if (placement !== "cloud" || !cloud.sourceOwner) return;
    const carry = localSourceForCloud(base, carriedLocalSource.current);
    if (!carry) return;
    carriedLocalSource.current = carry.key;
    setComputerSource({ owner: cloud.sourceOwner, base: carry.base });
  }, [placement, cloud.sourceOwner, base]);
  const computerIdentity = cloud.computerOwner ? JSON.parse(cloud.computerOwner) as [string, string] : null;
  // The Cloud side offers what the organization's cloud runs (its connected cloud logins), never this Mac's logins.
  const { agents: cloudAgents, failed: cloudAgentsFailed, retry: retryCloudAgents } = useCloudCreateAgents(computerIdentity?.[0] ?? null, computerIdentity?.[1] ?? null, active && placement === "cloud", agents);
  const missingAgent = placement === "cloud" ? missingCloudAgent(cloudAgents, composerConfiguration?.selection.agentId) : null;
  // An owner with no cloud of its own (the device entry, or a default organization
  // without cloud) keeps a device draft on its cloud side so the prompt survives a flip.
  const personalHome = Boolean(unified && cloud.organization && !cloud.cloudOrganization);
  const draftOwnerFor = (target: CreatePlacement) =>
    target === "cloud" && !computerIdentity ? (personalHome ? "local" : null) : createComposerDraftOwner({
      backend: CONTROL_PLANE_URL,
      userId: computerIdentity?.[0],
      organizationId: target === "cloud" ? computerIdentity![1] : null,
    });
  const cloudDraftProject = cloud.project ? cloudDraftProjectOf(cloud.project) : cloud.computerRepository?.id ?? null;
  const { connections, projects: levelProjects } = cloud.githubLevels;
  const cloudUnread = cloud.computerRepositories === undefined || connections === undefined || (connections !== null && levelProjects === undefined);
  // Until the cloud's list is read, its draft is the one of the place Create was opened from, else the last one
  // shown. Otherwise the text would leave the screen and come back with the list.
  const expectedCloudProject = (owner: string | null) => {
    if (!cloudUnread || !owner) return null;
    if (contextDocument?.project && (contextDocument.repositories?.length ?? 0) > 1) return `project:${contextDocument.project.id}`;
    return cloudHint ?? preferredCloudRepository ?? (initialProjectId?.startsWith("cloud-") ? null : createComposerDrafts.selectedProject(owner, "cloud"));
  };
  const cloudOwner = placement === "cloud" && computerIdentity ? draftOwnerFor("cloud") : null;
  const listedCloudProjects = useMemo(() => levelProjects
    ? new Set(levelProjects.projects.map(cloudDraftProjectOf))
    : cloud.computerRepositories ? new Set(cloud.computerRepositories.map(repository => repository.id)) : null,
  [levelProjects, cloud.computerRepositories]);
  const removed = useCloudDraftProject({
    owner: cloudOwner, opens: cloudDraftProject, offered: listedCloudProjects, unread: cloudUnread, listRead: cloud.listRead, busy, route: initialProjectId ?? null,
    remembered: cloudOwner && !contextDocument && !initialProjectId?.startsWith("cloud-") ? cloudHint ?? createComposerDrafts.selectedProject(cloudOwner, "cloud") : null,
  });
  const draftKeyFor = (target: CreatePlacement, picked?: string) => {
    const owner = draftOwnerFor(target);
    const expected = expectedCloudProject(owner);
    // The repositories can be read before the projects that hold them. Until then a text whose project isn't among
    // them stays in the box.
    const stays = !!expected && (expected.startsWith("project:") || (!listedCloudProjects?.has(expected) &&
      !!createComposerDrafts.get(createComposerDraftKey({ owner: owner!, placement: "cloud", project: expected }))));
    const project = target === "cloud"
      ? removed.holds ?? (stays ? expected : picked ?? cloudDraftProject ?? expected) ?? cloud.rememberedRepositoryId
      : picked ?? selectedProject?.repoRoot;
    return owner ? createComposerDraftKey({ owner, project: project ?? null, placement: target }) : null;
  };
  const draftOwner = draftOwnerFor(placement);
  const draftKey = draftKeyFor(placement);
  // One render before Create shows the repository, or the other computer, that it was opened for.
  const routedHost = initialProjectId ? parseRemoteWorkspaceKey(initialProjectId)?.hostId : undefined;
  const retargeting = routedHost ? machines.some(machine => machine.hostId === routedHost)
    : placement === "local" && initialProjectId !== selectedProjectId && projects.some(project => project.id === initialProjectId);
  const chosenSection = useCreateSection(retargeting ? null : draftKey);
  // An earlier page can have sent this draft. Only its own submission waits: other projects and this Mac stay free.
  const submitting = useCloudCreatePending(draftKey) || busy;
  // The section it was sent with stays in view meanwhile, whatever was asked for the next workspace.
  const sentSection = cloudCreateSection(draftKey);
  const section = sentSection === undefined ? chosenSection
    : { ...chosenSection, value: chosenSection.sections.find(row => row.id === sentSection) ?? null };
  // A text that was out of sight when its project disappeared only ever
  // fills an empty box. Clearing that box makes room for the next one.
  const occupied = useSyncExternalStore(subscribeDrafts, () => !!draftKey && !!createComposerDrafts.get(draftKey));
  const [recovered, setRecovered] = useState(0);
  const refocusRecovered = useRef(false);
  useLayoutEffect(() => {
    if (!active || busy || !draftKey || !draftOwner || removed.holds) return;
    // Resolve the shortcut before adopting an unassigned draft. Only the
    // shortcut can join an existing text here. All other moves require space.
    if (placement === "local" && !selectedProject) return;
    const waiting = (key: string) => {
      const project = parseCreateComposerDraftKey(key)?.project;
      if (key === draftKey || !project || cloudCreatePending(key)) return false;
      if (placement === "local") return !localProjects.some(row => row.repoRoot === project);
      return cloud.listRead && !cloudUnread && cloudDraftProject && listedCloudProjects?.has(cloudDraftProject) && !listedCloudProjects.has(project);
    };
    const noted = placement === "local" ? createDraftTarget(null) : null;
    const preferred = noted?.placement === "local" ? createComposerDraftKey(noted) : null;
    let moved = false;
    if (preferred && (waiting(preferred) || !noted?.project)) moved = createComposerDrafts.moveInto(preferred, draftKey);
    else if (!createComposerDrafts.get(draftKey)) {
      moved = !!createComposerDrafts.adoptPending(draftKey);
      if (!moved) {
        const next = createComposerDrafts.keysFor(draftOwner, placement).find(waiting);
        if (next) moved = createComposerDrafts.carry(next, draftKey);
      }
    }
    if (moved) {
      createComposerDrafts.flush();
      refocusRecovered.current = !!document.activeElement?.closest("[data-dispatcher-composer] .ProseMirror");
      setRecovered(count => count + 1);
    }
  }, [active, busy, draftKey, draftOwner, occupied, removed.holds, placement, selectedProject, localProjects, cloud.listRead, cloudUnread, cloudDraftProject, listedCloudProjects]);
  const carryEditedDraft = (project: string) => {
    if (!draftKey || submitting || !stillShowingCreate()) return;
    const source = createComposerDrafts.get(draftKey);
    if (!source || source.revision <= openingRevision.current) return;
    const destination = draftKeyFor(placement, project);
    if (destination && !cloudCreatePending(destination)) createComposerDrafts.carry(draftKey, destination);
  };
  const choosePlacement = (next: CreatePlacement) => {
    if (next === placement || busy) return;
    const destination = draftKeyFor(next);
    const carried = !!draftKey && !!destination && !cloudCreatePending(draftKey) && createComposerDrafts.carry(draftKey, destination), to = carried && next === "cloud" ? parseCreateComposerDraftKey(destination) : null;
    if (to) removed.brought(to, createComposerDrafts.selectedProject(to.owner, "cloud"));
    onChoosePlacement();
    rememberCreatePlacement(next);
    // The route's project hint named the side the user just left.
    if (initialProjectId) dispatch({ type: "OPEN_CREATE_PAGE", projectId: null });
  };
  const chooseCloudProject = (id: string, via: "menu" | "link", project = cloud.projects?.projects.find(project => project.id === id)) => {
    if (project) {
      const key = cloudDraftProjectOf(project);
      removed.choose(key);
      if (via === "menu") carryEditedDraft(key);
    }
    cloud.selectProject(id);
  };
  const chooseCloudRepository = (id: string, via: "menu" | "link") => {
    removed.choose(id);
    if (via === "menu") carryEditedDraft(id);
    cloud.selectComputerRepository(id);
  };
  const currentSurface = useRef({ active, draftKey });
  currentSurface.current = { active, draftKey };
  const surfaceMounted = useRef(true);
  useEffect(() => {
    surfaceMounted.current = true;
    return () => { surfaceMounted.current = false; };
  }, []);
  // The branches of an unanswered or unconfirmed Cloud Create come back with its draft, before paint. From then on the
  // request follows what the pickers show.
  const shownCloudDraft = useRef<string | null>(null);
  const linkedCloudTarget = useRef<string | null>(null);
  const cloudLinkTarget = cloud.project?.id ?? cloud.computerRepository?.id ?? null;
  const { sourceOwner: cloudSourceOwner, computerBase, projectBases, restoreProjectBases } = cloud;
  const cloudProjectId = cloud.project?.id ?? null;
  useLayoutEffect(() => {
    const owner = placement === "cloud" ? cloudSourceOwner : null;
    const shown = owner && draftKey ? JSON.stringify([draftKey, owner]) : null;
    const opened = shown !== shownCloudDraft.current;
    shownCloudDraft.current = shown;
    if (!owner || !draftKey) return;
    let choices = { owner, source: computerBase, target: cloudTarget, bases: projectBases };
    const kept = opened ? cloudCreateChoices(draftKey, owner, surfaceMounted) : null;
    if (kept) {
      // A Create link brings its own source.
      choices = linkedCloudTarget.current === cloudLinkTarget ? { ...kept, source: computerBase } : kept;
      setComputerSource(choices.source && { owner, base: choices.source });
      setCloudTargetChoice(choices.target ? { owner, branch: choices.target } : null);
      if (cloudProjectId) restoreProjectBases({ projectId: cloudProjectId, bases: choices.bases });
    }
    if (opened) linkedCloudTarget.current = null;
    keepCloudCreateChoices(draftKey, choices);
  }, [placement, draftKey, cloudSourceOwner, computerBase, cloudTarget, projectBases, restoreProjectBases, cloudProjectId, cloudLinkTarget]);
  const stillShowingCreate = () => surfaceMounted.current && currentSurface.current.active && currentSurface.current.draftKey === draftKey;
  useLayoutEffect(() => {
    if (active) return registerVisibleCreateDraft(draftKey);
  }, [active, draftKey]);
  useLayoutEffect(() => {
    if (active && draftKey) removed.show(parseCreateComposerDraftKey(draftKey)?.project ?? null);
  });
  useEffect(() => {
    if (active && placement === "local" && selectedProject)
      createComposerDrafts.selectProject({ owner: "local", placement, project: selectedProject.repoRoot });
    if (active && placement === "cloud" && draftOwner && cloudDraftProject && !cloudUnread && !removed.holds)
      createComposerDrafts.selectProject({ owner: draftOwner, placement, project: cloudDraftProject });
  }, [active, placement, selectedProject, draftOwner, cloudDraftProject, cloudUnread, removed.holds]);
  const preview = useCreateAttachmentPreview(active, draftKey);
  const issueRef = useRef<(issue: GithubIssue) => void>(null), onPickIssue = (issue: GithubIssue) => issueRef.current?.(issue);
  const openGithubSettings = useOpenGithubSettings();
  // Escape leaves Create the way Settings leaves: out of the prompt first, then
  // back through the sidebar's history. A shown attachment preview closes first.
  useSettingsEscape(active, () => {
    if (!preview.close()) goBackInShellHistory();
  });
  const consumeDraft = (payload: DispatcherCreatePayload) => {
    setCreateModelChoice(undefined);
    if (payload.draft && createComposerDrafts.get(payload.draft.key)?.revision === payload.draft.revision) {
      if (!persistDraftsNow(useWorkspaceStore.getState())) {
        toast.error("Couldn't save the chat draft on this device. Your original prompt is still in Create.");
        return;
      }
      createComposerDrafts.delete(payload.draft.key, payload.draft.revision);
      createComposerDrafts.flush();
    }
  };

  const handleCreateCloud = async (payload?: DispatcherCreatePayload) => {
    if (!active || !draftKey || !cloud.computerRepository || cloud.reason || !cloud.organization || createInFlight.current) return;
    if (missingCloudAgent(cloudAgents, payload?.selection?.agentId)) return;
    const currentOrganization = getActiveOrganizationSnapshot();
    if (!currentOrganization || cloudOrganizationFor(currentOrganization)?.id !== cloud.organization.id || !canCreateWorkspaceIn(currentOrganization, "cloud")) return;
    const createdHere = onWorkspaceCreated(draftKey);
    const creationGeneration = getOrganizationStoreGeneration();
    if (payload?.additionalDirectories.length) {
      toast.error("Additional local folders cannot be used in a cloud workspace");
      return;
    }
    const request = cloudCreateRequest(cloudTarget ? { ...cloud, targetBranch: cloudTarget } : cloud);
    if (!request) return;
    const { place } = section;
    const sent = beginCloudCreate(draftKey, request,
      { owner: cloud.sourceOwner!, source: cloud.computerBase, target: cloudTarget, bases: cloud.projectBases }, surfaceMounted, place?.sectionId);
    if (!sent) return;
    const { idempotencyKey } = sent;
    const repository = `${request.repository.owner}/${request.repository.name}`;
    toast.dismiss(cloudCreateFailureToastId(repository));
    createInFlight.current = true;
    setComputerCreateNotice(null);
    setBusy(true);
    const submittedNavigation = useWorkspaceStore.getState().navigationVersion;
    const submittedRevision = createComposerDrafts.get(draftKey)?.revision;
    let settled = false;
    try {
      const document = await createCloudWorkspaceWithPending({ ...sent.body, idempotencyKey, onNotice: text => toast.info(text) }, "code",
        place ? { id: place.sectionId, place: key => placeNewWorkspace(place, key) } : undefined);
      settled = true;
      createdHere();
      // A person who came back to Create since is at the next one already.
      const { activePage, navigationVersion } = useWorkspaceStore.getState();
      settleCreateSection(draftKey, activePage !== "create" || navigationVersion === submittedNavigation);
      if (creationGeneration !== getOrganizationStoreGeneration()) return;
      const target = { organizationId: document.organizationId, workspaceId: document.id };
      const folder = cloudWorkspaceKey(target);
      markWorkspaceSettling(folder);
      const createdProject = cloudProjectForFolder(folder);
      notifyWorkspacesChanged(createdProject?.repoSlug);
      // Creation remains owned by the organization captured at submission.
      // A late confirmation must not pull Personal (or another organization)
      // into that cloud chat. The original prompt remains in this composer.
      const destination = getActiveOrganizationSnapshot();
      // Create can leave the screen without the person going anywhere (the
      // first workspace ends the empty home's Create), so only their own
      // navigation since submission keeps the new chat from opening.
      // Someone who came back to this draft waits for it too, unless they wrote on.
      const open = stillShowingCreate() || useWorkspaceStore.getState().navigationVersion === submittedNavigation ||
        (visibleCreateDraftKey() === draftKey && createComposerDrafts.get(draftKey)?.revision === submittedRevision);
      if (cloudOrganizationFor(destination)?.id !== document.organizationId || (!open && !payload)) {
        watchCloudCreateOutcome({ target, repository, backgroundOrganization: currentOrganization.name });
        return;
      }
      const repoRoot = createdProject?.repoRoot ?? folder;
      const outcome = { target, repository, repoRoot, projectId: cloud.project?.id ?? initialProjectId, sectionId: place?.sectionId ?? null };
      if (payload) {
        // In this organization the prompt always moves into the workspace's
        // chat, which sends it once the workspace is ready and the chat is open.
        const chatId = createDispatcherChat({ dispatch, repoRoot, folder, payload: cloudDispatcherPayload(payload, folder), validationPending: true, open });
        watchCloudCreateOutcome({ ...outcome, chatId, payload });
        consumeDraft(payload);
        if (!open) toast.success("Cloud workspace created", { description: payload.holdPrompt ? "Your prompt is in its chat, unsent." : "Your prompt is in its chat and sends when you open it." });
      } else {
        const chat = spawnPreparedDefaultChat({ folder, repoRoot, dispatch });
        watchCloudCreateOutcome({ ...outcome, chatId: chat.id, ...(draftKey ? { emptyDraftKey: draftKey } : {}) });
      }
    } catch (error) {
      if (creationGeneration !== getOrganizationStoreGeneration() || !cloud.isCurrentComputerSource(cloud.sourceOwner)) return;
      if (request.projectId) recordCloudProjectAccess(request.organizationId, request.projectId, { error });
      const changed = cloud.recoverComputerError(error, cloud.sourceOwner);
      settled = !!changed || rejectedCloudCreateInput(error);
      if (changed && cloud.computerOwner && surfaceMounted.current) {
        setComputerCreateNotice({ owner: cloud.computerOwner, message: changed });
        return;
      }
      showCloudCreateFailure(repository, {
        code: error instanceof ControlPlaneError ? error.code : undefined,
        message: changed ?? (error instanceof Error ? error.message : undefined),
      });
    } finally {
      endCloudCreate(draftKey, idempotencyKey, settled);
      createInFlight.current = false;
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!active) setProjectMenuOpen(false);
  }, [active, setProjectMenuOpen]);

  // A repository's "Create from…" or ⇧⌘N opens this page and asks the visible
  // source picker to open once. Wait while the routed repository is being
  // selected; any other request is stale and dropped rather than kept armed.
  const sourceRequest = useCreateFromSourceRequest();
  const [sourcePickerRequestId, setSourcePickerRequestId] = useState<
    number | null
  >(null);
  const projectIds = useMemo(
    () => projects.map((project) => project.id),
    [projects],
  );
  const ownerProjectIds = useMemo(
    () => ownerProjects.map((project) => project.id),
    [ownerProjects],
  );
  // Cloud follows the route's repository once its Cloud Computer and project
  // reads settle, so a settled cloud choice stands for the routed project.
  const levelsSettled = !cloud.computerOwner || (cloud.githubLevels.connections !== undefined &&
    (cloud.githubLevels.connections === null || cloud.githubLevels.projects !== undefined));
  const cloudSourceProjectId = cloud.checking || !levelsSettled ? undefined
    : cloud.computerRepository ? initialProjectId ?? cloud.computerRepository.id : null;
  useEffect(() => {
    if (!active || !sourceRequest) return;
    const decision = resolveCreateFromSourceRequest({
      request: sourceRequest,
      routedProjectId: initialProjectId,
      ...(cloud.computerMode
        ? { selectedProjectId: cloudSourceProjectId, projectIds: ownerProjectIds, sourceAvailable: !submitting }
        : { selectedProjectId, projectIds, sourceAvailable: !needsGitSetup && !busy }),
    });
    if (decision === "wait") return;
    consumeCreateFromSourceRequest(sourceRequest.id);
    if (decision === "open") setSourcePickerRequestId(sourceRequest.id);
    if (decision === "choose-repository" && !busy) {
      setProjectMenuOpen(true);
      sourceAfterRepository.current = true;
    }
  }, [
    active,
    busy,
    cloud.computerMode,
    cloudSourceProjectId,
    initialProjectId,
    needsGitSetup,
    ownerProjectIds,
    projectIds,
    selectedProjectId,
    setProjectMenuOpen,
    sourceRequest,
    submitting,
  ]);

  // A Create link chooses its repository and branch on the side Create shows,
  // then waits for the person to press Create. It never submits.
  const linkRequest = useCreateLinkRequest();
  const [linkBranch, setLinkBranch] = useState<{ id: number; placement: CreatePlacement; target: string; branch: string } | null>(null);
  const linkSwitched = useRef<number | null>(null);
  const levels = cloud.githubLevels;
  const cloudListed = !cloud.checking &&
    (!cloud.computerOwner || (levels.connections !== undefined && (levels.connections === null || levels.projects !== undefined)));
  const applyLinkRequest = useLatestCallback(() => {
    if (!active || !linkRequest || busy) return;
    const canSwitch = unified && cloudFeature && canCreateWorkspaceIn(activeOrganization, "cloud");
    const decision = resolveCreateLinkRequest({
      request: linkRequest,
      placement,
      canSwitch: canSwitch && linkSwitched.current !== linkRequest.id,
      localProjects,
      selectedProjectId,
      cloud: cloudListed ? { repositoryIds: (cloud.computerRepositories ?? []).map(row => row.id), projects: cloud.projects } : null,
    });
    if (decision.kind === "wait") return;
    if (decision.kind === "switch-to-cloud") {
      linkSwitched.current = linkRequest.id;
      choosePlacement("cloud");
      return;
    }
    consumeCreateLinkRequest(linkRequest.id);
    setLinkBranch(null);
    if (decision.kind === "missing") {
      toast.info(`Couldn't find ${linkRequest.repository}. Add it to Zeros, then open the link again.`);
      return;
    }
    const target = decision.kind === "cloud-repository" ? decision.repositoryId : decision.projectId;
    const next = decision.kind === "local" ? "local" : "cloud";
    if (linkRequest.branch) setLinkBranch({ id: linkRequest.id, placement: next, target, branch: linkRequest.branch });
    if (decision.kind === "local") {
      if (placement !== "local") choosePlacement("local");
      selectProject(decision.projectId);
      setSourceSelection(null);
      return;
    }
    if (target !== cloudLinkTarget) linkedCloudTarget.current = target;
    if (decision.kind === "cloud-project") chooseCloudProject(decision.projectId, "link");
    else chooseCloudRepository(decision.repositoryId, "link");
    setComputerSource(null);
  });
  useEffect(() => {
    applyLinkRequest();
  }, [applyLinkRequest, active, linkRequest, busy, placement, cloudListed, localProjects, selectedProjectId, cloud.computerRepositories, cloud.projects]);
  // A cloud branch applies once the linked repository or project is selected.
  // Cloud creation checks it on GitHub, as it does for a picked branch.
  useEffect(() => {
    if (!active || linkBranch?.placement !== "cloud" || linkBranch.target !== cloudLinkTarget || !cloud.sourceOwner) return;
    setComputerSource({ owner: cloud.sourceOwner, base: computerBranchBase(linkBranch.branch) });
    setLinkBranch(null);
  }, [active, linkBranch, cloudLinkTarget, cloud.sourceOwner]);

  const handleCreate = async (payload: DispatcherCreatePayload) => {
    if (placement === "cloud") { await handleCreateCloud(payload); return; }
    const project = selectedProject;
    if (!active || !project || busy || placementReason) return;
    const createdHere = onWorkspaceCreated(draftKey);
    // Organization selection is part of the create intent. Snapshot it before
    // any asynchronous reservation so a switch during prepare cannot retarget
    // the new workspace.
    let owner: ReturnType<typeof localWorkspaceOwner>;
    try {
      owner = localWorkspaceOwner(getActiveOrganizationSnapshot(), getActiveOrganizationIdSnapshot());
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Organization workspaces run in the cloud.");
      return;
    }
    // Optimistic create, three beats:
    //   1. prepareCreate reserves identity + final path without touching disk.
    //   2. Navigate NOW: add the chat bound to the announced
    //      path, mark it settling — Workbench shows its "Setting up
    //      workspace" rows, and the chat view defers the agent spawn until
    //      the exact create lifecycle publishes.
    //   3. The heavy workspace.create runs in the background against the
    //      reserved identity; on resolve the workspace list refetch reveals
    //      everything, on failure the optimistic chat is rolled back.
    // `busy` only guards a double-submit in the same frame — it is cleared
    // synchronously after navigation, never held across the awaits.
    setBusy(true);
    const baseBranch = base?.branch, { place } = section;
    let prepared: Awaited<ReturnType<typeof workspacePrepareCreate>>;
    try {
      if (nativeRuntime.ready || nativeRuntime.expectedElectron) {
        const folder = await prepareProjectFolder(project.repoRoot);
        if (folder.initializedHere && !folder.originUrl) rememberPublishOffer(project);
      }
      prepared = await workspacePrepareCreate({
        repoRoot: project.repoRoot,
        repoSlug: project.repoSlug,
        ...(payload.serialized
          ? { prompt: payload.serialized.displayText }
          : {}),
      });
    } catch (err: unknown) {
      setBusy(false);
      if (isGitErrorShape(err)) {
        toast.error(`Couldn't create workspace: ${err.message}`, {
          description: err.remediation ?? err.causeMessage ?? undefined,
        });
      } else {
        toast.error(
          `Couldn't create workspace: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }
    if (place) placeNewWorkspace(place, prepared.workspaceId);
    settleCreateSection(draftKey, stillShowingCreate() || useWorkspaceStore.getState().activePage !== "create");
    const pendingToken = beginPendingCreate({
      repoRoot: project.repoRoot,
      repoSlug: project.repoSlug,
      ...owner,
      path: prepared.path,
      branch: prepared.branch,
      ...pendingWorkspaceIdentity(prepared),
      ...(place ? { sectionId: place.sectionId } : {}),
    });
    // Workbench shows its loading rows from the very first frame; the flag
    // clears once the workspace row lands AND its surface data is in.
    markWorkspaceSettling(prepared.path);
    setBusy(false);

    const chatId = stillShowingCreate() && (unified || getActiveOrganizationIdSnapshot() === null) ? createDispatcherChat({
      dispatch,
      repoRoot: project.repoRoot,
      folder: prepared.path,
      payload,
      validationPending: true,
    }) : null;
    let creationConfirmed = false;
    const confirmCreate = () => {
      if (creationConfirmed) return;
      creationConfirmed = true;
      createdHere();
      if (chatId) {
        consumeDraft(payload);
        if (addProject && takePublishOffer(project)) offerGithubPublish(project, addProject.publishToGithub);
      } else {
        clearWorkspaceSettling(prepared.path);
        toast.success("Local workspace created", { description: "Open it from Local to continue. Your prompt is still in Create." });
      }
    };

    const rollbackOptimisticChat = (reason?: "interrupted" | "rolled-back") => {
      discardQueuedContextGraphWrites(prepared.path);
      clearWorkspaceSettling(prepared.path);
      if (chatId) {
        dispatch({ type: "CONSUME_AUTO_SEND", chatId });
        dispatch({ type: "DELETE_CHAT", id: chatId });
        // Leaving the list deletes nothing. Name this exact optimistic row, so
        // a failed create cannot return after restart. Engine-side lifecycle
        // recovery carries the same id as a crash-safe backstop.
        void dbDeleteUnusedChat(chatId).catch(() => {});
      }
      // An interrupted create can still finish after a restart, in its section.
      if (reason !== "interrupted") forgetSectionWorkspaces([prepared.workspaceId]);
      restoreCreateSection(draftKey, place?.sectionId ?? null);
      finishPendingCreate(pendingToken);
    };
    const settleArchivedOptimisticChat = () => {
      // Archive preserves chat metadata/transcript/draft for restore. Cancel
      // only the first-send intent because its cwd intentionally went away.
      discardQueuedContextGraphWrites(prepared.path);
      clearWorkspaceSettling(prepared.path);
      if (chatId) dispatch({ type: "CONSUME_AUTO_SEND", chatId });
      finishPendingCreate(pendingToken);
    };

    try {
      await createPreparedWorkspace({
        repoRoot: project.repoRoot,
        repoSlug: project.repoSlug,
        ...owner,
        agentId: payload.selection.agentId,
        preparedId: prepared.workspaceId,
        preparedBranch: prepared.branch,
        ...(chatId ? { optimisticChatId: chatId } : {}),
        // "Create from…" starts a fresh branch from the chosen PR/branch that
        // continues it (pushes to it) and targets "Merge into"; the repository
        // default starts a plain branch. No source but a target starts a plain
        // branch from that target. Neither ⇒ the engine resolves the default.
        ...(baseBranch ? { baseBranch, continueSource: true, ...(localTarget ? { targetBranch: localTarget.branch } : {}) }
          : localTarget?.ref ? { baseBranch: localTarget.ref } : {}),
        ...(base?.localPullRequest ? { basePullRequest: base.localPullRequest } : {}),
        ...(payload.serialized
          ? { prompt: payload.serialized.displayText }
          : {}),
      });
      confirmCreate();
      notifyWorkspacesChanged(project.repoSlug);
      // Await an authoritative refresh so the real row is in the single source
      // BEFORE the pending placeholder drops — no momentary no-tab flash on the
      // top bar / repo hub / sidebar count. A momentary disconnect retains the
      // placeholder until exact lifecycle/row observation can ingest the key.
      if (
        (await reloadWorkspacesFor(project.repoSlug)) &&
        peekWorkspacesFor(project.repoSlug)?.some(
          (workspace) => workspace.id === prepared.workspaceId,
        )
      ) {
        finishPendingCreate(pendingToken);
      } else {
        watchTimedOutWorkspaceCreate({
          repoSlug: project.repoSlug,
          workspaceId: prepared.workspaceId,
          onReady: () => finishPendingCreate(pendingToken),
          onUnavailable: (reason) => {
            if (reason === "archived") {
              settleArchivedOptimisticChat();
              return;
            }
            rollbackOptimisticChat(reason);
            toast.error("Workspace became unavailable after creation", {
              description:
                reason === "interrupted"
                  ? "Creation stopped in a recoverable phase. Restart Zeros to finish recovery."
                  : "The workspace was removed before its list row could be loaded.",
            });
          },
        });
      }
    } catch (err: unknown) {
      if (isWorkspaceOpStillRunning(err)) {
        // The engine got the request and keeps working past the client budget.
        // Keep the optimistic chat + settling state — the reveal fires when
        // the row lands. Nudge the list refetch since the DB_CHANGED broadcast
        // alone doesn't drive the sidebar refetch.
        toast.info("Workspace creation is taking longer than usual", {
          description: "It's still being created in the background.",
        });
        watchTimedOutWorkspaceCreate({
          repoSlug: project.repoSlug,
          workspaceId: prepared.workspaceId,
          onReady: () => { confirmCreate(); finishPendingCreate(pendingToken); },
          onUnavailable: (reason) => {
            if (reason === "archived") {
              settleArchivedOptimisticChat();
              return;
            }
            rollbackOptimisticChat(reason);
            toast.error("Couldn't finish creating workspace", {
              description:
                reason === "interrupted"
                  ? "Creation stopped in a recoverable phase. Restart Zeros to finish recovery, then try again."
                  : "The engine rolled the incomplete checkout back safely. Create it again to retry.",
            });
          },
        });
      } else {
        // Hard failure: roll the optimistic surface back — drop the never-used
        // chat (the engine abandoned the announced path), clear the
        // loading state, and cancel any queued auto-send.
        rollbackOptimisticChat();
        if (isGitErrorShape(err)) {
          toast.error(`Couldn't create workspace: ${err.message}`, {
            description: err.remediation ?? err.causeMessage ?? undefined,
          });
        } else {
          toast.error(
            `Couldn't create workspace: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  };

  const openCloudComputerSettings = () => {
    requestUserSettingsSection("cloud-computer");
    dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  };
  // Projects: repositories come from what GitHub connections can read, managed on the
  // organization's page for all members, Personal › GitHub for a one-person organization.
  const leveled = (cloud.computerRepositories ?? []).some(repository => repository.level);
  const githubLevels = useGithubLevels(me?.user.id ?? "", cloudOrganizationFor(activeOrganization)?.id ?? "",
    active && unified && leveled && !!me);
  const manageSection = githubManageSection(leveled, githubLevels.connections);
  const openManageRepositories = () => {
    requestUserSettingsSection(manageSection);
    dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  };
  const auth = useContext(AuthContext);
  // Projects belong to the cloud owner: the organization, or Personal's own cloud.
  const projectOwner = cloud.cloudOrganization ?? activeOrganization;
  const setupNotice = gitSetupNotice(placement, selectedProject);
  const tray = unified ? createTrayState({
    notice: computerCreateNotice?.owner === cloud.computerOwner && cloud.computerOwner ? computerCreateNotice.message : null,
    reason: placementReason,
    checking: cloud.checking,
    computerRequired: cloud.computerRequired,
    computerReason: cloud.computerReason,
    canManageComputer: cloud.canManageComputer,
    readyCopyBuilding: cloud.computerMode && cloud.computerRepository?.readyCopy === "building",
    ...(cloud.computerMode && cloud.computerRepository?.connection ? { connectionState: cloud.computerRepository.connection } : {}),
    ...(missingAgent ? { missingAgent: { agent: missingAgent.name, organization: projectOwner && !projectOwner.isPersonal ? projectOwner.name || null : null } } : {}),
  }) : null;
  const trayAction = tray?.action === "cloud-computer-settings"
    ? { label: "Open Cloud Computer settings", onClick: openCloudComputerSettings, onIntent: cloud.warmComputer }
    : tray?.action === "manage-repositories"
      ? { label: "Manage repositories", onClick: openManageRepositories }
      : tray?.action === "github-settings"
        ? { label: "Open GitHub settings", onClick: openManageRepositories }
      : tray?.action === "agent-settings" && missingAgent
        ? { label: "Connect", onClick: () => { requestProviderSettings(missingAgent.id); dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" }); } }
      : tray?.action === "sign-in"
        ? { label: "Sign in", onClick: () => void auth?.startBrowserSignIn().then(result => { if (!result.ok) toast.error(result.error ?? "Couldn't start sign-in."); }) }
      : null;

  return (
    <CreatePage
      panel={preview.panel}
      dialogs={<>
          {projectDialog === "new" && cloud.projects && projectOwner && (
            <NewProjectDialog organization={projectOwner} canManage={activeOrganization?.role === "owner" || activeOrganization?.role === "admin"}
              userKey={cloud.githubLevels.key} connections={cloud.githubLevels.connections}
              projects={cloud.projects} active={active} onClose={() => setProjectDialog(null)}
              onCreated={created => {
                setProjectDialog(null);
                patchCloudProject(cloud.githubLevels.key, created);
                cloud.githubLevels.refresh();
                chooseCloudProject(created.id, "menu", created);
              }} />
          )}
          {projectDialog === "add" && cloud.project && cloud.projects && activeOrganization && (
            <AddRepositoriesDialog project={cloud.project} organizationId={activeOrganization.id} organizationName={activeOrganization.name}
              canManage={activeOrganization.role === "owner" || activeOrganization.role === "admin"} userKey={cloud.githubLevels.key}
              connections={cloud.githubLevels.connections} limits={cloud.projects.limits} active={active} onClose={() => setProjectDialog(null)}
              onAdd={async repositories => {
                try {
                  const saved = await updateCloudProject(activeOrganization.id, cloud.project!.id,
                    { repositories: [...projectRepositoryInputs(cloud.project!), ...repositories.map(repository => ({ repository }))] });
                  patchCloudProject(cloud.githubLevels.key, saved);
                  cloud.githubLevels.refresh();
                  setProjectDialog(null);
                } catch (error) { toast.error("Couldn't add the repositories", { description: error instanceof Error ? error.message : String(error) }); }
              }} />
          )}
      </>}
      context={<>
            {/* Project selector */}
            {cloud.computerMode && cloud.projects ? <CloudProjectPicker
              projects={cloud.projects}
              selected={cloud.project}
              rememberedId={cloud.rememberedProjectId}
              organizationName={projectOwner?.name ?? "Organization"}
              personal={cloud.githubLevels.connections?.solo === true}
              active={active}
              open={projectMenuOpen}
              onOpenChange={setProjectMenuOpen}
              disabled={busy}
              onSelect={id => {
                chooseCloudProject(id, "menu");
                followRepositoryWithSource();
                dispatch({ type: "OPEN_CREATE_PAGE", projectId: null });
              }}
              warm={cloud.warmProject}
              deniedRepositoryFor={cloud.deniedRepositoryFor}
              onNewProject={cloud.projects.canCreateOrganization || cloud.projects.personalAllowed ? () => setProjectDialog("new") : null}
            /> : cloud.computerMode ? <CloudComputerRepositoryPicker
              repositories={cloud.computerRepositories ?? []}
              selected={cloud.computerRepository}
              rememberedId={cloud.rememberedRepositoryId}
              manage={unified}
              organizationName={activeOrganization?.name}
              manageSection={manageSection}
              active={active}
              open={projectMenuOpen}
              onOpenChange={setProjectMenuOpen}
              disabled={busy}
              onSelect={id => {
                chooseCloudRepository(id, "menu");
                followRepositoryWithSource();
                dispatch({ type: "OPEN_CREATE_PAGE", projectId: null });
              }}
              warm={repository => {
                if (active && cloud.computerOwner) warmComputerSources(computerSourceReadKey(cloud.computerOwner, repository));
                cloud.warmRepositoryAccess(repository);
              }}
            /> : <LocalProjectPicker
              projects={projects}
              selected={selectedProject}
              open={active && projectMenuOpen}
              onOpenChange={setProjectMenuOpen}
              disabled={busy}
              onSelect={id => selectProject(id, projects.find(project => project.id === id)?.repoRoot)}
              warm={warmCreateSourceProject}
              onOpenProject={path => onOpenProject({ onSelect: selectAddedProject, path })}
              onOpenGithubProject={() =>
                onOpenGithubProject({ onSelect: selectAddedProject, ...(unified ? { placement: "local" as const } : {}) })
              }
              onQuickStart={() => onQuickStart({ onSelect: selectAddedProject })}
            />}

            {/* Source selection is metadata until Create is pressed. */}
            {cloud.computerMode && severalRepositories ? <CloudProjectRepositoriesMenu
              project={cloud.project!}
              firstBranch={cloud.baseBranch}
              bases={cloud.projectBases}
              userKey={cloud.githubLevels.key}
              active={active}
              disabled={submitting}
              onBase={(repository, branch) => {
                if (repository.toLowerCase() !== cloud.project!.repositories[0]!.repository) cloud.setProjectBase(repository, branch);
                else setComputerSource(branch && cloud.sourceOwner ? { owner: cloud.sourceOwner, base: computerBranchBase(branch) } : null);
              }}
              onAddRepositories={cloud.project!.canEdit ? () => setProjectDialog("add") : null}
              openRequestId={sourcePickerRequestId}
              onOpenRequestHandled={() => setSourcePickerRequestId(null)}
            /> : cloud.computerMode ? <CloudComputerSourcePicker
              key={cloud.sourceOwner}
              readKey={computerReadKey}
              repository={cloud.computerRepository}
              defaultBranch={cloud.defaultBranch}
              value={cloud.computerBase}
              active={active}
              disabled={submitting}
              onChange={next => setComputerSource(next && cloud.sourceOwner ? { owner: cloud.sourceOwner, base: next } : null)}
              openRequestId={sourcePickerRequestId}
              onOpenRequestHandled={() => setSourcePickerRequestId(null)}
              issueActions={{ onPick: onPickIssue, onOpenSettings: openManageRepositories }}
            /> : !needsGitSetup && selectedProject && (
              <CreateFromSource
                key={JSON.stringify([
                  selectedProject?.id,
                  selectedProject?.repoRoot,
                  selectedProject?.originUrl,
                ])}
                project={selectedProject}
                value={base}
                active={active}
                disabled={busy}
                openRequestId={sourcePickerRequestId}
                onOpenRequestHandled={() => setSourcePickerRequestId(null)}
                branchRequest={linkBranch?.placement === "local" && linkBranch.target === selectedProject.id ? linkBranch : null}
                onBranchRequestHandled={(id) => setLinkBranch(value => value?.id === id ? null : value)}
                issueActions={{ onPick: onPickIssue, onOpenSettings: openGithubSettings }}
                onChange={(next) =>
                  setSourceSelection(
                    next && selectedProject
                      ? { owner: selectedProject, base: next }
                      : null,
                  )
                }
              />
            )}

            {/* "Merge into" is metadata until Create is pressed, like the source. */}
            {cloud.computerMode ? !severalRepositories && cloud.computerRepository && cloud.sourceOwner && (
              <CloudCreateTarget
                key={`target:${cloud.sourceOwner}`}
                readKey={computerReadKey}
                defaultBranch={cloud.defaultBranch}
                source={cloud.computerBase}
                value={cloudTarget}
                active={active}
                disabled={submitting}
                onChange={branch => setCloudTargetChoice(branch && cloud.sourceOwner ? { owner: cloud.sourceOwner, branch } : null)}
              />
            ) : !needsGitSetup && selectedProject && localTargetOwner && (
              <LocalCreateTarget
                key={localTargetOwner}
                project={selectedProject}
                source={base}
                value={localTarget?.branch ?? null}
                active={active}
                disabled={busy}
                onChange={next => setTargetChoice(next ? { owner: localTargetOwner, ...next } : null)}
              />
            )}

            <CreateSectionPicker choice={section} active={active} disabled={submitting} />

            {unified && cloudFeature && (machines.length ? (
              <RunOnMenu machines={machines} value={placement} disabled={busy || !active}
                onPlacement={choosePlacement} onMachine={next => onRunOnMachine(next, draftKey && !cloudCreatePending(draftKey) ? createComposerDrafts.get(draftKey)?.draft : undefined)} />
            ) : (
              <Tabs
                className="ml-auto"
                value={placement}
                onValueChange={(value) => {
                  const next = createPlacementFromValue(value);
                  if (next) choosePlacement(next);
                }}
              >
                <TabsList aria-label="Where the workspace runs">
                  {/* The tooltip owns its wrapper's data-state; on the tab it would replace "active". */}
                  <Tooltip label="This Mac">
                    <span className="inline-flex">
                      <TabsTrigger value="local" aria-label="This Mac" disabled={busy}>
                        <Laptop strokeWidth={1.5} />
                      </TabsTrigger>
                    </span>
                  </Tooltip>
                  <Tooltip label="Cloud">
                    <span className="inline-flex">
                      <TabsTrigger value="cloud" aria-label="Cloud" disabled={busy}>
                        <Cloud strokeWidth={1.5} />
                      </TabsTrigger>
                    </span>
                  </Tooltip>
                </TabsList>
              </Tabs>
            ))}
      </>}
    >
          {!unified && computerCreateNotice?.owner === cloud.computerOwner && cloud.computerOwner && (
            <p className="text-fg3 mb-2 px-2 text-xs" role="status">{computerCreateNotice.message}</p>
          )}
          {!unified && placementReason && !cloud.checking && (cloud.computerRequired
            ? <CloudComputerV2CreateNotice required reason={cloud.computerReason} canManage={cloud.canManageComputer} warm={cloud.warmComputer} />
            : <p className="text-fg3 mb-2 px-2 text-xs" role="status">{placementReason}</p>)}
          {!unified && !placementReason && missingAgent && (
            <p className="text-fg3 mb-2 px-2 text-xs" role="status">{connectCloudAgentMessage(missingAgent.name, null)}</p>
          )}
          {!unified && setupNotice && (
            <p className="text-fg3 mb-2 px-2 text-xs" role="status">{setupNotice}</p>
          )}
          <section aria-label="Workspace prompt" onPointerEnter={cloud.warm} onFocus={cloud.warm} onKeyDown={cloud.warmAccess}>
            <ComposerTray message={tray?.message ?? (unified ? setupNotice : null)} action={trayAction}>
            <DispatcherComposer
              key={JSON.stringify([draftKey, draftOwner, placement, recovered])}
              draftKey={draftKey}
              focusOnReady={openFocus.requested || removed.refocus || refocusRecovered.current}
              onFocused={() => { refocusRecovered.current = false; removed.focused(); return openFocus.take(); }}
              initialConfiguration={placement === "cloud"
                ? cloudCreateConfiguration(getCloudCreateRecovery(draftKey)?.configuration ?? composerConfiguration)
                : getCloudCreateRecovery(draftKey)?.configuration ?? composerConfiguration}
              onConfigurationChange={setComposerConfiguration}
              active={active}
              onOpenAttachment={preview.open}
              onAttachmentsChange={preview.changed}
              issueRef={issueRef}
              agents={placement === "cloud" ? cloudAgents : agents}
              agentsFailed={placement === "cloud" && cloudAgentsFailed}
              agentsAbsent={placement === "cloud" && !computerIdentity && !cloud.checking}
              onModelMenuOpen={() => {
                if (placement === "cloud") { if (cloudAgentsFailed) retryCloudAgents(); }
                else if (!hasConfirmedAgents()) void loadAgents((force) => sessions.listAgents(force)).catch(() => {});
              }}
              cwd={cloud.computerMode ? null : selectedProject?.repoRoot ?? null}
              localModelDiscovery={placement === "local"}
              originUrl={cloud.computerRepository ? `https://github.com/${cloud.computerRepository.owner}/${cloud.computerRepository.name}.git` : selectedProject?.originUrl ?? null}
              onCreate={handleCreate}
              busy={submitting}
              disabled={(!selectedProject && !cloud.computerRepository) || Boolean(placementReason) || Boolean(missingAgent)}
              permissionModes={placement !== "cloud"}
              allowAdditionalDirectories={placement === "local"}
            />
            </ComposerTray>
          </section>
          {!cloud.computerMode && !selectedProject && (
            <CreateStartBanners
              onOpenProject={() => onOpenProject({ onSelect: selectAddedProject })}
              onOpenGithubProject={() => onOpenGithubProject({ onSelect: selectAddedProject, ...(unified ? { placement: "local" as const } : {}) })}
              onQuickStart={() => onQuickStart({ onSelect: selectAddedProject })}
            />
          )}
    </CreatePage>
  );
}
