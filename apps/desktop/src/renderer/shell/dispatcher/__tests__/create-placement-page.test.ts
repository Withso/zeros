// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueActions } from "../use-create-issues";

const ORG = "11111111-1111-4111-8111-111111111111";
const s = vi.hoisted(() => ({
  unified: true,
  machines: [] as Array<{ name: string; hostId: string; pairing: string; connected: boolean; local?: true; paused?: true; takenOff?: true }>,
  pick: vi.fn(),
  rows: [] as unknown[],
  owners: {} as Record<string, string | null | undefined>,
  cloudFeature: true,
  settings: new Map<string, unknown>(),
  organization: { id: "11111111-1111-4111-8111-111111111111", name: "Withso", isPersonal: false, workspaceCapabilities: { local: false, cloud: true } } as { id: string; name: string; isPersonal: boolean; workspaceCapabilities?: { local: boolean; cloud: boolean } },
  projects: [] as Array<{ id: string; name: string; repoRoot: string; repoSlug: string; isGitRepository?: boolean; originUrl?: string }>,
  cloudReason: null as string | null,
  dispatch: vi.fn(),
  composerKeys: [] as Array<string | null>,
  composerProps: null as null | { initialConfiguration?: { selection: { agentId: string } }; onConfigurationChange?: (configuration: unknown) => void; issueRef?: { current: unknown } },
  cloudRepositories: [{ id: "withso/zeros", owner: "withso", name: "zeros", defaultBranch: "main" }],
  selectedCloud: null as string | null,
  selectComputerRepository: vi.fn(),
  computerSources: [] as unknown[],
  sourceProps: null as null | { branchRequest: unknown; onBranchRequestHandled: (id: number) => void },
  toastInfo: vi.fn(),
  localSource: null as null | { openRequestId?: number | null; issueActions?: IssueActions },
  cloudSource: null as null | { openRequestId?: number | null; issueActions?: IssueActions },
  cloudTarget: null as null | { value: string | null; disabled: boolean; onChange(branch: string | null): void },
  goBack: vi.fn(() => true),
  createCloud: vi.fn(),
  watchOutcome: vi.fn(),
}));
vi.mock("../../../features/remote-hosts/remote-workspaces-sync", () => ({
  useRemoteMachines: () => s.machines,
  remoteMachines: () => s.machines,
}));
vi.mock("../../../platform/team-sharing-state", async (original) => ({ ...(await original<object>()), useMyUserId: () => "me" }));
vi.mock("../../../features/remote-hosts/remote-create-here", async (original) => ({
  ...(await original<object>()), pickForCreate: s.pick, machineOwner: ({ hostId }: { hostId: string }) => s.owners[hostId],
}));
vi.mock("../../../platform/bridge/remote-host-bridge", async (original) => ({ ...(await original<object>()), activeRemoteHostBridge: () => ({ rows: { view: () => s.rows } }) }));
vi.mock("../create-computer-page", () => ({
  CreateComputerPage: (props: { machine: { name: string }; picker: React.ReactNode }) => createElement("main", { "data-remote": props.machine.name }, props.picker),
}));
vi.mock("../../../state/cloud-workspace-create", () => ({
  createCloudWorkspaceWithPending: (...args: unknown[]) => s.createCloud(...args),
}));
vi.mock("../cloud-create-outcome", async (original) => ({
  ...(await original<typeof import("../cloud-create-outcome")>()),
  watchCloudCreateOutcome: (...args: unknown[]) => s.watchOutcome(...args),
}));
vi.mock("../../../shared/ui/primitives/elements", async (original) => {
  const actual = await original<typeof import("../../../shared/ui/primitives/elements")>();
  return { ...actual, toast: Object.assign(Object.create(actual.toast), { info: s.toastInfo }) };
});

vi.mock("../../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../../config/release-channel")>()),
  isFeatureEnabled: (feature: string) =>
    feature === "unified-workspaces" ? s.unified : feature === "cloud-workspaces" ? s.cloudFeature : true,
}));
vi.mock("../../../platform/settings", () => ({
  getSetting: (key: string, fallback: unknown) => (s.settings.has(key) ? s.settings.get(key) : fallback),
  setSetting: (key: string, value: unknown) => s.settings.set(key, value),
}));
vi.mock("../../../state/use-organization-projects", () => ({
  useOrganizationProjects: () => ({ projects: s.projects }),
}));
vi.mock("../../../features/team/cloud-workspace-pause", () => ({
  useOrganizationCloudPaused: () => false,
  CloudWorkspacePausedNotice: () => null,
}));
vi.mock("../../../features/team/team-store", async (original) => ({
  ...(await original<typeof import("../../../features/team/team-store")>()),
  getActiveOrganizationIdSnapshot: () => (s.organization.isPersonal ? null : s.organization.id),
  getActiveCloudOrganizationIdSnapshot: () => (s.organization.isPersonal ? (s.organization as { cloudOrganization?: { id: string } }).cloudOrganization?.id ?? null : s.organization.id),
  getActiveOrganizationSnapshot: () => s.organization,
  useActiveOrganization: () => s.organization,
}));
vi.mock("../../../state/store", async (original) => ({
  ...(await original<typeof import("../../../state/store")>()),
  useWorkspaceDispatch: () => s.dispatch,
  useChats: () => [],
  useActiveChatId: () => null,
}));
vi.mock("../../../features/agent/agents-cache", () => ({
  useAgentsSnapshot: () => [],
  loadAgents: vi.fn(async () => []),
}));
vi.mock("../../../features/agent/sessions-hooks", () => ({ useAgentSessions: () => ({ listAgents: vi.fn() }) }));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridgeStatus: () => "disconnected" }));
vi.mock("../../../platform/runtime", async (original) => ({
  ...(await original<typeof import("../../../platform/runtime")>()),
  useNativeRuntime: () => ({ ready: false, expectedElectron: false }),
}));
vi.mock("../../shell-tabs-actions", () => ({ goBackInShellHistory: s.goBack }));
vi.mock("../create-from-source", () => ({
  CreateFromSource: (props: NonNullable<typeof s.sourceProps> & { openRequestId?: number | null }) => {
    s.sourceProps = props;
    s.localSource = props;
    return null;
  },
  warmCreateSourceProject: () => {},
  LocalCreateTarget: () => null,
}));
vi.mock("../cloud-computer-source", () => ({
  CloudComputerSourcePicker: (props: NonNullable<typeof s.cloudSource>) => { s.cloudSource = props; return null; },
  computerSourceReadKey: () => "source",
  computerBranchBase: (name: string) => ({ kind: "branch", branch: `refs/heads/${name}`, label: name, source: "github" }),
  warmComputerSources: () => {},
  CloudCreateTarget: (props: NonNullable<typeof s.cloudTarget>) => { s.cloudTarget = props; return null; },
}));
vi.mock("../dispatcher-composer", () => ({
  DispatcherComposer: (props: { draftKey: string | null; onOpenAttachment?: (attachment: { id: string; name: string }) => void } & NonNullable<typeof s.composerProps>) => {
    const { draftKey, onOpenAttachment } = props;
    s.composerKeys.push(draftKey);
    s.composerProps = props;
    return createElement("div", null,
      createElement("textarea", { "data-composer": draftKey ?? "none", "aria-label": "Prompt" }),
      createElement("button", { type: "button", onClick: () => onOpenAttachment?.({ id: "file", name: "notes.md" }) }, "Open notes.md"));
  },
}));
vi.mock("../create-attachment-preview-panel", () => ({
  CreateAttachmentPreviewPanel: () => createElement("aside", { "aria-label": "Attachment preview" }),
}));
vi.mock("../cloud-create", () => ({
  useCloudCreate: (_a: boolean, computerSource: unknown, _c: unknown, _d: unknown, placement?: "local" | "cloud") => {
    const computerMode = placement === "cloud";
    const repository = { id: "repo-1", owner: "withso", name: "zeros", defaultBranch: "main" };
    s.computerSources.push(computerSource);
    const sourceOwner = computerMode && !s.organization.isPersonal ? "owner" : null;
    return {
      reason: computerMode ? s.cloudReason : null,
      checking: false,
      organization: s.organization,
      repository: computerMode && !s.organization.isPersonal ? { owner: "withso", repo: "zeros" } : null,
      baseBranch: null,
      computerMode,
      computerOwner: s.organization.isPersonal ? null : JSON.stringify(["member", s.organization.id]),
      computerRepository: computerMode && !s.organization.isPersonal
        ? s.cloudRepositories.find(row => row.id === s.selectedCloud) ?? repository : null,
      rememberedRepositoryId: s.organization.isPersonal ? null : "repo-1",
      computerRepositories: s.organization.isPersonal ? [] : [repository, ...s.cloudRepositories],
      selectComputerRepository: s.selectComputerRepository,
      projects: null,
      project: null,
      githubLevels: { key: "levels", connections: null, projects: undefined, refresh: () => {} },
      sourceOwner,
      computerBase: null,
      defaultBranch: "main",
      refreshComputer: vi.fn(),
      recoverComputerError: vi.fn(),
      isCurrentComputerSource: () => false,
      warm: () => {},
      warmAccess: () => {},
      warmRepositoryAccess: () => {},
      computerRequired: false,
      computerReason: null,
      canManageComputer: false,
      warmComputer: () => {},
    };
  },
}));

import { DispatcherPage } from "../dispatcher-modal";
import { createDrafts } from "../../../features/remote-hosts/remote-create-drafts";
import { rememberCreateMachine } from "../../../features/remote-hosts/remote-create-here";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { createComposerDrafts, createComposerDraftKey, createComposerDraftOwner } from "../../../state/create-composer-drafts";
import { CONTROL_PLANE_URL } from "../../../features/team/control-plane";
import { peekCreateLinkRequest, requestCreateLink, resetCreateLinkRequestForTests } from "../create-link-request";
import { useWorkspaceStore } from "../../../state/store";
import type { DispatcherCreatePayload } from "../dispatcher-composer";
import { peekCreateFromSourceRequest, requestCreateFromSource, resetCreateFromSourceRequestForTests } from "../create-source-request";
import { openCreateSection, resetCreateSectionForTests } from "../create-section";
import { setShownSections } from "../../../state/sidebar-section-actions";
import { createOwnSection, deleteOwnSection, ownSections, resetOwnSectionsForTests, type OwnSection } from "../../../state/sidebar-sections";

let container: HTMLDivElement;
let root: Root | null = null;
const noop = () => {};

function render(initialProjectId?: string | null) {
  act(() => {
    root?.render(
      createElement(TooltipProvider, null,
        createElement(DispatcherPage, { active: true, initialProjectId, onOpenProject: noop, onOpenGithubProject: noop, onQuickStart: noop })),
    );
  });
}
const control = () => container.querySelector('[role="tablist"][aria-label="Where the workspace runs"]');
const tab = (name: string) => container.querySelector(`[role="tab"][aria-label="${name}"]`) as HTMLElement | null;
const press = (element: HTMLElement) => {
  act(() => {
    element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
};
const localDraft = createComposerDraftKey({ owner: "local", placement: "local", project: "/Users/me/zeros" });
const cloudDraft = () =>
  createComposerDraftKey({
    owner: createComposerDraftOwner({ backend: CONTROL_PLANE_URL, userId: "member", organizationId: ORG })!,
    placement: "cloud",
    project: "repo-1",
  });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  s.machines = [];
  s.owners = {};
  rememberCreateMachine(null);
  s.unified = true;
  s.cloudFeature = true;
  s.settings.clear();
  s.organization = { id: ORG, name: "Withso", isPersonal: false, workspaceCapabilities: { local: false, cloud: true } };
  s.projects = [
    { id: "local-zeros", name: "Zeros", repoRoot: "/Users/me/zeros", repoSlug: "zeros" },
    { id: "cloud-zeros", name: "zeros", repoRoot: `cloud://${ORG}/22222222-2222-4222-8222-222222222222`, repoSlug: "zeros" },
  ];
  s.cloudReason = null;
  s.dispatch.mockClear();
  s.goBack.mockClear();
  s.createCloud.mockReset();
  s.watchOutcome.mockReset();
  s.composerKeys = [];
  s.composerProps = null;
  s.selectedCloud = null;
  s.selectComputerRepository.mockReset();
  s.selectComputerRepository.mockImplementation((id: string) => { s.selectedCloud = id; });
  s.toastInfo.mockClear();
  s.computerSources = [];
  s.sourceProps = null;
  resetCreateLinkRequestForTests();
  s.localSource = null;
  s.cloudSource = null;
  s.cloudTarget = null;
  resetCreateFromSourceRequestForTests();
  resetCreateSectionForTests();
  resetOwnSectionsForTests();
  setShownSections({ owner: "local", onPage: true, onScreen: true });
  // Cleared words also end what an earlier test left unconfirmed.
  createComposerDrafts.set(cloudDraft(), { text: "Earlier test", json: null, attachments: [] });
  for (const key of [localDraft, cloudDraft()]) createComposerDrafts.delete(key);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
});

describe("Create placement control", () => {
  it("uses Run on with a machine, without sending the Local draft or choosing an offline namesake", () => {
    const online = { hostId: "host-a", pairing: "pair-a", name: "Studio", connected: true };
    s.machines = [online, { ...online, hostId: "host-b", pairing: "pair-b", connected: false }, { ...online, hostId: "host-c", pairing: "pair-c", name: "Mine" }];
    s.owners = { "host-a": ORG, "host-b": ORG, "host-c": null };
    const picked = (name: string, size: number, id: string) => ({ id: `att-${id}`, name, mimeType: "image/png", size, kind: "image" as const, data: "", validation: { ok: true }, sourceRecoveryId: id });
    const plan = "66666666-6666-4666-8666-666666666661", film = "66666666-6666-4666-8666-666666666662";
    createComposerDrafts.set(localDraft, { text: "Fix the menu", json: null, attachments: [picked("plan.png", 3, plan), picked("film.png", 100_000_001, film), { ...picked("notes", 3, ""), sourceRecoveryId: undefined }], additionalDirectories: ["/other"] });
    render();
    expect(control()).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Run on"]');
    expect(trigger?.textContent).toBe("This Mac");
    act(() => { trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map(item => item.textContent)).toEqual(["This Mac", "Cloud", "Studio", "StudioOffline", "MineIn Personal"]);
    // Its workspaces would not show under this organization.
    expect(items[4]!.getAttribute("aria-disabled")).toBe("true");
    expect(items[3]!.getAttribute("aria-disabled")).toBe("true");
    act(() => items[2]!.click());
    expect(container.querySelector("[data-remote]")?.getAttribute("data-remote")).toBe("Studio");
    // A copy, which names the same bytes. On its computer it is another file, as each of these is there once.
    // One that is only a path on this Mac has none.
    const copy = createDrafts.get({ account: "me", hostId: "host-a", repositoryId: null })!;
    expect(copy).toEqual({ text: "Fix the menu", files: [{ attachmentId: expect.not.stringMatching(plan), name: "plan.png", mimeType: "image/png", size: 3, sourceRecoveryId: plan }] });
    expect(s.toastInfo).toHaveBeenCalledExactlyOnceWith("Files over 100 MB can’t go to another computer, so they stayed behind.");
    expect(createComposerDrafts.get(localDraft)?.draft).toMatchObject({ text: "Fix the menu", attachments: [{ name: "plan.png" }, { name: "film.png" }, { name: "notes" }] });
    expect(s.createCloud).not.toHaveBeenCalled();
    expect(s.settings.has("create:placement:v1")).toBe(false);
    // The computer is gone: Create is what it was, and has sent nothing.
    s.machines = [];
    render();
    expect(control()).not.toBeNull();
    createDrafts.clear();
  });

  it("says This Mac beside a computer set up on this Mac, unless it says why that one can't be chosen", () => {
    const here = { hostId: "host-a", pairing: "pair-a", name: "studio", connected: true, local: true as const };
    s.machines = [here, { ...here, hostId: "host-b", pairing: "pair-b", connected: false }, { ...here, hostId: "host-c", pairing: "pair-c", name: "Mine" },
      { ...here, hostId: "host-d", pairing: "pair-d", connected: false, paused: true }, { ...here, hostId: "host-e", pairing: "pair-e", connected: false, takenOff: true }];
    s.owners = { "host-a": ORG, "host-b": ORG, "host-c": null, "host-d": ORG, "host-e": ORG };
    render();
    act(() => { container.querySelector('[aria-label="Run on"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map(item => item.textContent)).toEqual(["This Mac", "Cloud", "studioThis Mac", "studioOffline", "MineIn Personal", "studioPaused by Zeros", "studioNot added"]);
    expect(items.map(item => item.getAttribute("aria-disabled"))).toEqual([null, null, null, "true", "true", "true", "true"]);
  });

  it("comes back to the chosen computer after Settings, also when Create was opened from a repository", () => {
    s.machines = [{ hostId: "host-a", pairing: "pair-a", name: "Studio", connected: true }];
    s.owners = { "host-a": ORG };
    let project: string | null = "local-zeros";
    s.dispatch.mockImplementation((action: { type: string; projectId?: string | null }) => { if (action.type === "OPEN_CREATE_PAGE") project = action.projectId ?? null; });
    render(project);
    act(() => { container.querySelector('[aria-label="Run on"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    act(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].at(-1)!.click());
    act(() => root!.unmount());
    root = createRoot(container);
    render(project);
    expect(container.querySelector("[data-remote]")?.getAttribute("data-remote")).toBe("Studio");
    // A repository opened from the sidebar after that is on this Mac again.
    render("local-zeros");
    expect(container.querySelector("[data-remote]")).toBeNull();
    s.dispatch.mockReset();
  });

  it("starts on the computer and repository of the workspace it is opened from", () => {
    const hostId = "33333333-3333-4333-8333-333333333333", key = `remote://${hostId}/44444444-4444-4444-8444-444444444444`;
    const studio = { hostId, pairing: "pair-a", name: "Studio", connected: true };
    s.machines = [{ ...studio, hostId: "host-b", pairing: "pair-b", name: "Other" }, studio];
    s.owners = { [hostId]: ORG };
    s.rows = [{ key, repository: { repositoryId: "web" } }];
    render(key);
    expect(container.querySelector("[data-remote]")?.getAttribute("data-remote")).toBe("Studio");
    expect(s.pick).toHaveBeenLastCalledWith(studio, { repositoryId: "web" });
    expect(s.dispatch).toHaveBeenCalledWith({ type: "OPEN_CREATE_PAGE", projectId: null });
    // Not paired any more: Create is what it was.
    s.machines = [];
    render(key);
    expect(container.querySelector("[data-remote]")).toBeNull();
    s.rows = [];
  });

  it("is a two-state This Mac / Cloud control at the end of the project row", () => {
    render();
    const list = control();
    expect(list).not.toBeNull();
    expect(list!.closest("[data-dispatcher-context]")).not.toBeNull();
    expect(tab("This Mac")?.getAttribute("aria-selected")).toBe("true");
    expect(tab("Cloud")?.getAttribute("aria-selected")).toBe("false");
  });

  it("keeps the selected side's tab state while its tooltip is closed and open", () => {
    render();
    const selected = tab("This Mac")!;
    expect(selected.getAttribute("data-state")).toBe("active");
    expect(tab("Cloud")!.getAttribute("data-state")).toBe("inactive");
    vi.useFakeTimers();
    try {
      act(() => {
        const move = new MouseEvent("pointermove", { bubbles: true });
        Object.defineProperty(move, "pointerType", { value: "mouse" });
        selected.dispatchEvent(move);
        vi.advanceTimersByTime(5_000);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(selected.parentElement?.getAttribute("data-state")).toMatch(/open/);
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain("This Mac");
    expect(selected.getAttribute("data-state")).toBe("active");
  });

  it("is hidden where cloud is off, and absent without unified-workspaces", () => {
    s.cloudFeature = false;
    render();
    expect(control()).toBeNull();
    s.cloudFeature = true;
    s.unified = false;
    render();
    expect(control()).toBeNull();
  });

  it("starts in the cloud when this Mac has no projects and remembers the last choice", () => {
    s.projects = s.projects.filter((project) => project.repoRoot.startsWith("cloud://"));
    render();
    expect(tab("Cloud")?.getAttribute("aria-selected")).toBe("true");
    press(tab("This Mac")!);
    expect(s.settings.get("create:placement:v1")).toBe("local");
    render();
    expect(tab("This Mac")?.getAttribute("aria-selected")).toBe("true");
  });

  it("starts on This Mac in the personal home even without local projects", () => {
    s.organization = { id: "local-personal", name: "Personal", isPersonal: true };
    s.projects = [];
    render();
    expect(tab("This Mac")?.getAttribute("aria-selected")).toBe("true");
  });

  it("lists only local projects on This Mac", () => {
    render();
    const trigger = container.querySelector('[aria-label="Choose project"]');
    expect(trigger?.textContent).toContain("Zeros");
    expect(container.querySelector("[data-composer]")?.getAttribute("data-composer")).toBe(localDraft);
  });

  it("carries the unsent prompt across a flip and back", () => {
    render();
    createComposerDrafts.set(localDraft, { text: "ship it", json: null, attachments: [] });
    press(tab("Cloud")!);
    expect(createComposerDrafts.get(cloudDraft())?.draft.text).toBe("ship it");
    expect(createComposerDrafts.get(localDraft)).toBeUndefined();
    expect(container.querySelector("[data-composer]")?.getAttribute("data-composer")).toBe(cloudDraft());
    press(tab("This Mac")!);
    expect(createComposerDrafts.get(localDraft)?.draft.text).toBe("ship it");
  });

  it("carries the agent choice to the cloud side only when cloud workspaces can run it", () => {
    const configuration = (agentId: string) => ({ selection: { agentId, agentName: agentId, model: null },
      effort: "high", fast: false, permissionMode: "auto", lastModeId: null });
    render();
    act(() => s.composerProps!.onConfigurationChange!(configuration("opencode")));
    press(tab("Cloud")!);
    // The cloud composer seeds its own default from the agents the cloud runs.
    expect(s.composerProps!.initialConfiguration).toBeUndefined();
    press(tab("This Mac")!);
    expect(s.composerProps!.initialConfiguration?.selection.agentId).toBe("opencode");
    act(() => s.composerProps!.onConfigurationChange!(configuration("claude")));
    press(tab("Cloud")!);
    expect(s.composerProps!.initialConfiguration?.selection.agentId).toBe("claude");
  });

  it("explains a blocked cloud side in the tray under the composer, with nothing above it", () => {
    s.settings.set("create:placement:v1", "cloud");
    s.cloudReason = "Creating a cloud workspace requires Pro.";
    render();
    const tray = container.querySelector("[data-composer-tray]");
    expect(tray?.textContent).toContain("Creating a cloud workspace requires Pro.");
    const composer = tray!.querySelector("[data-composer]")!;
    const status = tray!.querySelector('[role="status"]')!;
    expect(composer.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const section = container.querySelector('section[aria-label="Workspace prompt"]')!;
    expect(section.previousElementSibling?.hasAttribute("data-dispatcher-context")).toBe(true);
  });

  it("keeps the personal home's cloud side selectable with the existing reason", () => {
    s.organization = { id: "local-personal", name: "Personal", isPersonal: true };
    s.settings.set("create:placement:v1", "cloud");
    s.cloudReason = "Select an organization with Cloud access.";
    render();
    expect(tab("Cloud")?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector("[data-composer-tray]")?.textContent).toContain("Select an organization with Cloud access.");
    expect(container.querySelector("[data-composer]")?.getAttribute("data-composer")).toBe(
      createComposerDraftKey({ owner: "local", placement: "cloud", project: null }),
    );
  });
});

describe("Create links", () => {
  const link = (repository: string, branch: string | null = null) => act(() => requestCreateLink({ repository, branch }));

  it("chooses the linked Local repository and hands its branch to the source picker, creating nothing", () => {
    s.projects = [
      { id: "local-other", name: "Other", repoRoot: "/Users/me/other", repoSlug: "other", originUrl: "https://github.com/withso/other.git" },
      { id: "local-zeros", name: "Zeros", repoRoot: "/Users/me/zeros", repoSlug: "zeros", originUrl: "git@github.com:Withso/Zeros.git" },
    ];
    render();
    link("withso/zeros", "feature/x");
    expect(s.dispatch).toHaveBeenCalledWith({ type: "OPEN_CREATE_PAGE", projectId: "local-zeros" });
    expect(peekCreateLinkRequest()).toBeNull();
    expect(tab("This Mac")?.getAttribute("aria-selected")).toBe("true");
    expect(s.sourceProps?.branchRequest).toMatchObject({ branch: "feature/x", placement: "local", target: "local-zeros" });
    act(() => s.sourceProps!.onBranchRequestHandled((s.sourceProps!.branchRequest as { id: number }).id));
    expect(s.sourceProps?.branchRequest).toBeNull();
    expect(s.toastInfo).not.toHaveBeenCalled();
  });

  it("switches to Cloud for a repository only the cloud has, then chooses it and its branch", () => {
    render();
    link("withso/zeros", "feature/x");
    expect(tab("Cloud")?.getAttribute("aria-selected")).toBe("true");
    expect(s.selectComputerRepository).toHaveBeenCalledExactlyOnceWith("withso/zeros");
    expect(peekCreateLinkRequest()).toBeNull();
    expect(s.computerSources.at(-1)).toEqual({
      owner: "owner",
      base: { kind: "branch", branch: "refs/heads/feature/x", label: "feature/x", source: "github" },
    });
    expect(s.toastInfo).not.toHaveBeenCalled();
  });

  it("opens Create with a short note for a repository on neither side", () => {
    render();
    link("acme/unknown");
    expect(peekCreateLinkRequest()).toBeNull();
    expect(s.selectComputerRepository).not.toHaveBeenCalled();
    expect(s.toastInfo).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("acme/unknown"));
  });
});

describe("Create from a branch or pull request (⇧⌘N)", () => {
  it("opens This Mac's source picker for the routed repository", () => {
    requestCreateFromSource("local-zeros");
    render("local-zeros");
    expect(s.localSource?.openRequestId).toEqual(expect.any(Number));
    expect(peekCreateFromSourceRequest()).toBeNull();
  });

  it("opens the cloud source picker for a cloud repository", () => {
    requestCreateFromSource("cloud-zeros");
    render("cloud-zeros");
    expect(tab("Cloud")?.getAttribute("aria-selected")).toBe("true");
    expect(s.cloudSource?.openRequestId).toEqual(expect.any(Number));
    expect(peekCreateFromSourceRequest()).toBeNull();
  });

  it.each(["local", "cloud"] as const)("puts an issue from the %s source picker into the message", (placement) => {
    render(`${placement}-zeros`);
    const attach = vi.fn(), issue = { number: 128 } as never;
    s.composerProps!.issueRef!.current = attach;
    s[`${placement}Source`]!.issueActions!.onPick(issue);
    expect(attach.mock.calls).toEqual([[issue]]);
  });

  it("follows Create's own repository when the request names none", () => {
    requestCreateFromSource(null);
    render(null);
    expect(s.localSource?.openRequestId).toEqual(expect.any(Number));
  });

  it("opens the repository menu first when there is no repository", () => {
    s.organization = { id: "local-personal", name: "Personal", isPersonal: true };
    s.projects = [];
    requestCreateFromSource(null);
    render(null);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(peekCreateFromSourceRequest()).toBeNull();
  });
});

describe("Escape on the Create page", () => {
  const escape = (target: EventTarget = document.body) => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { target.dispatchEvent(event); });
    return event;
  };

  it("leaves the prompt first, then goes back with the draft kept", () => {
    render();
    createComposerDrafts.set(localDraft, { text: "half a thought", json: null, attachments: [] });
    const prompt = container.querySelector<HTMLTextAreaElement>("[data-composer]")!;
    prompt.focus();
    escape(prompt);
    expect(document.activeElement).not.toBe(prompt);
    expect(s.goBack).not.toHaveBeenCalled();
    expect(escape().defaultPrevented).toBe(true);
    expect(s.goBack).toHaveBeenCalledTimes(1);
    expect(createComposerDrafts.get(localDraft)?.draft.text).toBe("half a thought");
  });

  it("closes a shown attachment preview before going back", () => {
    render();
    const open = [...container.querySelectorAll("button")].find((button) => button.textContent === "Open notes.md")!;
    act(() => { open.click(); });
    expect(container.querySelector('[aria-label="Attachment preview"]')).not.toBeNull();
    escape();
    expect(container.querySelector('[aria-label="Attachment preview"]')).toBeNull();
    expect(s.goBack).not.toHaveBeenCalled();
    escape();
    expect(s.goBack).toHaveBeenCalledTimes(1);
  });

  it("leaves Escape to an open menu or dialog, and does nothing while hidden", () => {
    render();
    const menu = document.body.appendChild(document.createElement("div"));
    menu.setAttribute("role", "menu");
    escape();
    menu.remove();
    expect(s.goBack).not.toHaveBeenCalled();
    act(() => {
      root?.render(
        createElement(TooltipProvider, null,
          createElement(DispatcherPage, { active: false, onOpenProject: noop, onOpenGithubProject: noop, onQuickStart: noop })),
      );
    });
    escape();
    expect(s.goBack).not.toHaveBeenCalled();
  });
});

describe("Create in the cloud hands the prompt to the new workspace's chat", () => {
  const WORKSPACE = "33333333-3333-4333-8333-333333333333";
  const folder = `cloud://${ORG}/${WORKSPACE}`;
  const submit = () => {
    s.settings.set("create:placement:v1", "cloud");
    render();
    const saved = createComposerDrafts.set(cloudDraft(), { text: "Reply with exactly: pong", json: null, attachments: [] })!;
    const payload: DispatcherCreatePayload = {
      serialized: { isEmpty: false, segments: [{ type: "text", text: "Reply with exactly: pong" }], displayText: "Reply with exactly: pong", attachments: [], json: null },
      selection: { agentId: "claude", agentName: "Claude Code", model: null },
      effort: "high", fast: false, permissionMode: "auto", lastModeId: null, additionalDirectories: [],
      draft: { key: cloudDraft(), revision: saved.revision },
    } as unknown as DispatcherCreatePayload;
    let resolve!: (document: unknown) => void;
    s.createCloud.mockReturnValue(new Promise(done => { resolve = done; }));
    let created!: Promise<void>;
    act(() => { created = (s.composerProps as unknown as { onCreate: (payload: DispatcherCreatePayload) => Promise<void> }).onCreate(payload); });
    expect(s.createCloud).toHaveBeenCalledTimes(1);
    return async () => {
      await act(async () => {
        resolve({ id: WORKSPACE, organizationId: ORG });
        await created;
      });
    };
  };
  const actions = () => s.dispatch.mock.calls.map(([action]) => action as { type: string; chat?: { folder: string }; openWorkspace?: unknown; chats?: { folder: string }[] });

  it("starts the workspace from the branch chosen in Merge into", async () => {
    s.settings.set("create:placement:v1", "cloud");
    render();
    expect(s.cloudTarget?.value).toBeNull();
    act(() => s.cloudTarget!.onChange("release"));
    expect(s.cloudTarget?.value).toBe("release");
    s.createCloud.mockRejectedValue(new Error("Fixture ended"));
    await act(async () => { await (s.composerProps as unknown as { onCreate: (payload?: DispatcherCreatePayload) => Promise<void> }).onCreate(); });
    expect(s.createCloud).toHaveBeenCalledWith(expect.objectContaining({ repository: { owner: "withso", name: "zeros" }, baseBranch: "release" }), "code", undefined);
  });

  it("opens the chat when the first workspace replaces the empty-home Create before the create confirms", async () => {
    const confirm = submit();
    // The shell shows Create in place of an empty Dashboard; the new workspace's
    // project ends that, so Create unmounts although the person navigated nowhere.
    act(() => root?.render(null));
    await confirm();
    const added = actions().find(action => action.type === "ADD_CHAT");
    expect(added?.chat?.folder).toBe(folder);
    expect(added?.openWorkspace).toBeTruthy();
    expect(actions().map(action => action.type)).toContain("REQUEST_AUTO_SEND");
    expect(createComposerDrafts.get(cloudDraft())).toBeUndefined();
  });

  it("keeps the prompt in a chat of the workspace without opening it once the person has moved on", async () => {
    const confirm = submit();
    act(() => root?.render(null));
    act(() => useWorkspaceStore.setState(state => ({ navigationVersion: (state.navigationVersion ?? 0) + 1 })));
    await confirm();
    expect(actions().some(action => action.type === "ADD_CHAT" || action.type === "OPEN_WORKSPACE")).toBe(false);
    const merged = actions().find(action => action.type === "MERGE_CHATS");
    expect(merged?.chats?.[0]?.folder).toBe(folder);
    expect(actions().map(action => action.type)).toEqual(expect.arrayContaining(["SET_CHAT_DRAFT", "REQUEST_AUTO_SEND"]));
    expect(createComposerDrafts.get(cloudDraft())).toBeUndefined();
  });

  it("puts the workspace in the section chosen in Create, for the owner that was shown then", async () => {
    const week = make("This week");
    openCreateSection(week.id);
    const confirm = submit();
    const section = s.createCloud.mock.calls[0]![2] as { id: string; place(key: string): void };
    expect(section.id).toBe(week.id);
    // Another organization doesn't change where it goes.
    act(() => { setShownSections({ owner: "other", onPage: true, onScreen: true }); });
    section.place(folder);
    expect(ownSections("local")[0]!.workspaceIds).toEqual([folder]);
    await confirm();
    expect(s.watchOutcome).toHaveBeenCalledWith(expect.objectContaining({ sectionId: week.id }));
    // The next workspace starts at None.
    act(() => setShownSections({ owner: "local", onPage: true, onScreen: true }));
    render();
    expect(container.querySelector("[data-create-section-trigger]")?.getAttribute("aria-label")).toBe("Section: None");
  });

  it("leaves the section of the next workspace alone when the cloud answers late", async () => {
    const week = make("This week"), waiting = make("Waiting");
    openCreateSection(week.id);
    const confirm = submit();
    act(() => root?.render(null));
    act(() => {
      openCreateSection(waiting.id);
      useWorkspaceStore.setState(state => ({ activePage: "create", navigationVersion: (state.navigationVersion ?? 0) + 1 }));
    });
    render();
    await confirm();
    expect(container.querySelector("[data-create-section-trigger]")?.getAttribute("aria-label")).toBe("Section: Waiting");
  });

  describe("after leaving Create and coming back to the same draft", () => {
    const page = () => s.composerProps as unknown as { busy: boolean; onCreate: (payload?: DispatcherCreatePayload) => Promise<void> };
    const leave = () => act(() => {
      root?.render(null);
      useWorkspaceStore.setState(state => ({ navigationVersion: (state.navigationVersion ?? 0) + 1 }));
    });

    it("waits for the request an earlier page sent, then opens its chat once", async () => {
      const confirm = submit();
      leave();
      render();
      expect(page().busy).toBe(true);
      await act(async () => { await page().onCreate(); });
      expect(s.createCloud).toHaveBeenCalledTimes(1);
      await confirm();
      expect(actions().filter(action => action.type === "ADD_CHAT")).toHaveLength(1);
      expect(actions().filter(action => action.type === "REQUEST_AUTO_SEND")).toHaveLength(1);
      expect(page().busy).toBe(false);
      expect(createComposerDrafts.get(cloudDraft())).toBeUndefined();
    });

    it("keeps words written since and does not open over them", async () => {
      const confirm = submit();
      leave();
      render();
      act(() => { createComposerDrafts.set(cloudDraft(), { text: "A newer prompt", json: null, attachments: [] }); });
      await confirm();
      expect(actions().some(action => action.type === "ADD_CHAT")).toBe(false);
      expect(actions().filter(action => action.type === "MERGE_CHATS")).toHaveLength(1);
      expect(createComposerDrafts.get(cloudDraft())?.draft.text).toBe("A newer prompt");
      expect(page().busy).toBe(false);
    });

    it.each(["release", null])("retries an unconfirmed Create on the branch it shows (Merge into: %s)", async branch => {
      s.settings.set("create:placement:v1", "cloud");
      render();
      if (branch) act(() => s.cloudTarget!.onChange(branch));
      let refuse!: (error: Error) => void;
      s.createCloud.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
      let sent!: Promise<void>;
      act(() => { sent = page().onCreate(); });
      leave();
      render();
      expect(s.cloudTarget).toMatchObject({ value: branch, disabled: true });
      await act(async () => { refuse(new Error("Connection lost")); await sent; });
      expect(s.cloudTarget).toMatchObject({ value: branch, disabled: false });
      s.createCloud.mockRejectedValue(new Error("Connection lost"));
      await act(async () => { await page().onCreate(); });
      const bodies = s.createCloud.mock.calls.map(([{ onNotice: _, ...input }]) => input);
      expect(bodies[0]).toMatchObject(branch ? { baseBranch: branch } : { repository: { owner: "withso", name: "zeros" } });
      expect(bodies[1]).toEqual(bodies[0]);
      // Another branch, chosen now, is another request.
      act(() => s.cloudTarget!.onChange("next"));
      await act(async () => { await page().onCreate(); });
      expect(s.createCloud.mock.calls[2]![0]).toMatchObject({ baseBranch: "next" });
      expect(s.createCloud.mock.calls[2]![0].idempotencyKey).not.toBe(bodies[0]!.idempotencyKey);
    });

    const picker = () => container.querySelector<HTMLButtonElement>("[data-create-section-trigger]")!;
    const shown = () => [picker().getAttribute("aria-label"), picker().disabled];
    const section = (call: number) => s.createCloud.mock.calls[call]![2] as { id: string; place(key: string): void };

    it("keeps the section, branch and request through Home, This Mac and back, and a retry", async () => {
      const week = make("This week");
      make("Waiting");
      s.settings.set("create:placement:v1", "cloud");
      openCreateSection(week.id);
      render();
      act(() => {
        s.cloudTarget!.onChange("release");
        createComposerDrafts.set(cloudDraft(), { text: "Repair the checkout page", json: null, attachments: [] });
      });
      let refuse!: (error: Error) => void;
      s.createCloud.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
      let sent!: Promise<void>;
      act(() => { sent = page().onCreate(); });
      expect(shown()).toEqual(["Section: This week", true]);
      leave();
      act(() => openCreateSection());
      render();
      expect(shown()).toEqual(["Section: This week", true]);
      press(tab("This Mac")!);
      expect(shown()).toEqual(["Section: None", false]);
      press(tab("Cloud")!);
      expect(shown()).toEqual(["Section: This week", true]);
      await act(async () => { refuse(new Error("Connection lost")); await sent; });
      expect(shown()).toEqual(["Section: This week", false]);
      // Answered, so its words go along to This Mac and back.
      press(tab("This Mac")!);
      expect(createComposerDrafts.get(localDraft)?.draft.text).toBe("Repair the checkout page");
      expect(shown()).toEqual(["Section: This week", false]);
      press(tab("Cloud")!);
      expect([shown(), s.cloudTarget!.value]).toEqual([["Section: This week", false], "release"]);
      s.createCloud.mockRejectedValue(new Error("Connection lost"));
      await act(async () => { await page().onCreate(); });
      const [first, second] = s.createCloud.mock.calls.map(([{ onNotice: _, ...input }]) => input);
      expect(s.createCloud).toHaveBeenCalledTimes(2);
      expect(second).toEqual(first);
      expect(second).toMatchObject({ baseBranch: "release", idempotencyKey: expect.any(String) });
      expect([section(0).id, section(1).id]).toEqual([week.id, week.id]);
    });

    it("shows the section it was sent with until it is answered, whatever + was pressed since", async () => {
      const week = make("This week"), waiting = make("Waiting");
      openCreateSection(week.id);
      const confirm = submit();
      for (const id of [waiting.id, null]) {
        leave();
        act(() => openCreateSection(id));
        render();
        expect(shown()).toEqual(["Section: This week", true]);
      }
      act(() => openCreateSection(waiting.id));
      expect(shown()).toEqual(["Section: This week", true]);
      section(0).place(folder);
      expect(ownSections("local").map(row => row.workspaceIds)).toEqual([[folder], []]);
      act(() => { createComposerDrafts.set(cloudDraft(), { text: "A newer prompt", json: null, attachments: [] }); });
      await confirm();
      expect(s.createCloud).toHaveBeenCalledTimes(1);
      expect(shown()).toEqual(["Section: Waiting", false]);
    });

    it("leaves This Mac free, and does not copy a sent prompt to it", async () => {
      const confirm = submit();
      leave();
      render();
      expect(page().busy).toBe(true);
      press(tab("This Mac")!);
      expect(page().busy).toBe(false);
      expect(createComposerDrafts.get(localDraft)).toBeUndefined();
      await confirm();
    });
  });

  it("never pulls another organization into the chat and keeps the prompt in Create", async () => {
    const confirm = submit();
    s.organization = { id: "44444444-4444-4444-8444-444444444444", name: "Other", isPersonal: false, workspaceCapabilities: { local: false, cloud: true } };
    await confirm();
    expect(actions().some(action => ["ADD_CHAT", "MERGE_CHATS", "SET_CHAT_DRAFT", "REQUEST_AUTO_SEND"].includes(action.type))).toBe(false);
    expect(s.watchOutcome).toHaveBeenCalledWith(expect.objectContaining({ backgroundOrganization: "Withso" }));
    expect(createComposerDrafts.get(cloudDraft())?.draft.text).toBe("Reply with exactly: pong");
  });
});

const make = (name: string, owner = "local"): OwnSection => {
  const made = createOwnSection(owner, name);
  if (!made.ok) throw new Error(made.reason);
  return made.value;
};

describe("Create's Section", () => {
  const picker = () => container.querySelector<HTMLButtonElement>("[data-create-section-trigger]");
  const menu = () => {
    act(() => { picker()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    return [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
  };

  it("is there once the person has a section, starts at None, and takes the choice", () => {
    render();
    expect(picker()).toBeNull();
    act(() => { make("This week"); make("Waiting"); });
    expect(picker()?.getAttribute("aria-label")).toBe("Section: None");
    const rows = menu();
    expect(rows.map(row => [row.textContent, row.getAttribute("aria-checked")])).toEqual([["None", "true"], ["This week", "false"], ["Waiting", "false"]]);
    act(() => rows[2]!.click());
    expect(picker()?.getAttribute("aria-label")).toBe("Section: Waiting");
    const [none] = menu();
    act(() => none!.click());
    expect(picker()?.getAttribute("aria-label")).toBe("Section: None");
  });

  it("follows the + it was opened from, also while it is open, and is still there after a look at Settings", () => {
    const week = make("This week"), waiting = make("Waiting");
    openCreateSection(week.id);
    render("local-zeros");
    expect(picker()?.getAttribute("aria-label")).toBe("Section: This week");
    act(() => openCreateSection(waiting.id));
    expect(picker()?.getAttribute("aria-label")).toBe("Section: Waiting");
    // A repository's own + outside the sections.
    act(() => openCreateSection(null));
    expect(picker()?.getAttribute("aria-label")).toBe("Section: None");
    act(() => openCreateSection(week.id));
    act(() => root!.unmount());
    root = createRoot(container);
    render("local-zeros");
    expect(picker()?.getAttribute("aria-label")).toBe("Section: This week");
  });

  it("reads None for a section that is deleted, and offers only the shown owner's", () => {
    const week = make("This week");
    make("Launch", "other");
    openCreateSection(week.id);
    render();
    act(() => setShownSections({ owner: "other", onPage: true, onScreen: true }));
    expect(picker()?.getAttribute("aria-label")).toBe("Section: None");
    expect(menu().map(row => row.textContent)).toEqual(["None", "Launch"]);
    act(() => setShownSections({ owner: "local", onPage: true, onScreen: true }));
    expect(picker()?.getAttribute("aria-label")).toBe("Section: This week");
    act(() => { deleteOwnSection("local", week.id); });
    expect(picker()).toBeNull();
  });

  it("keeps the choice over a look at another computer, which has no sections", () => {
    s.machines = [{ hostId: "host-a", pairing: "pair-a", name: "Studio", connected: true }];
    s.owners = { "host-a": ORG };
    openCreateSection(make("This week").id);
    render();
    const runOn = (name: string) => {
      act(() => { container.querySelector('[aria-label="Run on"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      act(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent!.startsWith(name))!.click());
    };
    runOn("Studio");
    expect(container.querySelector("[data-remote]")).not.toBeNull();
    expect(picker()).toBeNull();
    runOn("This Mac");
    expect(picker()?.getAttribute("aria-label")).toBe("Section: This week");
  });

  it("has a search once there are many, which ↓ leaves for the first match", () => {
    for (const name of ["One", "Two", "Three", "Four", "Fifth"]) make(name);
    render();
    menu();
    const search = document.querySelector<HTMLInputElement>('[aria-label="Search sections"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "t");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect([...document.querySelectorAll('[role="menuitemradio"]')].map(row => row.textContent)).toEqual(["Two", "Three", "Fifth"]);
    act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(document.activeElement?.textContent).toBe("Two");
    act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(picker()?.getAttribute("aria-label")).toBe("Section: Two");
    // ↵ with nothing typed keeps the choice, not None above it.
    menu();
    act(() => { document.querySelector('[aria-label="Search sections"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(document.querySelector('[aria-label="Search sections"]')).toBeNull();
    expect(picker()?.getAttribute("aria-label")).toBe("Section: Two");
  });
});
