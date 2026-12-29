// ──────────────────────────────────────────────────────────
// Customize redesign (dev channel, `customize-redesign`)
// ──────────────────────────────────────────────────────────
//
// "Install MCPs for [This computer | Myself | <Org> | Repositories ›]": the
// view picks the list, Needs attention and where Add saves. Rows open a
// non-modal side drawer (D46) that is tied to the row's owner: the Mac engine
// connection for This computer rows, the exact account/organization read key
// for Myself and organization rows. The last view is remembered per
// organization (`customize:view:<orgId|local>`), bounded and pruned.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Download, Lock, Plus, RefreshCw } from "lucide-react";
import { Badge } from "../../../shared/ui/primitives/badge";

import { cn } from "../../../shared/ui/cn";
import { Button } from "../../../shared/ui/primitives/button";
import { Switch } from "../../../shared/ui/primitives/switch";
import { Tabs, TabsList, TabsTrigger } from "../../../shared/ui/primitives/tabs";
import { ListRow } from "../../../shared/ui/primitives/list-row";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { SkeletonLine } from "../../../shared/ui/primitives/skeleton";
import { EmptyState } from "../../../shared/ui/layout/empty-state";
import { toast } from "../../../shared/ui/primitives/elements";
import { SideDrawer, sideDrawerMode } from "../../../shared/ui/primitives/side-drawer";
import { useElementWidth } from "../../../shared/ui/use-element-width";
import { useScrollMemoryRef } from "../../../shell/scroll-memory";
import { getSetting, removeSetting, setSetting } from "../../../platform/settings";
import { isFeatureEnabled } from "../../../config/release-channel";
import { revealInFinder } from "../../../platform/app";
import { bridgeMcpValidateWorkingDirectory, workspaceOp } from "../../../platform/bridge/workspace-bridge";
import { runtimeExecutionKey } from "../../../platform/bridge/ws-client";
import { useProjects } from "../../../state/use-projects";
import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { useAuth } from "../../auth/use-auth";
import { useActiveOrganization, useTeams } from "../../team/team-store";
import { usableCloudOrganization } from "../../team/cloud-owner";
import { cloudMcpRecoverySnapshot, consumeCloudMcpRecovery, subscribeCloudMcpRecovery } from "../../agent/cloud-failure-navigation";
import { forgetRemovedCloudMcp, rememberRemovedCloudMcp } from "../mcp-removed-servers";
import { SettingsList } from "../../settings/settings-ui";
import { CUSTOMIZE_CATEGORIES, decodeCustomizeSelection, type CustomizeCategory } from "../customize-model";
import { prefetchExtensions } from "../extensions-cache";
import { saveMcpDraft, type McpSecretChanges } from "../mcp-form-save";
import { mcpConnectionCache, mcpConnectionKey, rememberMcpConnection } from "../mcp-connection-status";
import { addCloudMcpAccount, cloudMcpCache, probeCloudMcp, readCloudMcp, readCloudMcpRemoval, removeCloudMcpAccount, setCloudMcpLogo, setCloudMcpRequired, setCloudMcpUsedIn, signOutCloudMcpAccount, updateCloudMcpAccount } from "../mcp-cloud-api";
import type { McpAccountsActions } from "./mcp-accounts-section";
import { GithubConnectionRequiredError } from "../github-connection-error";
import type { McpProbeResult } from "../mcp-server-editor";
import { asString, isEnabled, transportOf, withToggled, withToolDisabled, type Draft, type RawServer } from "../mcp-server-model";
import {
  checkoutRepository,
  customizeOwnerSettingKeys,
  customizePlacementKey,
  customizeViewKey,
  customizeViewOwner,
  CUSTOMIZE_VIEW_OWNERS_KEY,
  skillsRepoRoot,
  decodeMovedToMyself,
  MOVED_TO_MYSELF_KEY,
  rememberMovedToMyself,
  settledMovedToMyself,
  decodeGithubPlacement,
  findDuplicateAddress,
  githubRepoOfView,
  githubRepositoryOfRemote,
  isCloudView,
  localRepoOfView,
  pruneViewOwners,
  rememberViewOwner,
  resolveCustomizeView,
  viewLabel,
  viewsNeedingAttention,
  type CustomizeViewId,
  type GithubPlacement,
  type McpAddressEntry,
} from "./customize-view-model";
import { CustomizeViewPicker } from "./customize-view-picker";
import { McpServerDrawerContent, statusLine, type McpServerDrawerActions } from "./mcp-server-drawer";
import { McpNoBrowserSignInDialog } from "./mcp-no-browser-sign-in";
import { McpAddDrawerContent } from "./mcp-add-drawer";
import { ListSection } from "./list-section";
import { CUSTOMIZE_ROW, CUSTOMIZE_ROW_QUIET_TEXT } from "./row-text";
import { NoticeCard } from "./notice-card";
import { McpLogo, useMcpLogoRefresh, type McpLogoSource } from "./mcp-logo";
import { MCP_THIS_COMPUTER_LOGO_PLACE, mcpCustomLogos, mcpOrganizationLogoPlace, mcpRepositoryLogoPlace } from "./mcp-custom-logos";
import { mcpDisplayName } from "./mcp-logo-catalog";
import { useCustomizeSkills } from "./skills-tab";
import { useMcpSignIn, type McpSignInTarget } from "./mcp-sign-in";
import { changeLocalMcpAccount, localAccountServerId, localMcpAccountsSnapshot, refreshLocalMcpAccounts, useLocalMcpAccounts, type LocalMcpAccountChange } from "./mcp-local-accounts";
import { signInAccount as accountOfSignIn } from "./mcp-accounts-model";
import { useCloudMcpLogPlaces, useCloudMcpLogs } from "./mcp-cloud-logs";
import { attentionText, cloudMcpCallbackUrl, localUsedInChoices, mcpSourceText, moveNameClash, NEW_SERVER_TOOL_RULES, signInDraft, switchesToSignIn, thisComputerOnly, editableToolRules, toolAccessEnforced, toolText, withGroupMode, withToolMode, type McpToolGroup, type McpToolMode, type McpToolRules } from "./mcp-drawer-model";
import {
  canSwitchLocalUsedIn,
  canSwitchUsedIn,
  cloudCheckChanged,
  deleteCloudServer,
  foundServerEntry,
  GATEWAY_PAUSED,
  localUsedInRepositories,
  localViewRoots,
  markLocalUsedHere,
  moveCloudServerToLocal,
  moveLocalServerToCloud,
  prepareLocalConnectionSave,
  repositoryViewRows,
  restoreCloudServer,
  restoreLocalServer,
  rowOrigin,
  setMemberUse,
  setMemberToolRules,
  setRepositoryAccount,
  setServerNewRepositories,
  setServerUsedIn,
  setLocalServerLogo,
  usedInRepository,
  useCloudMcpSource,
  useCloudRepositories,
  useLocalExtraRows,
  useLocalMcpSource,
  useLocalUsedIn,
  writeCloudServer,
  createUsedIn,
  shareCloudServer,
  writeLocalServer,
  type McpRow,
  checkedRow as checkedRowOf,
} from "./mcp-view-sources";
import { requestUserSettingsSection } from "../../settings/settings-navigation";
import { useWorkspaceStore } from "../../../state/workspace-store";

const CATEGORY_LABELS: Record<CustomizeCategory, string> = { mcp: "MCP servers", skills: "Skills" };
const SELECTION_SETTING_KEY = "customize:selection";
/** How long a removal's Undo stays offered (D39). */
const UNDO_TOAST_MS = 6000;
const LOGO_NOT_SAVED = "Added, but its logo wasn’t saved. Change it in its drawer.";
/** A This computer command server the engine can start once for Retry (not one it launches to listen). */
const localCommandRetry = (row: McpRow) => (row.storage === "local" || row.storage === "repo-local")
  && transportOf(row.server) === "stdio" && !asString(row.server.listen_url);
const logoEntry = (row: McpRow) => ({ name: asString(row.server.name), logo: row.customLogo ?? null });
const USER_SKILLS_QUERY = { category: "skills", provider: "zeros" } as const;

/** The status dot before a row's status (Set-Prop-customize-mcp): grey for a quiet row (G1). */
const STATUS_DOT: Record<McpRow["tone"], string> = {
  neutral: "bg-fg3",
  success: "bg-green-text",
  warning: "bg-yellow-text",
  error: "bg-red-text",
};

/** Every row's dot, found and inherited ones included (Cust-MCP-Scope #2):
 * amber while its sign-in waits or the gateway pauses it (Cust-MCP-Page-states #3),
 * grey on saved settings offline (#2), else its tone. */
export function rowDot(row: Pick<McpRow, "status" | "tone">, state: { waiting?: boolean; saved?: boolean } = {}): string {
  if (state.waiting || row.status === GATEWAY_PAUSED) return STATUS_DOT.warning;
  return state.saved ? STATUS_DOT.neutral : STATUS_DOT[row.tone];
}

/** This computer names a tool gateway that couldn't start whenever the engine
 * reports one, whatever its servers are (Cust-MCP-Page-states #3). */
export function showGatewayError(view: CustomizeViewId, gatewayError: string | null): boolean {
  return view === "local" && !!gatewayError;
}

/** A shared server waiting only for your own sign-in (not its own client or
 * callback) still works for everyone else. */
function waitsForOwnSignIn(row: McpRow): boolean {
  return row.storage === "cloud" && row.owner === "organization" && row.needsAttention
    && row.status.action === "connect" && (!row.status.signIn || row.status.signIn === "expired");
}

/** Such a server listed again under Servers, as everyone has it: its last
 * check's tools, else that each member signs in (Cust-MCP-Scope #3). */
export function sharedListing(row: McpRow): McpRow {
  const check = row.cloud?.lastCheck;
  const toolCount = check?.status === "connected" ? check.toolCount : undefined;
  const status: McpRow["status"] = toolCount !== undefined
    ? { label: "Connected", hint: "", tone: "success" }
    : { label: "Each member signs in", hint: "", tone: "neutral" };
  const { toolCount: _own, ...rest } = row;
  return { ...rest, status, tone: status.tone, needsAttention: false, ...(toolCount !== undefined ? { toolCount } : {}) };
}

/** The first-run offer: how many servers other tools have, and where. */
export function importOfferText(found: readonly Pick<McpRow, "server" | "source">[]): { title: string; names: string } {
  const tools = [...new Set(found.map((row) => row.source.replace(/^From /, "")))];
  const where = tools.length > 2 ? `${tools.slice(0, -1).join(", ")} and ${tools.at(-1)}` : tools.join(" and ");
  const names = [...new Set(found.map((row) => mcpDisplayName(row.server)))];
  return {
    title: `${found.length} ${found.length === 1 ? "server" : "servers"} found in ${where}`,
    names: names.length > 4 ? `${names.slice(0, 4).join(", ")} and ${names.length - 4} more` : names.join(", "),
  };
}

/** A removed server's drawer changes nothing (Cust-MCP-Roles #3). */
const REMOVED_ACTIONS: McpServerDrawerActions = {
  onToggle: () => {}, onToolChange: () => {}, onSaveConnection: async () => false,
  onRemove: () => {}, onSignIn: () => {}, onCancelSignIn: () => {},
};

/** The toast after Remove, by where the server lived (Cust-MCP-Accounts #4). */
export function removedToastText(row: Pick<McpRow, "server" | "storage" | "owner" | "repository" | "repoRoot">, organizationName: string | null): string {
  const name = mcpDisplayName(row.server) || asString(row.server.name) || "MCP server";
  if (row.storage === "cloud") {
    if (row.repository) return `${name} removed from ${row.repository}`;
    if (row.owner === "organization") return `${name} removed for everyone in ${organizationName ?? "your organization"}`;
    return `${name} removed from all your computers and cloud chats`;
  }
  return `${name} removed from ${row.repoRoot ? "this checkout" : "this computer"}`;
}

/** Whether a member's own Use switch of an organization server stays put: an
 * admin turned it off for everyone, admins require it (D81), or the person's
 * own copy of its name is off (D57), which they change on their own row. */
export function memberUseLocked(row: Pick<McpRow, "server" | "offByCopy"> & { cloud?: Pick<NonNullable<McpRow["cloud"]>, "required"> }): boolean {
  return !isEnabled(row.server) || row.cloud?.required === true || row.offByCopy === true;
}

/** A repository view lists what agents get there (D42): a server off
 * everywhere isn't, so it stays in its own view (Cust-MCP-Repo-view #2). */
const getsHere = (row: McpRow) => isEnabled(row.server);

/** A row's one-line status: what it has when connected ("2 accounts · 24
 * tools"), else its state. */
export function rowStatusText(row: Pick<McpRow, "status" | "tone" | "toolCount" | "server" | "memberOff" | "notUsedHere" | "notRunning" | "cloud">
  & Partial<Pick<McpRow, "storage" | "owner" | "movedToCloud" | "thisComputer">>): string {
  // Who sets a managed server (Cust-MCP-Repos #3).
  if (row.storage === "inherited") return row.status.label;
  // Only repository views mark it, after the row's origin: "Myself · off in this repository" (Cust-MCP-Repo-view #2).
  if (row.notUsedHere) return "off in this repository";
  if (row.notRunning || (row.memberOff && isEnabled(row.server))) return statusLine(row);
  if (!isEnabled(row.server)) return "Off";
  if (row.tone === "warning" || row.tone === "error") return attentionText(row);
  // A command server starts with each chat; its last tool count, if known.
  if (transportOf(row.server) === "stdio") return row.toolCount ? `${toolText(row.toolCount)} · starts with each chat` : "Starts with each chat";
  if (row.tone !== "success") return statusLine(row);
  const accounts = row.cloud?.accounts?.length ?? 0;
  const parts = [
    accounts > 1 ? `${accounts} accounts` : null,
    // A last check that found none says so: "0 tools".
    row.toolCount !== undefined ? toolText(row.toolCount) : null,
  ].filter((part): part is string => !!part);
  return parts.length ? parts.join(" · ") : row.status.label;
}

type ListGroup = { title: string; rows: McpRow[]; meta?: string; note?: string };

/** One line under "Install MCPs for": who gets this view's servers (Cust-MCP-Scope, Cust-MCP-Repo-view). */
export function viewDescription(view: CustomizeViewId, organizationName: string | null): string {
  if (view === "local") return "Only on this computer, in every organization. Cloud chats don’t get them.";
  if (view === "user") return "Yours. They run on this computer and in your cloud chats.";
  if (view === "org") return `Shared with everyone in ${organizationName ?? "your organization"}.`;
  return "Everything agents get in this repository. Add puts a server here only.";
}

/** Who gets a server added in a view, after "Adds to <view>:" (Cust-MCP-Add). */
export function addTargetHint(view: CustomizeViewId, organizationName: string | null): string {
  if (view === "local") return "only on this computer, in every organization.";
  if (view === "user") return "runs on this computer and in your cloud chats.";
  if (view === "org") return `everyone in ${organizationName ?? "your organization"} gets it.`;
  return "only chats in this repository get it.";
}

function subscribeOnline(listener: () => void): () => void {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => { window.removeEventListener("online", listener); window.removeEventListener("offline", listener); };
}
const onlineSnapshot = () => typeof navigator === "undefined" || navigator.onLine !== false;

/** The projects with a checkout on this computer. */
export function localProjects<T extends { repoRoot: string }>(projects: readonly T[]): T[] {
  return projects.filter((project) => !isCloudWorkspace(project.repoRoot));
}

/** ↑ ↓ Home End move between the server rows of the page, in order, across
 * its groups (Cust-Keyboard). Returns the row focused, if any. */
export function moveRowFocus(container: HTMLElement | null, from: Element, key: string): HTMLElement | null {
  if (!container || !["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return null;
  const rows = [...container.querySelectorAll<HTMLElement>("[data-customize-row]")];
  if (!rows.length) return null;
  const index = rows.indexOf(from as HTMLElement);
  const next = key === "Home" ? rows[0]
    : key === "End" ? rows.at(-1)
      : key === "ArrowDown" ? rows[Math.min(rows.length - 1, index + 1)]
        : rows[Math.max(0, index - 1)];
  next?.focus();
  return next ?? null;
}

type Opened = { kind: "server"; owner: string; key: string } | { kind: "add"; owner: string; view: CustomizeViewId; step?: "import" };

/** The open pages' moved-key states: a save reaches every page, not only the one that saved. */
const movedToCloudListeners = new Set<(keys: readonly string[]) => void>();
function saveMovedToMyself(change: (keys: readonly string[]) => readonly string[]): void {
  const next = change(decodeMovedToMyself(getSetting<unknown>(MOVED_TO_MYSELF_KEY, [])));
  setSetting(MOVED_TO_MYSELF_KEY, next);
  for (const listener of movedToCloudListeners) listener(next);
}

/** The redesigned Customize page (dev channel). */
export function CustomizeRedesign({ surfaceActive = true }: { surfaceActive?: boolean }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const width = useElementWidth(hostRef, { enabled: surfaceActive });
  const mode = sideDrawerMode(width);

  // ── Tabs ──
  const [selection, setSelection] = useState(() => decodeCustomizeSelection(getSetting(SELECTION_SETTING_KEY, null)));
  const category = selection.category;

  // ── Owner, account and connectivity ──
  const organization = useActiveOrganization();
  const { me } = useTeams();
  const auth = useAuth();
  const signedIn = auth.status === "authenticated";
  // The owner the control plane keeps MCP servers for: an organization, or a
  // default organization while its cloud is offered with Pro.
  const cloudOrganization = usableCloudOrganization(organization);
  const organizationName = cloudOrganization?.name ?? null;
  const canAdmin = cloudOrganization?.role === "owner" || cloudOrganization?.role === "admin";
  // D90: signed in to an organization Zeros keeps no servers for (personal, no
  // Pro). Only This computer opens; Myself and the organization come with cloud.
  // Signed out, Myself stays and asks to sign in.
  const noCloud = signedIn && !!me && !cloudOrganization;
  const online = useSyncExternalStore(subscribeOnline, onlineSnapshot, onlineSnapshot);
  // Repositories on this computer only: a cloud project's root would route
  // its settings reads and writes to that workspace's VM.
  const { projects: allProjects } = useProjects();
  const projects = useMemo(() => localProjects(allProjects), [allProjects]);
  const viewOwner = customizeViewOwner(organization);

  // ── Last view per organization (D23) ──
  const [stored, setStored] = useState(() => ({ owner: viewOwner, raw: getSetting<unknown>(customizeViewKey(viewOwner), "local") }));
  const raw = stored.owner === viewOwner ? stored.raw : getSetting<unknown>(customizeViewKey(viewOwner), "local");

  // ── Repository placement per organization: repository servers use the
  // Mac's GitHub connection or Cloud GitHub. D6 takes the choice off this
  // page; the one saved with the legacy page still applies.
  const placementChoice = isFeatureEnabled("cloud-workspaces") && !!cloudOrganization;
  const rawPlacement = useMemo(() => getSetting<unknown>(customizePlacementKey(viewOwner), "local"), [viewOwner]);
  const githubPlacement: GithubPlacement = placementChoice ? decodeGithubPlacement(rawPlacement) : "local";

  const mcpActive = surfaceActive && category === "mcp";
  const [opened, setOpened] = useState<Opened | null>(null);
  // The open server while it moves: its drawer stays on it until it lands (D80).
  const [moving, setMoving] = useState<{ owner: string; key: string; row: McpRow } | null>(null);
  // Servers moved to Myself from This computer while this page is open: their
  // sign-ins here weren't uploaded, so they ask once for cloud chats (Cust-MCP-RunsIn #4).
  // Kept on this device until the sign-in lands, as it waits in Needs attention.
  const [movedToCloud, setMovedToCloud] = useState<readonly string[]>(() => decodeMovedToMyself(getSetting<unknown>(MOVED_TO_MYSELF_KEY, [])));
  // Read and written through the setting, so a move that lands after the page closed is kept too,
  // and shown by the page open when it lands (another owner's page may have started it).
  useEffect(() => {
    movedToCloudListeners.add(setMovedToCloud);
    return () => { movedToCloudListeners.delete(setMovedToCloud); };
  }, []);
  const cloud = useCloudMcpSource({ organizationId: signedIn ? cloudOrganization?.id ?? null : null, githubPlacement, active: mcpActive, editable: online });
  useEffect(() => {
    if (!cloud.data) return;
    const settled = new Set(settledMovedToMyself(movedToCloud, cloud.rows));
    if (settled.size) saveMovedToMyself((keys) => keys.filter((key) => !settled.has(key)));
  }, [cloud.data, cloud.rows, movedToCloud]);
  const offline = !online || (!!cloud.error && !!cloud.data);
  const [warmRepos, setWarmRepos] = useState(false);
  const rawGithub = typeof raw === "string" && raw.startsWith("gh:");
  // A checkout on this Mac whose origin is on GitHub may be an organization
  // repository (D84): the catalog says whether it is.
  const rawCheckout = typeof raw === "string" && raw.startsWith("repo:") ? projects.find((project) => `repo:${project.id}` === raw) : undefined;
  const checkoutOnGithub = !!githubRepositoryOfRemote(rawCheckout?.originUrl);
  // An open server for every repository lists its Used in repositories (D45, D85).
  const usedInOpen = opened?.kind === "server" && cloud.rows.some((row) => row.key === opened.key && !row.repository);
  // Sharing with the organization lists its repositories for Used in (Cust-MCP-Edit-flows #2).
  const sharingOpen = opened?.kind === "add" && opened.view === "org";
  const repositories = useCloudRepositories(cloud.repositoryKey, mcpActive && (warmRepos || rawGithub || usedInOpen || checkoutOnGithub || sharingOpen));
  const githubRepos = useMemo(() => repositories.data ? new Set(repositories.data.map((row) => row.value.toLowerCase())) : null, [repositories.data]);
  const localRepoIds = useMemo(() => new Set(projects.map((project) => project.id)), [projects]);
  const sawProjects = useRef(allProjects.length > 0);
  if (allProjects.length > 0) sawProjects.current = true;
  // No catalog key yet (account still settling at startup) is unknown, not
  // empty: a remembered repository view stays until its catalog is read.
  const serverRepos = useMemo(() => cloud.data
    ? new Set(cloud.rows.flatMap((row) => row.repository ? [row.repository.toLowerCase()] : []))
    : null, [cloud.data, cloud.rows]);
  const { view, prune } = resolveCustomizeView(raw, {
    localRepoIds, localReposConfirmed: sawProjects.current, githubRepos: cloud.repositoryKey ? githubRepos : null, serverRepos, noCloud,
  });

  const rememberOwner = useCallback(() => {
    const remembered = rememberViewOwner(getSetting<unknown>(CUSTOMIZE_VIEW_OWNERS_KEY, []), viewOwner);
    setSetting(CUSTOMIZE_VIEW_OWNERS_KEY, remembered.owners);
    for (const owner of remembered.evicted) for (const key of customizeOwnerSettingKeys(owner)) removeSetting(key);
  }, [viewOwner]);
  // Rows switched in a repository list keep their place until the view opens
  // again (D83): by key, whether each was used before its first switch.
  const [placed, setPlaced] = useState<{ scope: string; rows: ReadonlyMap<string, boolean> }>({ scope: "", rows: new Map() });
  const chooseView = useCallback((next: CustomizeViewId) => {
    setPlaced({ scope: "", rows: new Map() });
    setStored({ owner: viewOwner, raw: next });
    setSetting(customizeViewKey(viewOwner), next);
    rememberOwner();
    setOpened(null);
  }, [viewOwner, rememberOwner]);
  // A stale stored repository falls back to This computer and is written back.
  useEffect(() => {
    if (!prune) return;
    setStored({ owner: viewOwner, raw: "local" });
    setSetting(customizeViewKey(viewOwner), "local");
  }, [prune, viewOwner]);
  // Organizations this account no longer has lose their remembered view.
  const liveOwners = useMemo(() => me ? new Set((me.organizations ?? me.teams).map((org) => org.id)) : null, [me]);
  useEffect(() => {
    const pruned = pruneViewOwners(getSetting<unknown>(CUSTOMIZE_VIEW_OWNERS_KEY, []), liveOwners);
    if (!pruned.evicted.length) return;
    setSetting(CUSTOMIZE_VIEW_OWNERS_KEY, pruned.owners);
    for (const owner of pruned.evicted) for (const key of customizeOwnerSettingKeys(owner)) removeSetting(key);
  }, [liveOwners]);

  // ── This computer and local repositories ──
  const local = useLocalMcpSource({ view: "local", active: mcpActive, canEdit: true });
  const repoProject = projects.find((project) => project.id === localRepoOfView(view)) ?? null;
  const repoLocal = useLocalMcpSource({
    view, repoRoot: repoProject?.repoRoot, repositoryName: repoProject?.name, active: mcpActive && !!repoProject, canEdit: true,
  });
  const repoRoots = useMemo(() => projects.map((project) => project.repoRoot), [projects]);
  // Used in for This computer servers (D45, D85): only with them in zeros.db.
  const localUsedIn = useLocalUsedIn({ bridge: local.bridge, execution: local.execution, repoRoots, active: mcpActive && local.inLocalStore });
  // Skills list this computer's user library in every view; a repository
  // view adds that repository's own skills from its checkout here, read-only.
  const skillRepositories = useMemo(() => projects.map((project) => ({ repoRoot: project.repoRoot, name: project.name })), [projects]);
  const skills = useCustomizeSkills({ repoRoot: skillsRepoRoot(view, projects), repositories: skillRepositories, organizationName, active: surfaceActive && category === "skills" });
  const extras = useLocalExtraRows({ bridge: local.bridge, execution: local.execution, servers: local.servers, active: mcpActive && view === "local", repoRoots });
  const localOwner = local.bridge ? `local:${local.execution}` : null;
  const ownerOf = useCallback((row: McpRow) => row.storage === "cloud" ? cloud.key : localOwner, [cloud.key, localOwner]);

  // ── Rows per view ──
  const githubRepo = githubRepoOfView(view);
  const cloudRows = useMemo(() => !signedIn ? []
    : movedToCloud.length ? cloud.rows.map((row) => movedToCloud.includes(row.key) ? { ...row, movedToCloud: true } : row) : cloud.rows,
  [signedIn, cloud.rows, movedToCloud]);
  // Chats and approval cards show the logos chosen here, by place (Cust-MCP-Add-flows #2).
  useEffect(() => {
    if (local.layerLoaded) mcpCustomLogos.remember(MCP_THIS_COMPUTER_LOGO_PLACE, local.rows.map(logoEntry));
  }, [local.layerLoaded, local.rows]);
  const repoLogoRoot = repoProject?.repoRoot;
  useEffect(() => {
    if (repoLogoRoot && repoLocal.layerLoaded) mcpCustomLogos.remember(mcpRepositoryLogoPlace(repoLogoRoot), repoLocal.rows.map(logoEntry));
  }, [repoLogoRoot, repoLocal.layerLoaded, repoLocal.rows]);
  const logoOrganization = signedIn ? cloudOrganization?.id ?? null : null;
  useEffect(() => {
    if (logoOrganization && cloud.data) mcpCustomLogos.remember(mcpOrganizationLogoPlace(logoOrganization), cloud.rows.map(logoEntry));
  }, [logoOrganization, cloud.data, cloud.rows]);
  // A checkout on this Mac lists what its organization repository gets too
  // (D84), once the organization knows the repository its origin names: in
  // its catalog, or as a repository server's repository. Without an
  // organization with cloud, or without a match, it stays This computer only.
  const checkoutRepo = useMemo(() => {
    if (!repoProject || !signedIn || !cloudOrganization) return null;
    const known = [...(repositories.data ?? []).map((row) => row.value), ...cloudRows.flatMap((row) => row.repository ? [row.repository] : [])];
    return checkoutRepository(repoProject.originUrl, known);
  }, [repoProject, signedIn, cloudOrganization, cloudRows, repositories.data]);
  /** The organization repository this view is for, if any. */
  const viewRepository = githubRepo ?? checkoutRepo;
  const placedScope = JSON.stringify([viewOwner, view, cloud.key, viewRepository]);
  const placedRows = placed.scope === placedScope ? placed.rows : undefined;
  // The person can no longer reach this repository on GitHub (Cust-MCP-Repo-view #5).
  const lostAccess = !!viewRepository && !!githubRepos && !githubRepos.has(viewRepository.toLowerCase());
  // A repository view's This computer switches: the checkout it is for, or the
  // checkouts of its GitHub repository on this Mac. None: nothing to switch.
  const localRoots = useMemo(() => localUsedIn ? localViewRoots({ repoRoot: repoProject?.repoRoot, githubRepository: githubRepo }, projects) : [],
    [localUsedIn, repoProject, githubRepo, projects]);
  const localRepository = viewRepository ?? repoProject?.name ?? null;
  const localHere = useMemo(() => markLocalUsedHere(local.rows, localRoots, localUsedIn?.off ?? null), [local.rows, localRoots, localUsedIn]);
  const lists = useMemo((): { own: McpRow[]; groups: ListGroup[] } => {
    // Managed servers list with this computer's own, locked (Cust-MCP-Repos #3).
    if (view === "local") return { own: [...local.rows, ...extras.inherited], groups: [
      { title: "Found in other tools", rows: local.rows.length === 0 ? [] : extras.found, meta: "Read-only" },
    ] };
    if (view === "user" || view === "org") return { own: cloudRows.filter((row) => row.views.includes(view)), groups: [] };
    if (githubRepo) {
      const rows = repositoryViewRows(githubRepo, cloudRows, localHere, placedRows, lostAccess);
      // Lost access: nothing else runs there in cloud chats, so only its own are listed (Cust-MCP-Repo-view #5).
      if (lostAccess) return { own: rows.own, groups: [] };
      return { own: rows.own, groups: [{ title: "From your views", rows: rows.also.filter(getsHere), note: "Switches here only change this repository." }] };
    }
    // This computer first: its rows are on the Mac at once, so the
    // organization's, read later, never move them (D84).
    // A checkout of one of the organization's repositories reads as that
    // repository: its own servers here, the rest from your views (Cust-MCP-Repo-view #2).
    const cloudHere = checkoutRepo ? repositoryViewRows(checkoutRepo, cloudRows, [], placedRows, lostAccess) : null;
    const own = repoProject ? repoLocal.rows : [];
    // Off here goes after the rest, as for the organization's (D45); a row
    // switched during this visit keeps its place (D83).
    const listedUsed = (row: McpRow) => placedRows?.get(row.key) ?? !row.notUsedHere;
    const localUsed = localHere.filter((row) => getsHere(row) && listedUsed(row)), localOff = localHere.filter((row) => getsHere(row) && !listedUsed(row));
    const note = localRoots.length ? { note: "Switches here only change this repository." } : {};
    if (!cloudHere) return { own, groups: [{ title: "From your views", rows: [...localUsed, ...localOff], ...note }] };
    return { own: [...own, ...cloudHere.own], groups: [{ title: "From your views", rows: [...localUsed, ...cloudHere.also.filter(getsHere), ...localOff], note: "Switches here only change this repository." }] };
  }, [view, local.rows, extras.inherited, extras.found, cloudRows, githubRepo, repoProject, repoLocal.rows, checkoutRepo, placedRows, lostAccess, localHere, localRoots]);
  // The rows under "Only in this repository" in a repository view.
  const ownKeys = useMemo(() => new Set(lists.own.map((row) => row.key)), [lists.own]);
  // A repository you lost access to keeps its servers, not running: they need nothing (Cust-MCP-Repo-view #5).
  const attention = useMemo(() => viewsNeedingAttention([...local.rows, ...(repoProject ? repoLocal.rows : []),
    ...cloudRows.filter((row) => !row.repository || !githubRepos || githubRepos.has(row.repository.toLowerCase()))]),
  [local.rows, cloudRows, repoProject, repoLocal.rows, githubRepos]);
  const allRows = useMemo(() => [...local.rows, ...extras.inherited, ...extras.found, ...(repoProject ? repoLocal.rows : []), ...cloudRows],
    [local.rows, extras.inherited, extras.found, repoProject, repoLocal.rows, cloudRows]);

  const cloudView = isCloudView(view);
  const cloudBlocked = cloudView && (!signedIn || !cloudOrganization);
  // Saved organization rows can't change offline, in any view that lists them.
  const cloudLocked = offline ? "Offline · using saved settings" : null;
  const locked = cloudView ? cloudLocked : null;
  // Offline, a cloud view lists every row under Servers, switches greyed:
  // nothing can be fixed until Zeros is back (Cust-MCP-Page-states #2).
  const attentionRows = locked ? [] : lists.own.filter((row) => row.needsAttention);
  // The organization view lists a server waiting for your own sign-in under
  // Servers too, as everyone has it (Cust-MCP-Scope #3).
  const restRows = locked ? lists.own : lists.own.flatMap((row) => !row.needsAttention ? [row]
    : view === "org" && waitsForOwnSignIn(row) ? [sharedListing(row)] : []);
  // This computer's gateway couldn't start: its sign-in servers are paused.
  const gatewayDown = showGatewayError(view, local.gatewayError);
  // Offline keeps Add in place, locked like every other edit (D9, D41), and
  // so does the first read (Cust-MCP-Page-states #1); a read that failed hides it.
  const canAdd = cloudView
    ? !cloudBlocked && (view !== "org" || canAdmin) && (!!cloud.data || !cloud.error)
    : view === "local" || !!repoProject;

  // ── Drawer, tied to its owner ──
  // The row as this view lists it, such as not running after lost access, else as saved.
  const openRow = opened?.kind === "server"
    ? lists.own.find((row) => row.key === opened.key && ownerOf(row) === opened.owner)
      ?? allRows.find((row) => row.key === opened.key && ownerOf(row) === opened.owner)
      ?? (moving?.owner === opened.owner && moving.key === opened.key ? moving.row : undefined)
    : undefined;
  // Open logs for a Zeros server: its output in this organization's connected cloud workspaces (U11).
  const openCloudRow = openRow?.storage === "cloud" ? openRow : undefined;
  const cloudLogPlaces = useCloudMcpLogPlaces(signedIn ? cloudOrganization?.id ?? null : null, mcpActive && !!openCloudRow);
  const openCloudLogs = useCloudMcpLogs(openCloudRow?.cloud?.id ?? null, cloudLogPlaces);
  // Same owner key openAdd records, so Add opens before the engine connects (it says so on Add).
  const addOpen = opened?.kind === "add" && opened.view === view && opened.owner === ((cloudView ? cloud.key : localOwner) ?? "");
  const lastOpenKey = useRef<string | null>(null);
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  const addButton = useRef<HTMLButtonElement | null>(null);
  const open = (row: McpRow) => {
    const owner = ownerOf(row);
    if (!owner) return;
    lastOpenKey.current = row.key;
    setOpened({ kind: "server", owner, key: row.key });
  };
  // Another owner closes the drawer; a dropped connection only hides it.
  const currentOwner = opened?.kind === "server"
    ? (opened.key.startsWith("cloud:") ? cloud.key : localOwner)
    : opened ? (cloudView ? cloud.key : localOwner) : null;
  useEffect(() => {
    if (opened && currentOwner !== null && opened.owner !== currentOwner) setOpened(null);
  }, [opened, currentOwner]);
  // A server that vanished once its lists settled closes the drawer.
  const settled = opened?.kind === "server" && (opened.key.startsWith("cloud:") ? !!cloud.data && !cloud.loading : !local.loading && extras.settled);
  const vanished = opened?.kind === "server" && !openRow && settled && opened.owner === currentOwner;
  // A shared server an admin removed while a member had it open stays open,
  // as removed, until they close it (Cust-MCP-Roles #3).
  const lastOpenRow = useRef<McpRow | null>(null);
  useEffect(() => { if (openRow) lastOpenRow.current = openRow; }, [openRow]);
  const [removedRow, setRemovedRow] = useState<{ owner: string; row: McpRow } | null>(null);
  const shownRemoved = !openRow && opened?.kind === "server" && removedRow
    && removedRow.owner === opened.owner && removedRow.row.key === opened.key ? removedRow.row : null;
  useEffect(() => {
    if (!vanished) return;
    const last = lastOpenRow.current;
    if (opened?.kind === "server" && last && last.key === opened.key && last.storage === "cloud" && last.owner === "organization" && !canAdmin) {
      const owner = opened.owner;
      setRemovedRow({ owner, row: { ...last, source: mcpSourceText("removed", null, undefined) } });
      // Who removed it, and when (Cust-MCP-Roles #3); an older control plane has no record.
      if (last.cloud) void readCloudMcpRemoval(owner, last.cloud.id).then((removal) => setRemovedRow((current) =>
        current?.owner === owner && current.row.key === last.key
          ? { owner, row: { ...current.row, source: mcpSourceText("removed", removal.removedBy, removal.removedAt) } } : current), () => {});
      return;
    }
    setOpened(null);
    if (surfaceActive && (!document.activeElement || document.activeElement === document.body))
      headingRef.current?.focus({ preventScroll: true });
  }, [vanished, surfaceActive, opened, canAdmin]);
  const skillDrawerOpen = category === "skills" && skills.drawer !== null;
  const drawerOpen = (!!openRow || !!shownRemoved || addOpen) && category === "mcp" || skillDrawerOpen;
  // Adding in a repository view: Myself, or the organization for those who share (D44).
  const [addOwner, setAddOwner] = useState<"organization" | "user">("user");
  const openAdd = (step?: "import") => { lastOpenKey.current = null; setAddOwner("user"); setOpened({ kind: "add", owner: (cloudView ? cloud.key : localOwner) ?? "", view, ...(step ? { step } : {}) }); };
  const covered = drawerOpen && mode === "full";

  // ── Sign-in, one at a time ──
  const signIn = useMcpSignIn(mcpActive);
  // The server whose sign-in another one waits for, by name (Cust-MCP-Signin #1).
  const signInWaitingFor = (row: McpRow) => {
    const other = signIn.signingIn && signIn.signingIn !== row.key ? allRows.find((candidate) => candidate.key === signIn.signingIn) : undefined;
    return other ? mcpDisplayName(other.server) || null : null;
  };
  const signInTarget = (row: McpRow): McpSignInTarget | null => {
    const name = asString(row.server.name);
    if (row.storage === "cloud") return cloud.key && row.cloud ? { kind: "cloud", key: row.key, name, ownerKey: cloud.key, extension: row.cloud } : null;
    const source = row.repoRoot ? repoLocal : local;
    return source.bridge ? { kind: "local", key: row.key, name, server: row.server, bridge: source.bridge, execution: source.execution, repoRoot: row.repoRoot, statusKey: source.statusKey } : null;
  };

  // ── Writes ──
  const [busy, setBusy] = useState(false);
  const mutating = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [pendingAdd, setPendingAdd] = useState<{ name: string; storage: McpRow["storage"]; owner: "organization" | "user" | null; signIn: boolean; at: number } | null>(null);
  // A server just added: open it when its row arrives; give up after a while.
  useEffect(() => {
    if (!pendingAdd) return;
    const row = allRows.find((candidate) => candidate.storage === pendingAdd.storage && asString(candidate.server.name) === pendingAdd.name
      && (pendingAdd.owner === null || candidate.owner === pendingAdd.owner));
    if (row) {
      setPendingAdd(null);
      open(row);
      if (pendingAdd.signIn) { const target = signInTarget(row); if (target) void signIn.signIn(target); }
      return;
    }
    const timer = setTimeout(() => { setPendingAdd(null); setOpened((current) => current?.kind === "add" ? null : current); }, Math.max(0, pendingAdd.at + 8000 - Date.now()));
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- open and signInTarget are recreated each render; the row list drives it.
  }, [pendingAdd, allRows]);
  const run = async (work: () => Promise<void>, failure: string): Promise<boolean> => {
    if (mutating.current) return false;
    mutating.current = true;
    setBusy(true);
    try { await work(); return true; }
    catch (error) {
      if (mounted.current) toast.error(error instanceof Error && error.message ? error.message : failure);
      return false;
    } finally {
      mutating.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const writeRow = (row: McpRow, server: RawServer | null, secrets?: Parameters<typeof writeLocalServer>[2]["secrets"], toolPermissions?: McpToolRules) => async () => {
    if (row.storage === "cloud") {
      if (!cloud.key || !cloud.repositoryKey) throw new Error("Sign in to change this server.");
      // A repository server is admitted against the chosen GitHub placement.
      if (server) await writeCloudServer(row.repository ? cloud.repositoryKey : cloud.key, { row, owner: row.owner ?? "user", repository: row.repository ?? null, config: server, secrets });
      else await deleteCloudServer(cloud.key, row);
      cloud.refresh();
      return;
    }
    const source = row.repoRoot ? repoLocal : local;
    if (!source.bridge) throw new Error("Connect to the local engine to change this server.");
    await writeLocalServer(source.bridge, source.execution, { repoRoot: row.repoRoot, previous: row.server, server, secrets, toolPermissions });
    source.refreshGateway();
  };
  const toggle = (row: McpRow, enabled: boolean) => void run(writeRow(row, row.storage === "cloud"
    ? { ...row.server, enabled } : withToggled([row.server], 0, enabled)[0]!), "Couldn’t update this MCP server.");
  // Zeros servers and This computer servers in Zeros' MCP store save Off,
  // Ask and Allow as rules; settings-file entries list Off tools.
  const setToolRules = (row: McpRow, rules: McpToolRules) => void run(row.storage === "cloud"
    ? writeRow(row, { ...row.server, tool_permissions: rules })
    : writeRow(row, row.server, undefined, rules), "Couldn’t update this MCP server.");
  const setTool = (row: McpRow, tool: string, mode: McpToolMode) => {
    const rules = editableToolRules(row);
    if (rules) setToolRules(row, withToolMode(rules, tool, mode));
    else void run(writeRow(row, withToolDisabled([row.server], 0, tool, mode === "off")[0]!), "Couldn’t update this MCP server.");
  };
  const setToolGroup = (row: McpRow, group: McpToolGroup, mode: McpToolMode) => {
    const rules = editableToolRules(row);
    if (rules) setToolRules(row, withGroupMode(rules, group, mode));
  };
  // Removing takes effect at once (D3). This computer servers in the local
  // store, and Zeros servers on a control plane that keeps them (D75), are
  // kept, so Undo brings back their secrets and sign-ins (D50). An older
  // control plane deletes for good and offers no Undo.
  const remove = (row: McpRow) => void run(async () => {
    const removedText = removedToastText(row, organizationName);
    if (row.storage === "cloud") {
      const key = cloud.key, refresh = cloud.refresh, id = row.cloud?.id;
      if (!key) throw new Error("Sign in to change this server.");
      const organizationId = cloudOrganization?.id;
      const { restorable } = await deleteCloudServer(key, row);
      refresh();
      if (!restorable || !id) { toast.success(removedText); return; }
      // A chat that calls it later offers Add back (D39).
      const name = asString(row.server.name);
      if (organizationId && name) rememberRemovedCloudMcp({ organizationId, key, id, name });
      toast(removedText, {
        duration: UNDO_TOAST_MS,
        action: {
          label: "Undo",
          onClick: () => void restoreCloudServer(key, id)
            .then(() => { forgetRemovedCloudMcp(id); refresh(); })
            .catch((error: unknown) => toast.error(error instanceof Error && error.message ? error.message : "Couldn’t restore this MCP server.")),
        },
      });
      return;
    }
    const source = row.repoRoot ? repoLocal : local;
    const bridge = source.bridge;
    if (!bridge) throw new Error("Connect to the local engine to change this server.");
    const { removedId } = await writeLocalServer(bridge, source.execution, { repoRoot: row.repoRoot, previous: row.server, server: null });
    source.refreshGateway();
    if (!removedId) { toast.success(removedText); return; }
    const repoRoot = row.repoRoot;
    toast(removedText, {
      duration: UNDO_TOAST_MS,
      action: {
        label: "Undo",
        onClick: () => void restoreLocalServer(bridge, { id: removedId, ...(repoRoot ? { repoRoot } : {}) })
          .then(() => source.refreshGateway())
          .catch((error: unknown) => toast.error(error instanceof Error && error.message ? error.message : "Couldn’t restore this MCP server.")),
      },
    });
  }, "Couldn’t remove this MCP server.");
  // This computer ↔ Myself (D18–D20): the new copy is written before the old
  // one is removed, and a failed removal takes the new copy back out. The view
  // then follows the server (D80) and the drawer closes on the list, unless
  // its destination is no longer this page's (another account, organization
  // or engine) or the drawer moved on; then it closes as the server leaves.
  const latest = useRef({ opened, cloudKey: cloud.key, localOwner, viewOwner, signedIn });
  latest.current = { opened, cloudKey: cloud.key, localOwner, viewOwner, signedIn };
  // Where a move puts the open server, and what is there already (D29).
  const myselfServers = useMemo(() => cloudRows.filter((row) => row.owner === "user" && !row.repository).map((row) => row.server), [cloudRows]);
  const moveDestination = (row: McpRow) => row.storage === "cloud"
    ? { place: "This computer", servers: local.rows.map((other) => other.server) }
    : { place: "Myself", servers: myselfServers };
  const move = (row: McpRow, toThisComputer: boolean, secrets?: McpSecretChanges, rename?: string) => {
    const from = ownerOf(row);
    const held = from && opened?.kind === "server" && opened.owner === from && opened.key === row.key ? { owner: from, key: row.key, row } : null;
    return run(async () => {
      const name = rename ?? (asString(row.server.name) || "MCP server");
      const bridge = local.bridge, cloudKey = cloud.key;
      if (!bridge || !localOwner) throw new Error("Connect to the local engine to move this server.");
      if (!cloudKey || !cloudOrganization) throw new Error("Sign in to move this server.");
      // Myself may not have been read when the confirm opened: a name it has stops the move (D29).
      if (!toThisComputer) {
        const read = cloudMcpCache.getSnapshot(cloudKey).data ?? await cloudMcpCache.load(cloudKey, () => readCloudMcp(cloudKey)).catch(() => []);
        const mine = read.filter((extension) => extension.owner === "user" && !extension.repository);
        const clash = moveNameClash(rename === undefined ? row.server : { ...row.server, name: rename }, mine.map((extension) => extension.config));
        if (clash) throw new Error(`Myself already has a server named ${clash}. Untick This computer only again to give this one a new name.`);
      }
      setMoving(held);
      try {
        const { key } = toThisComputer
          ? await moveCloudServerToLocal(bridge, local.execution, { key: cloudKey, row, secrets, ...(rename !== undefined ? { name: rename } : {}) })
          : await moveLocalServerToCloud(bridge, local.execution, { previous: row.server, organizationId: cloudOrganization.id, key: cloudKey, ...(rename !== undefined ? { name: rename } : {}) });
        // A chosen logo goes with the server; the move stands without it.
        const logo = row.customLogo;
        if (logo) {
          await (toThisComputer
            ? setLocalServerLogo(bridge, local.execution, { name: rename ?? asString(row.server.name), logo })
            : setCloudMcpLogo(cloudKey, key.replace(/^cloud:/, ""), logo)).catch(() => { toast.error("Moved, but its logo wasn’t kept. Change it in its drawer."); });
        }
        local.refreshGateway();
        if (!toThisComputer) saveMovedToMyself((keys) => rememberMovedToMyself(keys, key));
        toast.success(toThisComputer ? `${name} moved to This computer` : `${name} moved to Myself`);
        // This computer's list is primed by the write; Myself lists the server once Zeros is read again.
        let arrived = true;
        if (toThisComputer) cloud.refresh();
        else arrived = await cloudMcpCache.load(cloudKey, () => readCloudMcp(cloudKey), { force: true })
          .then((extensions) => extensions.some((extension) => `cloud:${extension.id}` === key), () => false);
        const now = latest.current;
        const stillOpen = !!held && now.opened?.kind === "server" && now.opened.owner === held.owner && now.opened.key === held.key;
        const sameOwners = now.viewOwner === viewOwner && now.cloudKey === cloudKey && now.localOwner === localOwner && now.signedIn;
        if (!mounted.current || !arrived || !stillOpen || !sameOwners) return;
        // The view follows the server and its drawer closes, leaving the list
        // and the toast (D80, Cust-MCP-RunsIn #4); focus returns to its row.
        lastOpenKey.current = key;
        chooseView(toThisComputer ? "local" : "user");
      } finally {
        if (mounted.current) setMoving(null);
      }
    }, "Couldn’t move this MCP server.");
  };
  const placementContext = {
    localStore: local.inLocalStore, signedIn, cloud: !!cloudOrganization && !!cloud.key, online, localEngine: !!local.bridge,
  };
  const takenNamesFor = (rows: readonly McpRow[], except?: McpRow) =>
    new Set(rows.filter((row) => row !== except).map((row) => asString(row.server.name)));
  const saveConnection = (row: McpRow, draft: Draft, options: { quiet?: boolean } = {}) => run(async () => {
    const siblings = row.storage === "cloud"
      ? cloudRows.filter((other) => other.owner === row.owner && (other.repository ?? null) === (row.repository ?? null))
      : (row.repoRoot ? repoLocal : local).rows;
    await saveMcpDraft({ draft, initial: row.server, takenNames: takenNamesFor(siblings, row), cloud: row.storage === "cloud", persist: async (server, secrets) => {
      if (row.storage === "cloud") return writeRow(row, server, secrets)();
      const source = row.repoRoot ? repoLocal : local;
      if (source.bridge && draft.transport === "stdio" && draft.cwd.trim()) await bridgeMcpValidateWorkingDirectory(source.bridge, draft.cwd.trim(), row.repoRoot);
      const prepared = await prepareLocalConnectionSave({ previous: row.server, server, secrets, repoRoot: row.repoRoot });
      await writeRow(row, prepared.server, prepared.secrets)();
    } });
    if (!options.quiet) toast.success("MCP server saved");
  }, "Couldn’t save this MCP server.");
  // A chosen logo (Cust-MCP-Add-flows #2) is saved on its own: it never
  // rewrites the server, so a running chat keeps going.
  const saveLogo = async (row: McpRow, name: string, logo: string | null) => {
    if (row.storage === "cloud") {
      if (!cloud.key || !row.cloud) throw new Error("Sign in to change this server.");
      await setCloudMcpLogo(cloud.key, row.cloud.id, logo);
      return;
    }
    const source = row.repoRoot ? repoLocal : local;
    if (!source.bridge) throw new Error("Connect to the local engine to change this server.");
    await setLocalServerLogo(source.bridge, source.execution, { ...(row.repoRoot ? { repoRoot: row.repoRoot } : {}), name, logo });
  };
  const logoChangeable = (row: McpRow) => row.canEdit && (row.storage === "cloud" ? !!row.cloud
    : row.storage === "local" || row.storage === "repo-local" ? (row.repoRoot ? repoLocal : local).inLocalStore : false);
  // Sign in on a server saved without sign-in whose check says it needs one:
  // save it with sign-in through the usual path (vault, gateway, accounts,
  // the control plane), then sign in once its row reads back that way.
  const [signInWhenSaved, setSignInWhenSaved] = useState<{ key: string; owner: string | null; at: number } | null>(null);
  // `shown`: the row as the drawer shows it, with a check made there.
  const signInRow = (row: McpRow, shown: McpRow = row) => {
    if (!switchesToSignIn(shown)) {
      const target = signInTarget(row);
      if (!target) return;
      if (target.kind === "local" && shown.status.tone === "error" && row.server.auth !== "oauth") void signIn.reconnect(target);
      else void signIn.signIn(target);
      return;
    }
    if (!row.canEdit || signIn.busy) return;
    const owner = ownerOf(row);
    void saveConnection(row, signInDraft(row.server), { quiet: true }).then((saved) => {
      if (saved && mounted.current) setSignInWhenSaved({ key: row.key, owner, at: Date.now() });
    });
  };
  useEffect(() => {
    if (!signInWhenSaved) return;
    const row = allRows.find((candidate) => candidate.key === signInWhenSaved.key && ownerOf(candidate) === signInWhenSaved.owner);
    if (row?.server.auth === "oauth") {
      setSignInWhenSaved(null);
      const target = signInTarget(row);
      if (target) void signIn.signIn(target);
      return;
    }
    // The saved server never read back (another owner, removed): give up quietly.
    const timer = setTimeout(() => setSignInWhenSaved(null), Math.max(0, signInWhenSaved.at + 8000 - Date.now()));
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- signInTarget is recreated each render; the row list drives it.
  }, [signInWhenSaved, allRows, ownerOf]);
  // Organization servers: the person's own Use (D5), Used in (D45) and, in a
  // repository view, the account that repository signs in with (D21, D22).
  const changeUse = (row: McpRow, use: boolean) => void run(async () => {
    if (!cloud.key) throw new Error("Sign in to change this server.");
    await setMemberUse(cloud.key, row, use);
  }, "Couldn’t update this MCP server.");
  const changeMemberToolRules = (row: McpRow, rules: McpToolRules | null) => void run(async () => {
    if (!cloud.key) throw new Error("Sign in to change this server.");
    await setMemberToolRules(cloud.key, row, rules);
  }, "Couldn’t update this MCP server’s tools.");
  const changeRequired = (row: McpRow, required: boolean) => void run(async () => {
    if (!cloud.key || !row.cloud || row.owner !== "organization") throw new Error("Sign in to change this server.");
    await setCloudMcpRequired(cloud.key, row.cloud.id, required);
  }, "Couldn’t update this MCP server.");
  const changeUsedIn = (row: McpRow, repository: string, used: boolean) => void run(async () => {
    if (!cloud.repositoryKey) throw new Error("Sign in to change this server.");
    await setServerUsedIn(cloud.repositoryKey, row, repository, used);
  }, "Couldn’t update where this MCP server is used.");
  // This computer servers: Used in over the repositories on this Mac (D45, D85).
  const changeLocalUsedIn = (row: McpRow, repoRoot: string, used: boolean) => void run(async () => {
    if (!localUsedIn) throw new Error("Connect to this computer’s engine to change this server.");
    await localUsedIn.set({ name: asString(row.server.name), repoRoots: [repoRoot], used });
  }, "Couldn’t update where this MCP server is used.");
  // Used in's New repositories (Cust-MCP-Repos #1): off keeps the server in the repositories shown as used.
  const changeUsedInNew = (row: McpRow, used: boolean, repositories: string[]) => void run(async () => {
    if (!cloud.repositoryKey) throw new Error("Sign in to change this server.");
    await setServerNewRepositories(cloud.repositoryKey, row, used, repositories);
  }, "Couldn’t update where this MCP server is used.");
  const changeLocalUsedInNew = (row: McpRow, used: boolean, repoRoots: string[]) => void run(async () => {
    if (!localUsedIn) throw new Error("Connect to this computer’s engine to change this server.");
    await localUsedIn.set({ name: asString(row.server.name), repoRoots, newRepositories: used });
  }, "Couldn’t update where this MCP server is used.");
  const changeRepositoryAccount = (row: McpRow, accountId: string) => void run(async () => {
    if (!cloud.repositoryKey || !viewRepository) throw new Error("Sign in to change this server.");
    await setRepositoryAccount(cloud.repositoryKey, row, viewRepository, accountId);
  }, "Couldn’t change the account for this repository.");
  // A Zeros server's own accounts (Cust-MCP-Accounts): add and sign in,
  // sign in again, Make default, rename, remove or sign the only one out,
  // and the repositories each one is used for. Each person has their own.
  const accountActions = (row: McpRow): McpAccountsActions | undefined => {
    if (row.storage === "local" || row.storage === "repo-local") return localAccountActions(row);
    const ownerKey = cloud.key, extension = row.cloud;
    if (row.storage !== "cloud" || !ownerKey || !extension) return undefined;
    const signInAccount = (accountId: string, added = false) => {
      const target = signInTarget(row);
      if (target?.kind === "cloud") void signIn.signIn({ ...target, extension, accountId, account: accountOfSignIn(extension.accounts, accountId, added) });
    };
    const repositoryKey = cloud.repositoryKey;
    return {
      onSignIn: (accountId) => signInAccount(accountId),
      onAdd: () => void run(async () => { signInAccount((await addCloudMcpAccount(ownerKey, extension.id)).id, true); }, "Couldn’t add an account."),
      onMakeDefault: (accountId) => void run(async () => { await updateCloudMcpAccount(ownerKey, extension.id, accountId, { isDefault: true }); },
        "Couldn’t change the default account."),
      onRename: (accountId, label) => void run(async () => { await updateCloudMcpAccount(ownerKey, extension.id, accountId, { label }); }, "Couldn’t rename this account."),
      onRemove: (accountId) => void run(async () => { await removeCloudMcpAccount(ownerKey, extension.id, accountId); }, "Couldn’t remove this account."),
      onSignOut: (accountId) => void run(async () => { await signOutCloudMcpAccount(ownerKey, extension.id, accountId); }, "Couldn’t sign out of this account."),
      // Ticking moves the repository here; clearing returns it to the Default.
      ...(repositoryKey && !row.repository ? {
        onRepository: (accountId: string, repository: string, use: boolean) => void run(async () => {
          const fallback = extension.accounts?.find((account) => account.isDefault)?.id;
          if (!use && !fallback) return;
          await setRepositoryAccount(repositoryKey, row, repository, use ? accountId : fallback!);
        }, "Couldn’t change the account for this repository."),
      } : {}),
    };
  };
  // A This computer sign-in server's accounts in the local store: the same
  // list, with this computer's repositories; sign-in runs through the gateway.
  const localAccountActions = (row: McpRow): McpAccountsActions | undefined => {
    const source = row.repoRoot ? repoLocal : local;
    const id = localAccountServerId(row.server, source.inLocalStore), bridge = source.bridge, execution = source.execution;
    if (!id || !bridge) return undefined;
    const change = async (input: LocalMcpAccountChange) => {
      const added = await changeLocalMcpAccount(bridge, execution, id, input);
      source.refreshGateway();
      return added;
    };
    const signInAccount = (accountId: string, added = false) => {
      const target = signInTarget(row);
      if (target?.kind === "local") void signIn.signIn({ ...target, accountId,
        account: accountOfSignIn(localMcpAccountsSnapshot(execution, id)?.accounts, accountId, added), onSignedIn: () => refreshLocalMcpAccounts(execution, id) });
    };
    return {
      onSignIn: (accountId) => signInAccount(accountId),
      onAdd: () => void run(async () => { const added = await change({ action: "add" }); if (added) signInAccount(added, true); }, "Couldn’t add an account."),
      onMakeDefault: (accountId) => void run(async () => { await change({ action: "makeDefault", accountId }); }, "Couldn’t change the default account."),
      onRename: (accountId, label) => void run(async () => { await change({ action: "rename", accountId, label }); }, "Couldn’t rename this account."),
      onRemove: (accountId) => void run(async () => { await change({ action: "remove", accountId }); }, "Couldn’t remove this account."),
      onSignOut: (accountId) => void run(async () => { await change({ action: "signOut", accountId }); }, "Couldn’t sign out of this account."),
      onRepository: (accountId, repoId, use) => void run(async () => { await change({ action: "repository", accountId, repoId, use }); },
        "Couldn’t change the account for this repository."),
    };
  };
  // The switch on a repository list row (D83): Used in for this repository,
  // with Undo. The row keeps its place; the switch moves at once.
  const [switching, setSwitching] = useState<{ key: string; used: boolean } | null>(null);
  const switchLocalUsedHere = (row: McpRow, used: boolean) => {
    const usedIn = localUsedIn, roots = localRoots, repository = localRepository;
    if (mutating.current || !usedIn || !roots.length || !repository) return;
    const serverName = asString(row.server.name);
    const before = placedRows ?? new Map<string, boolean>();
    if (!before.has(row.key)) setPlaced({ scope: placedScope, rows: new Map(before).set(row.key, localUsedInRepositories(row, roots, usedIn.off)) });
    setSwitching({ key: row.key, used });
    void run(async () => {
      await usedIn.set({ name: serverName, repoRoots: roots, used });
      toast(`${mcpDisplayName(row.server) || serverName || "MCP server"} is ${used ? "on" : "off"} in ${repository}.`, {
        duration: UNDO_TOAST_MS,
        action: {
          label: "Undo",
          // Through the same guard as any write; This computer needs no network.
          onClick: () => {
            if (mounted.current) setSwitching({ key: row.key, used: !used });
            void run(() => usedIn.set({ name: serverName, repoRoots: roots, used: !used }), "Couldn’t update where this MCP server is used.")
              .finally(() => { if (mounted.current) setSwitching(null); });
          },
        },
      });
    }, "Couldn’t update where this MCP server is used.").finally(() => { if (mounted.current) setSwitching(null); });
  };
  const switchUsedHere = (row: McpRow, used: boolean) => {
    if (row.storage === "local") return switchLocalUsedHere(row, used);
    const repositoryKey = cloud.repositoryKey, repository = viewRepository;
    if (mutating.current || !repositoryKey || !repository) return;
    const name = asString(row.server.name) || "MCP server";
    const before = placedRows ?? new Map<string, boolean>();
    if (!before.has(row.key)) setPlaced({ scope: placedScope, rows: new Map(before).set(row.key, usedInRepository(row, repository)) });
    setSwitching({ key: row.key, used });
    void run(async () => {
      await setServerUsedIn(repositoryKey, row, repository, used);
      toast(`${mcpDisplayName(row.server) || name} is ${used ? "on" : "off"} in ${repository}.`, {
        duration: UNDO_TOAST_MS,
        action: {
          label: "Undo",
          // Through the same guard as any write: one at a time, never offline.
          onClick: () => {
            if (!onlineSnapshot()) { toast.error("Offline · using saved settings"); return; }
            if (mounted.current) setSwitching({ key: row.key, used: !used });
            void run(() => setServerUsedIn(repositoryKey, row, repository, !used), "Couldn’t update where this MCP server is used.")
              .finally(() => { if (mounted.current) setSwitching(null); });
          },
        },
      });
    }, "Couldn’t update where this MCP server is used.").finally(() => { if (mounted.current) setSwitching(null); });
  };
  const addToMine = (row: McpRow) => void run(async () => {
    if (!local.bridge) throw new Error("Connect to the local engine to add this server.");
    const entry = row.storage === "found" ? foundServerEntry(row) : { server: row.server, secrets: undefined };
    if (local.servers.some((server) => server.name === entry.server.name)) throw new Error(`Another server is already named “${String(entry.server.name)}”.`);
    await writeLocalServer(local.bridge, local.execution, { previous: null, server: entry.server, secrets: entry.secrets, ...(row.foundIn ? { importedFrom: row.foundIn } : {}) });
    local.refreshGateway();
    toast.success(`Added ${String(entry.server.name)} to This computer`);
  }, "Couldn’t add this MCP server.");

  // ── Add (into the current view's storage) ──
  const addTargetOwner = view === "org" ? "organization" : githubRepo && canAdmin ? addOwner : "user";
  // Q10: Add in a checkout of an organization repository adds for that
  // repository as Myself (D44), like its GitHub view; "This computer only"
  // keeps it in the checkout.
  const checkoutAdd = !cloudView && !!repoProject && !!checkoutRepo && !cloudBlocked && !!cloud.key && !!cloud.repositoryKey;
  const addRepository = githubRepo ?? (checkoutAdd ? checkoutRepo : null);
  const addTargetRows = cloudView || checkoutAdd
    ? cloudRows.filter((row) => row.owner === addTargetOwner && (row.repository ?? null) === (addRepository ?? null))
    : view === "local" ? local.rows : repoLocal.rows;
  const addressEntries = useMemo((): McpAddressEntry[] => [
    ...local.rows.map((row) => ({ view: "local" as const, viewLabel: "This computer", server: row.server })),
    ...(repoProject ? repoLocal.rows.map((row) => ({ view, viewLabel: repoProject.name, server: row.server })) : []),
    ...cloudRows.map((row) => {
      const target: CustomizeViewId = row.repository ? `gh:${row.repository}` : row.owner === "organization" ? "org" : "user";
      return { view: target, viewLabel: row.repository ?? viewLabel(target, { organization: organizationName }), server: row.server };
    }),
  ], [local.rows, repoProject, repoLocal.rows, view, cloudRows, organizationName]);
  const addServer = (draft: Draft, where: { thisComputer: boolean; required?: boolean; toolRules?: McpToolRules; excluded?: string[]; logo?: string } = { thisComputer: false }) => run(async () => {
    // "This computer only": Myself writes where the This computer view does;
    // a checkout keeps it in the checkout.
    const toCloud = (cloudView || checkoutAdd) && !where.thisComputer;
    // Offline keeps Add for This computer only: saved settings take no new Zeros server (Cust-MCP-Page-states #2).
    if (toCloud && cloudLocked) {
      throw new Error(view === "user" || checkoutAdd ? `${cloudLocked}. Tick This computer only to add it here.` : `${cloudLocked}. Try again once you’re back online.`);
    }
    const targetView: CustomizeViewId = where.thisComputer && view === "user" ? "local" : view;
    const localRows = targetView === "local" ? local.rows : repoLocal.rows;
    // Add shows while the first read runs (Cust-MCP-Page-states #1); saving waits for the names it must not repeat.
    if (toCloud && !cloud.data) throw new Error("Your servers are still loading. Try again in a moment.");
    await saveMcpDraft({ draft, initial: null, takenNames: takenNamesFor(toCloud ? addTargetRows : localRows), cloud: toCloud, persist: async (server, secrets) => {
      if (toCloud) {
        if (!cloud.key || !cloud.repositoryKey) throw new Error("Sign in to add a server here.");
        // D4: a new server's changing tools ask first, where something asks.
        // The Share form says the most its tools may do (Cust-MCP-Edit-flows #2).
        const config = toolAccessEnforced({ storage: "cloud", server }) ? { ...server, tool_permissions: where.toolRules ?? NEW_SERVER_TOOL_RULES } : server;
        // Share's Used in goes with the create, by each repository's GitHub ID,
        // so the server is never live in a repository it leaves out (D45).
        const sharing = !!where.excluded?.length && addTargetOwner === "organization" && !addRepository;
        const shared = sharing ? await shareCloudServer(cloud.repositoryKey, {
          owner: addTargetOwner, config, ...(secrets ? { secrets } : {}), usedIn: createUsedIn(where.excluded!, repositories.data),
        }) : null;
        const saved = shared?.extension
          ?? await writeCloudServer(addRepository ? cloud.repositoryKey : cloud.key, { row: null, owner: addTargetOwner, repository: addRepository, config, secrets });
        // Share: "Members can turn it off" unticked requires it (Cust-MCP-Edit-flows #2).
        // The server is saved either way: a failed flag says so and moves on to
        // its drawer, where the switch can be set again, rather than Share twice.
        if (where.required && addTargetOwner === "organization") {
          await setCloudMcpRequired(cloud.key, saved.id, true).catch(() => {
            toast.error("Shared, but members can still turn it off. Try again in its drawer.");
          });
        }
        // A control plane before Used in on create: the repositories it leaves out, after it, the same way.
        if (shared?.excludeLater && where.excluded?.length) {
          const repositoryKey = cloud.repositoryKey;
          // Every response settles before the list is read again, so a late one
          // can't replace the read that reconciles them.
          const results = await Promise.allSettled(where.excluded.map((repository) => setCloudMcpUsedIn(repositoryKey, saved.id, repository, false)));
          if (results.some((result) => result.status === "rejected")) {
            toast.error("Shared, but in every repository. Choose them again in its drawer.");
          }
        }
        // The server is saved either way; its logo can be chosen again in its drawer.
        if (where.logo) await setCloudMcpLogo(cloud.key, saved.id, where.logo).catch(() => { toast.error(LOGO_NOT_SAVED); });
        cloud.refresh();
        return;
      }
      const source = targetView === "local" ? local : repoLocal;
      if (!source.bridge) throw new Error("Connect to the local engine to add this server.");
      if (draft.transport === "stdio" && draft.cwd.trim()) await bridgeMcpValidateWorkingDirectory(source.bridge, draft.cwd.trim(), repoProject?.repoRoot);
      await writeLocalServer(source.bridge, source.execution, {
        repoRoot: targetView === "local" ? undefined : repoProject?.repoRoot, previous: null, server: { ...server, credential_id: crypto.randomUUID() }, secrets,
        ...(toolAccessEnforced({ storage: "local", server }) ? { toolPermissions: NEW_SERVER_TOOL_RULES } : {}),
      });
      // Servers still in the settings file keep no logo: the engine says so.
      if (where.logo) {
        const kept = source.inLocalStore;
        await setLocalServerLogo(source.bridge, source.execution, {
          ...(targetView === "local" || !repoProject ? {} : { repoRoot: repoProject.repoRoot }), name: asString(server.name), logo: where.logo,
        }).catch((error: unknown) => { toast.error(!kept && error instanceof Error && error.message ? `Added without its logo. ${error.message}` : LOGO_NOT_SAVED); });
      }
      source.refreshGateway();
    } });
    const signsIn = draft.transport !== "stdio" && draft.auth === "oauth";
    // A sign-in server's drawer shows its connection steps instead (Cust-MCP-Add-flows #3).
    if (!signsIn) toast.success("MCP server added");
    // The drawer stays and turns into the new server's once its row arrives
    // (Cust-MCP-Add-flows #3); a sign-in server starts its sign-in there.
    if (mounted.current) setPendingAdd({
      name: asString(draft.name).trim(),
      storage: toCloud ? "cloud" : targetView === "local" ? "local" : "repo-local",
      owner: toCloud ? addTargetOwner : null,
      signIn: signsIn,
      at: Date.now(),
    });
  }, "Couldn’t add this MCP server.");

  // ── Connection checks: the last check of the open server's exact owner and
  // definition. Cloud servers check once when the drawer opens; This computer
  // servers check on demand through the Mac engine, as today's editor does.
  const cloudToolsKey = openRow?.storage === "cloud" && cloud.key && openRow.cloud
    ? mcpConnectionKey(cloud.key, openRow.server, openRow.cloud) : null;
  const openLocalSource = openRow && (openRow.storage === "local" || openRow.storage === "repo-local") ? (openRow.repoRoot ? repoLocal : local) : null;
  // Gateway-managed servers (sign-in, API key) report through the gateway. A
  // check never runs a command (the engine's probe refuses STDIO): a chat starts it.
  // Retry on one that couldn’t start runs its saved command once (retryCommand).
  const openLocalAccountsId = openRow && openLocalSource ? localAccountServerId(openRow.server, openLocalSource.inLocalStore) : null;
  const openLocalAccounts = useLocalMcpAccounts(openLocalSource?.bridge ?? null, openLocalSource?.execution ?? "", mcpActive ? openLocalAccountsId : null);
  const localCheckable = !!openLocalSource && !!openRow && openRow.server.auth !== "oauth" && openRow.server.auth !== "header"
    && transportOf(openRow.server) !== "stdio";
  const localCheckKey = localCheckable && openLocalSource.statusKey ? mcpConnectionKey(openLocalSource.statusKey, openRow.server) : null;
  const checkKey = cloudToolsKey ?? localCheckKey;
  const lastCheck = useSyncExternalStore(
    useCallback((listener: () => void) => checkKey ? mcpConnectionCache.subscribe(checkKey, listener) : () => {}, [checkKey]),
    useCallback(() => checkKey ? mcpConnectionCache.getSnapshot(checkKey).data : undefined, [checkKey]),
  );
  const cloudCheck = cloudToolsKey ? lastCheck : undefined;
  const checkRow = openRow?.storage === "cloud" && openRow.server.enabled !== false && transportOf(openRow.server) !== "stdio" ? openRow : null;
  // Results this page's own tool checks stored. A sign-in records the
  // account as connected without tools; that status is not an inventory, so
  // the tools still load unless this exact key has one (an empty list counts).
  const toolChecks = useRef(new WeakSet<object>());
  const refreshCloud = cloud.refresh;
  const needsToolCheck = !cloudCheck || (cloudCheck.tools === undefined && !toolChecks.current.has(cloudCheck));
  useEffect(() => {
    if (!mcpActive || !checkRow?.cloud || !cloud.key || !cloudToolsKey || !needsToolCheck || offline) return;
    const abort = new AbortController();
    const key = cloud.key, extension = checkRow.cloud, checkKey = cloudToolsKey;
    void probeCloudMcp(key, extension.config, {}, extension, abort.signal)
      .then((result) => {
        if (abort.signal.aborted) return;
        rememberMcpConnection(key, extension.config, result, extension);
        const stored = mcpConnectionCache.getSnapshot(checkKey).data;
        if (stored) toolChecks.current.add(stored);
        // The control plane recorded this check: the list shows it once read again.
        if (cloudCheckChanged(extension.lastCheck, result)) refreshCloud();
      })
      .catch(() => {});
    return () => abort.abort();
  }, [mcpActive, checkRow, cloud.key, cloudToolsKey, cloudCheck, needsToolCheck, offline, refreshCloud]);

  const [checking, setChecking] = useState<string | null>(null);
  const checkAbort = useRef<AbortController | null>(null);
  // Another server, a hidden page or an unmount cancels a running check.
  const openKey = openRow?.key ?? null;
  useEffect(() => () => {
    checkAbort.current?.abort();
    checkAbort.current = null;
    if (mounted.current) setChecking(null);
  }, [openKey, mcpActive]);
  const checkLocal = async (row: McpRow) => {
    const source = row.repoRoot ? repoLocal : local;
    const { bridge, execution, statusKey } = source;
    if (!bridge || !statusKey || checkAbort.current) return;
    const abort = new AbortController();
    checkAbort.current = abort;
    const requestId = crypto.randomUUID();
    const cancel = () => { void workspaceOp(bridge, "mcp.cancelProbe", { requestId }).catch(() => {}); };
    abort.signal.addEventListener("abort", cancel, { once: true });
    setChecking(row.key);
    try {
      const result = await workspaceOp(bridge, "mcp.probe", {
        requestId, ...(row.repoRoot ? { repoRoot: row.repoRoot } : {}), server: row.server, secrets: {},
      }, 16_000) as McpProbeResult;
      // A reply for another engine connection is not this server's status.
      if (abort.signal.aborted || runtimeExecutionKey(bridge.executionIdentity) !== execution) return;
      rememberMcpConnection(statusKey, row.server, result);
      // The engine keeps a saved server's check (zeros.db): the list reads it too.
      if (source.inLocalStore) source.refreshLayer();
    } catch (error) {
      if (!abort.signal.aborted && mounted.current) toast.error(error instanceof Error && error.message ? error.message : "Couldn’t check this MCP server.");
    } finally {
      abort.signal.removeEventListener("abort", cancel);
      // Only the run that still owns the check clears it: a cancelled one may settle after a newer one starts.
      if (checkAbort.current === abort) {
        checkAbort.current = null;
        if (mounted.current) setChecking((current) => current === row.key ? null : current);
      }
    }
  };

  // Retry on a This computer command server (Cust-MCP-States #4): the engine
  // runs its SAVED command once, by name, and the row shows the new result.
  const retryCommand = async (row: McpRow) => {
    const source = row.repoRoot ? repoLocal : local;
    const { bridge, execution } = source;
    if (!bridge || checkAbort.current) return;
    const abort = new AbortController();
    checkAbort.current = abort;
    const requestId = crypto.randomUUID();
    const cancel = () => { void workspaceOp(bridge, "mcp.cancelRunCommand", { requestId }).catch(() => {}); };
    abort.signal.addEventListener("abort", cancel, { once: true });
    setChecking(row.key);
    try {
      const result = await workspaceOp(bridge, "mcp.runCommand", {
        requestId, name: asString(row.server.name), ...(row.repoRoot ? { repoRoot: row.repoRoot } : {}),
        // What the row shows: the engine refuses when the saved server it would run is another one.
        command: asString(row.server.command), args: Array.isArray(row.server.args) ? row.server.args.map(asString) : [],
      }, 20_000) as McpProbeResult;
      if (abort.signal.aborted || runtimeExecutionKey(bridge.executionIdentity) !== execution) return;
      if (result.status === "connected" && mounted.current) toast.success(result.toolCount === 1 ? "Started · 1 tool" : `Started · ${result.toolCount ?? 0} tools`);
    } catch (error) {
      if (!abort.signal.aborted && mounted.current) toast.error(error instanceof Error && error.message ? error.message : "Couldn’t start this server.");
    } finally {
      abort.signal.removeEventListener("abort", cancel);
      // Its start failure and output changed either way.
      source.refreshLogs();
      if (checkAbort.current === abort) {
        checkAbort.current = null;
        if (mounted.current) setChecking((current) => current === row.key ? null : current);
      }
    }
  };

  const noBrowserHere = !!signIn.headless && !!openRow && signIn.signingIn === openRow.key && opened?.kind === "server";
  // A finished check is the open server's status, as in today's editor;
  // sign-in servers keep their account status.
  const checkedRow = openRow && lastCheck && openRow.server.auth !== "oauth" && (cloudToolsKey || localCheckable) ? checkedRowOf(openRow, lastCheck) : null;

  // ── Logos: rendered from the device cache, resolved quietly. Servers the
  // gateway connects wait for its status so their reported icons are tried
  // after a catalog favicon and before the host's own favicon.
  const openIcons = openRow && lastCheck?.icons?.length ? lastCheck.icons : undefined;
  const { gatewayLoaded: userGatewayLoaded, gatewayFailed: userGatewayFailed } = local;
  const { gatewayLoaded: repoGatewayLoaded, gatewayFailed: repoGatewayFailed } = repoLocal;
  const logoSources = useMemo((): McpLogoSource[] => {
    const sources = allRows.map((row): McpLogoSource => {
      const reports = (row.storage === "local" || row.storage === "repo-local") && transportOf(row.server) !== "stdio"
        && (row.server.auth === "oauth" || row.server.auth === "header");
      const loaded = row.repoRoot ? repoGatewayLoaded : userGatewayLoaded;
      const failed = reports && !loaded && (row.repoRoot ? repoGatewayFailed : userGatewayFailed);
      return {
        server: row.server,
        ...(row.icons ? { icons: row.icons } : {}),
        iconsSettled: !reports || loaded || failed,
        ...(failed ? { iconsFailed: true } : {}),
        fetchHost: row.storage !== "found",
      };
    });
    if (openRow && openIcons) sources.push({ server: openRow.server, icons: openIcons, iconsSettled: true, fetchHost: openRow.storage !== "found" });
    return sources;
  }, [allRows, repoGatewayLoaded, repoGatewayFailed, userGatewayLoaded, userGatewayFailed, openRow, openIcons]);
  useMcpLogoRefresh(logoSources, { active: mcpActive, online });

  // ── Cloud failure recovery: open that server's drawer ──
  const recoveryOrg = cloudOrganization?.id ?? null;
  const recovery = useSyncExternalStore(subscribeCloudMcpRecovery,
    useCallback(() => recoveryOrg ? cloudMcpRecoverySnapshot(recoveryOrg) : null, [recoveryOrg]));
  const [missingServer, setMissingServer] = useState(false);
  const recoverySignIn = useRef<string | null>(null);
  // The list read a missing server's absence must come from: one that
  // finished after the request was first seen for this exact key.
  const recoveryBaseline = useRef<{ id: string; key: string; after: number } | null>(null);
  const recover = useRef(() => {});
  recover.current = () => {
    if (!surfaceActive || !recovery) return;
    // The MCP list reads only while its tab shows.
    if (category !== "mcp") { selectCategory("mcp"); return; }
    if (!cloud.key) return;
    // The read hook can start revalidation earlier in this same effect flush.
    const snapshot = cloudMcpCache.getSnapshot(cloud.key);
    if (recoveryBaseline.current?.id !== recovery.id || recoveryBaseline.current.key !== cloud.key) {
      recoveryBaseline.current = { id: recovery.id, key: cloud.key, after: snapshot.data ? snapshot.updatedAt : -1 };
      // A retained list may predate the server: read it again.
      if (snapshot.data && !snapshot.loading && !snapshot.refreshing) cloud.refresh();
    }
    if (!cloud.data) return;
    const row = cloud.rows.find((candidate) => candidate.cloud?.id === recovery.serverId);
    if (!row) {
      // Absent only once a fresh exact-key read confirms it. A failed read
      // keeps the request for Retry.
      if (snapshot.data !== cloud.data || snapshot.loading || snapshot.refreshing || snapshot.error ||
          snapshot.updatedAt <= recoveryBaseline.current.after) return;
      setMissingServer(true);
    } else {
      const target: CustomizeViewId = row.owner === "organization" ? "org" : "user";
      if (view !== target) { chooseView(target); return; }
      setMissingServer(false);
      setOpened({ kind: "server", owner: cloud.key, key: row.key });
      lastOpenKey.current = row.key;
      if (row.needsAttention && row.status.action === "connect" && row.status.signIn !== "client" && row.status.signIn !== "redirect"
        && !switchesToSignIn(row) && recoverySignIn.current !== recovery.id) {
        recoverySignIn.current = recovery.id;
        const target = signInTarget(row);
        if (target) void signIn.signIn(target);
      }
    }
    consumeCloudMcpRecovery(recovery);
  };
  // Runs once the destination's list is confirmed, then consumes the request.
  useEffect(() => recover.current(), [surfaceActive, recovery, cloud.key, cloud.data, cloud.loading, cloud.refreshing, cloud.readError, cloud.updatedAt, category, view]);
  // A cloud view without a list already offers Retry for the whole list.
  const recoveryFailed = !!recovery && !!cloud.readError && !cloud.refreshing && !cloud.loading &&
    !(isCloudView(view) && !cloud.data) && !cloud.rows.some((row) => row.cloud?.id === recovery.serverId);

  const scrollMemoryRef = useScrollMemoryRef(`customize:redesign:${category}:${viewOwner}:${view}`);
  const listRefs = useCallback((node: HTMLDivElement | null) => {
    listRef.current = node;
    scrollMemoryRef(node);
  }, [scrollMemoryRef]);

  const selectCategory = (next: CustomizeCategory) => {
    const decoded = decodeCustomizeSelection({ category: next });
    setSelection(decoded);
    setSetting(SELECTION_SETTING_KEY, decoded);
    setOpened(null);
    skills.close();
  };

  /** The one control at a row's end (Set-Prop-customize-mcp): a button when
   * the row needs an action, else its switch. Repository views switch Used in. */
  const repositoryView = view.startsWith("gh:") || view.startsWith("repo:");
  const rowControl = (row: McpRow, name: string, usedHere: boolean | null) => {
    if (signIn.signingIn === row.key) return <Button onClick={signIn.cancel}>Cancel</Button>;
    if (row.storage === "found") return <Button disabled={busy} onClick={() => addToMine(row)}>Add to mine</Button>;
    if (row.storage === "inherited") {
      // Set outside Zeros, so it has no switch here (Cust-MCP-Repos #3).
      return <Badge variant="neutral" className="font-normal" data-mcp-managed=""><Lock aria-hidden="true" />Managed</Badge>;
    }
    // Lost access: kept, not running, its switch greyed (Cust-MCP-Repo-view #5).
    if (row.notRunning) return <Switch aria-label={`Use ${name}`} checked={isEnabled(row.server)} disabled />;
    const here = row.storage === "local" ? localRepository : viewRepository;
    if (usedHere !== null && here) {
      // This computer servers need no network; the organization's wait for it.
      return <Switch aria-label={`Use ${name} in ${here}`} checked={usedHere} disabled={(row.storage === "cloud" && !!cloudLocked) || busy}
        onCheckedChange={(used) => switchUsedHere(row, used)} />;
    }
    const rowLocked = row.storage === "cloud" && !!cloudLocked;
    // Offline: the saved state, greyed (Cust-MCP-Page-states #2).
    if (rowLocked && !repositoryView) {
      const on = row.owner === "organization" && row.cloud?.use !== undefined ? isEnabled(row.server) && !row.memberOff : isEnabled(row.server);
      return <Switch aria-label={`Use ${name}`} checked={on} disabled />;
    }
    if (row.needsAttention) {
      const target = signInTarget(row);
      // Signing in again can't work until the drawer changes something: its
      // own OAuth app (D33) or staying on this computer (D34).
      if (row.status.action === "connect" && (row.status.signIn === "client" || row.status.signIn === "redirect")) {
        return <Button aria-label={`Fix ${name}`} onClick={() => open(row)}>Fix</Button>;
      }
      // Saved without sign-in: only those who may change it switch it to sign-in.
      if (row.status.action === "connect" && target && (row.canEdit || !switchesToSignIn(row))) {
        return <Button disabled={rowLocked || busy || signIn.busy} onClick={() => signInRow(row)}>Sign in</Button>;
      }
      // A rejected key or wrong details: the drawer, where they change.
      if (row.status.problem === "rejected" || row.status.problem === "details") {
        return <Button aria-label={`Fix ${name}`} onClick={() => open(row)}>Fix</Button>;
      }
      // A command server that couldn't start runs its saved command once, as in its drawer.
      if (row.tone === "error" && localCommandRetry(row)) return <Button loading={checking === row.key} disabled={busy} onClick={() => void retryCommand(row)}>Retry</Button>;
      if (row.tone === "error" && target?.kind === "local") return <Button disabled={busy} onClick={() => void signIn.reconnect(target)}>Retry</Button>;
      // A Zeros server checks again when its drawer opens.
      if (row.tone === "error" && row.storage === "cloud") return <Button disabled={rowLocked} onClick={() => open(row)}>Retry</Button>;
      return null;
    }
    // A repository view switches only Used in (D83); turning a server on or
    // off everywhere stays in its own view and its drawer. A server only in
    // this repository keeps its Use switch, which acts here only (Cust-MCP-Repo-view #2).
    if (repositoryView && !ownKeys.has(row.key)) return null;
    if (row.canEdit) {
      return <Switch aria-label={`Use ${name}`} checked={isEnabled(row.server)} disabled={rowLocked || busy}
        onCheckedChange={(enabled) => toggle(row, enabled)} />;
    }
    // A member's own Use of an organization server (D5); D81 keeps a required one on.
    if (row.storage === "cloud" && row.owner === "organization" && row.cloud?.use !== undefined) {
      return <Switch aria-label={`Use ${name}`} checked={!row.memberOff}
        disabled={rowLocked || busy || memberUseLocked(row)}
        onCheckedChange={(use) => changeUse(row, use)} />;
    }
    return null;
  };

  const renderRow = (row: McpRow) => {
    const name = mcpDisplayName(row.server) || "(unnamed)";
    const selected = !!openRow && openRow.key === row.key;
    const origin = viewRepository && row.storage !== "found" && row.storage !== "inherited" ? `${rowOrigin(row, organizationName)} · ` : "";
    const usedHere = viewRepository && canSwitchUsedIn(row)
      ? switching?.key === row.key ? switching.used : usedInRepository(row, viewRepository)
      : repositoryView && localUsedIn && localRoots.length && canSwitchLocalUsedIn(row)
        ? switching?.key === row.key ? switching.used : localUsedInRepositories(row, localRoots, localUsedIn.off) : null;
    const waiting = signIn.signingIn === row.key;
    // Offline, a Zeros server runs on what was saved (Cust-MCP-Page-states #2).
    const saved = row.storage === "cloud" && !!cloudLocked;
    // A server paused with the gateway keeps its place in Servers, with an amber dot (Cust-MCP-Page-states #3).
    const dot = rowDot(row, { waiting, saved });
    // A repository's server, listed in Myself or the organization (Cust-MCP-Repos #2).
    const usedInRepo = !viewRepository && row.repository ? ` · used in ${row.repository.split("/").pop()}` : "";
    // With no origin before it, "off in this repository" starts the line (a checkout's view).
    const statusText = rowStatusText(row);
    const status = origin ? statusText : statusText.charAt(0).toUpperCase() + statusText.slice(1);
    return (
      <div key={row.key} className="flex items-center gap-4">
        <ListRow
          ref={(node) => { if (node) rowButtons.current.set(row.key, node); else rowButtons.current.delete(row.key); }}
          variant="settings"
          className={CUSTOMIZE_ROW}
          selected={selected}
          aria-haspopup="dialog"
          aria-expanded={selected}
          data-customize-row=""
          data-zeros-arrow-navigation=""
          onClick={() => open(row)}
          onKeyDown={(event) => {
            if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
            if (moveRowFocus(listRef.current, event.currentTarget, event.key)) event.preventDefault();
          }}
        >
          {/* Saved settings offline: the row greyed, as its switch (Cust-MCP-Page-states #2). */}
          <span className={cn("shrink-0", saved && "opacity-50")}><McpLogo server={row.server} size="tile" custom={row.customLogo ?? null} /></span>
          <span className="flex min-w-0 flex-1 flex-col gap-px">
            <span data-customize-row-name="" className={cn("truncate text-xs leading-4.5", saved ? CUSTOMIZE_ROW_QUIET_TEXT : "text-fg1")}>{name}</span>
            <span className={cn("flex min-w-0 items-center gap-1.5 text-3xxs leading-4", CUSTOMIZE_ROW_QUIET_TEXT)}>
              <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", dot)} />
              <span className="truncate">
                {waiting ? "Waiting for the browser…" : row.storage === "found" ? row.source
                  : saved ? "Offline · using saved settings" : `${origin}${status}${usedInRepo}`}
              </span>
            </span>
          </span>
        </ListRow>
        {rowControl(row, name, usedHere)}
      </div>
    );
  };

  // Rows in their final shape: logo, name, status (Cust-MCP-Page-states #1).
  const skeleton = (
    [["32%", "46%"], ["26%", "38%"], ["36%", "28%"]].map(([name, status]) => (
      <div key={name} aria-hidden className="flex items-center gap-3 py-1.5">
        <span className="bg-fg1/5 size-7 shrink-0 rounded-md" />
        <span className="flex flex-1 flex-col gap-2">
          <SkeletonLine style={{ width: name }} />
          <SkeletonLine style={{ width: status }} />
        </span>
      </div>
    ))
  );
  const ownLoading = cloudView ? !cloud.data && !cloud.error : view === "local" ? local.loading : repoLocal.loading;
  const ownError = cloudView ? (cloud.error && !cloud.data ? "Couldn’t load MCP servers." : null) : view === "local" ? local.error : repoLocal.error;
  const emptyText = view === "org" ? `${organizationName ?? "Your organization"} hasn’t shared any servers yet` : "No servers yet";
  const openGithubSettings = () => {
    requestUserSettingsSection("org-github");
    useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  };
  const importOffer = view === "local" && attentionRows.length === 0 && extras.found.length > 0
    ? importOfferText(extras.found) : null;
  const ownTitle = repositoryView ? "Only in this repository" : "Servers";
  // An empty organization shows only its empty card (Cust-MCP-Scope #5).
  const orgEmpty = view === "org" && lists.own.length === 0 && !ownLoading && !ownError;
  const ownMeta = view === "org" ? orgEmpty ? undefined : canAdmin ? "You manage these" : "Set by admins" : restRows.length ? String(restRows.length) : undefined;
  const warmSkills = useCallback(() => {
    prefetchExtensions(USER_SKILLS_QUERY);
    if (repoProject) prefetchExtensions({ ...USER_SKILLS_QUERY, repoRoot: repoProject.repoRoot });
  }, [repoProject]);
  const currentLabel = viewLabel(view, {
    organization: organizationName,
    // A checkout that is one of the organization's repositories goes by its
    // GitHub name, as the picker lists it (Cust-MCP-Repo-view #2).
    repository: viewRepository ?? repoProject?.name ?? undefined,
  });

  return (
    <div
      ref={hostRef}
      data-customize-redesign=""
      className="bg-bg1 relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden"
      {...(!surfaceActive ? { inert: "" } : {})}
    >
      <div ref={listRefs} className="min-h-0 flex-1 overflow-y-auto px-6" {...(covered ? { inert: "" } : {})}>
        <div className="mx-auto flex w-full max-w-160 flex-col gap-8 pt-12 pb-12">
          <div className="flex flex-col gap-0.5">
            <h1 ref={headingRef} tabIndex={-1} className="text-fg1 m-0 text-lg leading-7 font-medium outline-none">Customize</h1>
            <p className="text-fg3 m-0 text-xs leading-4.5">Tools and skills for your agents</p>
          </div>
          <Tabs value={category} onValueChange={(value) => selectCategory(value as CustomizeCategory)}>
            <TabsList variant="pill" aria-label="Customize">
              {CUSTOMIZE_CATEGORIES.map((id) => (
                <TabsTrigger
                  variant="pill"
                  key={id}
                  value={id}
                  onPointerEnter={() => { if (surfaceActive && id === "skills") warmSkills(); }}
                  onFocus={() => { if (surfaceActive && id === "skills") warmSkills(); }}
                >
                  {CATEGORY_LABELS[id]}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {category === "mcp" ? (
            <section aria-label="MCP servers" className="flex flex-col gap-6">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 flex-col gap-0.5">
                <h2 className="text-fg1 m-0 flex min-w-0 flex-wrap items-center gap-1 text-base leading-6 font-medium">
                  <span>Install MCPs for</span>
                  <CustomizeViewPicker
                    view={view}
                    label={currentLabel}
                    organizationName={organizationName}
                    myself={!noCloud}
                    localRepos={projects}
                    githubRepos={repositories.data}
                    githubError={repositories.error?.message ?? null}
                    githubDisconnected={repositories.readError instanceof GithubConnectionRequiredError}
                    attention={attention}
                    onChange={chooseView}
                    onWarmRepositories={() => { if (mcpActive) setWarmRepos(true); }}
                    onOpenGithubSettings={openGithubSettings}
                  />
                  {organizationName && view !== "local" && view !== "org" ? <span className="text-fg3 min-w-0 truncate font-normal">in {organizationName}</span> : null}
                </h2>
                <p className="text-fg3 m-0 text-xs leading-4.5">{viewDescription(view, organizationName)}</p>
                </div>
                {/* Lost access to a GitHub repository: nothing can be added there (Cust-MCP-Repo-view #5); its checkout still takes one. */}
                {canAdd && !orgEmpty && !(lostAccess && githubRepo) ? (
                  // Offline keeps Add: This computer still takes a server (Cust-MCP-Page-states #2).
                  <Button ref={addButton} variant="primary" className="shrink-0" disabled={busy}
                    onClick={() => openAdd()}>
                    <Plus aria-hidden="true" />{view === "org" ? "Share a server" : "Add server"}
                  </Button>
                ) : null}
              </div>

              {missingServer ? <MessageRow tone="warning" role="status" flush>This MCP server is no longer available in this organization.</MessageRow> : null}
              {recoveryFailed ? (
                <MessageRow tone="error" role="alert" flush actions={<Button variant="ghost" size="compact" onClick={cloud.refresh}>Retry</Button>}>
                  Couldn’t load this MCP server.
                </MessageRow>
              ) : null}

              {cloudView && !signedIn ? (
                <SettingsList className="py-12" data-customize-signed-out="">
                  <EmptyState
                    icon={Lock}
                    tile
                    title={view === "org" ? `Sign in to see ${organizationName ?? "your organization"}’s servers` : "Sign in to see your servers"}
                    action={(
                      <Button variant="primary" onClick={() => {
                        void auth.startBrowserSignIn().then((result) => { if (!result.ok && result.error) toast.error(result.error); }).catch(() => {});
                      }}>Sign in</Button>
                    )}>
                    {view === "org" ? "Shared servers come from Zeros." : "Myself servers are saved on Zeros."} Servers on This computer keep working while you’re signed out.
                  </EmptyState>
                </SettingsList>
              ) : cloudView && !cloudOrganization ? (
                <p className="text-fg2 m-0 py-12 text-center text-xs leading-4.5">This organization has no cloud.</p>
              ) : (
                <>
                  {locked || (checkoutRepo && cloudLocked) ? (
                    <MessageRow tone="warning" role="status" flush
                      actions={<Button variant="secondary" size="compact" onClick={cloud.refresh}><RefreshCw aria-hidden="true" />Retry</Button>}>
                      Can’t reach Zeros. Servers on this computer still work.
                    </MessageRow>
                  ) : null}
                  {gatewayDown ? (
                    // Cust-MCP-Page-states #3: an error, worded as the frame has it.
                    <MessageRow tone="error" role="alert" flush
                      actions={<Button variant="secondary" size="compact" onClick={() => {
                        if (local.bridge) void signIn.reconnect({ bridge: local.bridge, statusKey: local.statusKey });
                      }}><RefreshCw aria-hidden="true" />Retry</Button>}>
                      Zeros couldn’t start the tool gateway on this computer
                    </MessageRow>
                  ) : null}
                  {lostAccess
                    ? (
                      // Lost access (Cust-MCP-Repo-view #5): the servers stay, cloud chats stop using them.
                      <NoticeCard tone="warning" role="status" data-customize-lost-access=""
                        title={`You no longer have access to ${viewRepository} on GitHub`}
                        detail="Its servers are kept but don’t run in cloud chats until access comes back."
                        action={<Button variant="secondary" size="compact" onClick={openGithubSettings}>GitHub settings</Button>} />
                    ) : null}
                  {attentionRows.length > 0 ? (
                    <ListSection title="Needs attention" meta={String(attentionRows.length)}>{attentionRows.map(renderRow)}</ListSection>
                  ) : null}
                  {restRows.length === 0 && attentionRows.length > 0 && !ownError && !ownLoading ? null : (
                    <ListSection title={ownTitle} meta={ownMeta} aria-busy={(ownLoading && lists.own.length === 0) || undefined}>
                      {ownError ? (
                        <MessageRow tone="error" role="alert" flush
                          actions={cloudView ? <Button variant="ghost" size="compact" onClick={cloud.refresh}>Retry</Button> : undefined}>
                          {ownError}
                        </MessageRow>
                      ) : null}
                      {ownLoading && lists.own.length === 0 ? skeleton
                        : restRows.length === 0 && !ownError ? (<>
                          {importOffer ? (
                            // First run: an offer for what other tools have (D10, Cust-MCP-Page-states #4).
                            <div className="flex items-center gap-3 py-1.5" data-customize-import-offer="">
                              <span aria-hidden="true" className="bg-bg2 text-fg2 flex size-7 shrink-0 items-center justify-center rounded-md"><Download className="size-3.5" /></span>
                              <span className="flex min-w-0 flex-1 flex-col gap-px">
                                <span className="text-fg1 truncate text-xs leading-4.5">{importOffer.title}</span>
                                <span className="text-fg3 truncate text-3xxs leading-4">{importOffer.names}</span>
                              </span>
                              <Button onClick={() => openAdd("import")}>Import</Button>
                            </div>
                          ) : null}
                          {/* One quiet row; only someone who can share gets the action (D31). */}
                          <div className="flex min-h-12 items-center justify-between gap-4" data-customize-empty="">
                            <p className="text-fg3 m-0 text-xs leading-4.5">{emptyText}</p>
                            {view === "org" && canAdd ? <Button variant="secondary" disabled={busy} onClick={() => openAdd()}>Share a server</Button> : null}
                          </div>
                        </>) : (<>
                          {restRows.map(renderRow)}
                          {shownRemoved && view === "org" ? (
                            // Until the member closes its drawer, the removed server keeps its place, greyed.
                            <ListRow variant="settings" className={CUSTOMIZE_ROW} selected aria-haspopup="dialog" aria-expanded data-customize-removed-row="">
                              <span className="opacity-50"><McpLogo server={shownRemoved.server} size="tile" custom={shownRemoved.customLogo ?? null} /></span>
                              <span className="flex min-w-0 flex-1 flex-col gap-px">
                                <span className={cn("truncate text-xs leading-4.5", CUSTOMIZE_ROW_QUIET_TEXT)}>{mcpDisplayName(shownRemoved.server) || "(unnamed)"}</span>
                                <span className={cn("flex min-w-0 items-center gap-1.5 text-3xxs leading-4", CUSTOMIZE_ROW_QUIET_TEXT)}>
                                  <span aria-hidden="true" className="bg-fg3 size-1.5 shrink-0 rounded-full" />
                                  <span className="truncate">Removed by an admin</span>
                                </span>
                              </span>
                            </ListRow>
                          ) : null}
                          {view === "org" && canAdd && !locked ? (
                            // Admins add from the end of the list too (Cust-MCP-Scope #3).
                            <ListRow variant="settings" className={CUSTOMIZE_ROW} data-customize-add-row="" disabled={busy} onClick={() => openAdd()}>
                              <span aria-hidden="true" className="text-fg3 flex size-7 shrink-0 items-center justify-center"><Plus className="size-3.5" /></span>
                              <span className={cn("text-xs leading-4.5", CUSTOMIZE_ROW_QUIET_TEXT)}>Add a shared server</span>
                            </ListRow>
                          ) : null}
                        </>)}
                    </ListSection>
                  )}
                  {lists.groups.map((group) => group.rows.length > 0 ? (
                    <ListSection key={group.title} title={group.title} meta={group.meta ?? String(group.rows.length)} {...(group.note ? { note: group.note } : {})}>
                      {group.rows.map(renderRow)}
                    </ListSection>
                  ) : null)}
                  {view === "local" && extras.inheritedError && !local.error
                    ? <MessageRow tone="error" role="alert" flush>Couldn’t load inherited servers.</MessageRow> : null}
                </>
              )}
            </section>
          ) : (
            skills.list
          )}
        </div>
      </div>
      <SideDrawer
        open={drawerOpen}
        mode={mode}
        onClose={() => { if (skillDrawerOpen) skills.close(); else setOpened(null); }}
        returnFocusTo={() => category === "skills" ? skills.returnFocus()
          : lastOpenKey.current === null ? addButton.current : rowButtons.current.get(lastOpenKey.current) ?? null}
        escapeScope={listRef}
        active={surfaceActive}
        initialFocus={skillDrawerOpen ? "title" : "first-control"}
      >
        {skillDrawerOpen ? skills.drawer : shownRemoved ? (
          <McpServerDrawerContent
            key={shownRemoved.key}
            row={shownRemoved}
            organizationName={organizationName}
            busy={false}
            signingIn={false}
            signInWaiting={false}
            removed
            actions={REMOVED_ACTIONS}
          />
        ) : openRow ? (
          <McpServerDrawerContent
            key={openRow.key}
            row={checkedRow ?? openRow}
            organizationName={organizationName}
            locked={openRow.storage === "cloud" ? cloudLocked : null}
            busy={busy}
            signingIn={signIn.signingIn === openRow.key}
            signInWaiting={signIn.busy && signIn.signingIn !== openRow.key}
            signInWaitingFor={signInWaitingFor(openRow)}
            tools={openRow.tools ?? lastCheck?.tools}
            readOnlyTools={openRow.tools ? openRow.readOnlyTools : lastCheck?.readOnlyTools}
            toolsUpdatedAt={openRow.tools ? openLocalSource?.gatewayUpdatedAt : checkKey ? mcpConnectionCache.getSnapshot(checkKey).updatedAt : undefined}
            checking={checking === openRow.key}
            lastCheck={lastCheck}
            placement={thisComputerOnly(openRow, placementContext)}
            moveDestination={moveDestination(openRow)}
            repository={viewRepository}
            repositories={{ data: repositories.data, error: repositories.error?.message ?? null }}
            localAccounts={openLocalAccountsId ? openLocalAccounts.data ?? null : null}
            localUsedIn={localUsedIn && canSwitchLocalUsedIn(openRow) ? localUsedInChoices(asString(openRow.server.name), projects, localUsedIn.off) : null}
            localNewRepositories={localUsedIn?.newOff && canSwitchLocalUsedIn(openRow) ? !localUsedIn.newOff.has(asString(openRow.server.name).trim().toLowerCase()) : null}
            waitingForCode={noBrowserHere}
            callbackUrl={openRow.storage === "cloud" ? cloudMcpCallbackUrl() : openLocalSource?.callbackUrl ?? null}
            cloudLogs={openRow.storage === "cloud" ? openCloudLogs : null}
            actions={{
              onToggle: (enabled) => toggle(openRow, enabled),
              onToolChange: (tool, mode) => setTool(openRow, tool, mode),
              onToolGroupChange: (group, mode) => setToolGroup(openRow, group, mode),
              onSaveConnection: (draft) => saveConnection(openRow, draft),
              ...(logoChangeable(openRow) ? {
                onSetLogo: (logo: string | null, name: string) => run(() => saveLogo(openRow, name, logo), "Couldn’t change this logo."),
              } : {}),
              onRemove: () => remove(openRow),
              onSignIn: () => signInRow(openRow, checkedRow ?? openRow),
              ...(openRow.storage !== "cloud" ? {
                onSignInWithoutBrowser: () => { const target = signInTarget(openRow); if (target) void signIn.signIn(target, { browser: false }); },
                // A command server that couldn't start runs its saved command once; others reconnect.
                onRetry: localCommandRetry(openRow) ? () => void retryCommand(openRow) : () => { const target = signInTarget(openRow); if (target?.kind === "local") void signIn.reconnect(target); },
              } : { onRetry: () => { if (cloudToolsKey) mcpConnectionCache.forget(cloudToolsKey); cloud.refresh(); } }),
              // Sign out (Cust-MCP-Accounts #2): This computer forgets its
              // tokens; a Zeros server forgets only your own sign-in.
              onSignOut: () => { const target = signInTarget(openRow); if (target) void signIn.signOut(target); },
              ...(signIn.reopenable && signIn.signingIn === openRow.key ? { onOpenBrowserAgain: signIn.openAgain } : {}),
              onCancelSignIn: signIn.cancel,
              // Only a This computer server the engine ran keeps a log on this Mac.
              ...(openRow.logPath ? { onOpenLogs: () => { void revealInFinder(openRow.logPath!).catch(() => toast.error("Couldn’t show the logs.")); } } : {}),
              ...(localCheckable ? { onCheck: () => void checkLocal(openRow) } : {}),
              ...(localCheckable ? { onRefreshTools: () => void checkLocal(openRow) }
                : checkRow && cloudToolsKey ? { onRefreshTools: () => mcpConnectionCache.forget(cloudToolsKey) }
                  : openRow.storage === "local" && signInTarget(openRow)?.kind === "local" ? {
                    onRefreshTools: () => { const target = signInTarget(openRow); if (target?.kind === "local") void signIn.reconnect(target); },
                  } : {}),
              ...(openRow.storage === "found" || openRow.storage === "inherited" ? { onAddToMine: () => addToMine(openRow) } : {}),
              onMove: (toThisComputer, secrets, name) => move(openRow, toThisComputer, secrets, name),
              ...(openRow.storage === "cloud" && openRow.owner === "organization" ? {
                onUse: (use: boolean) => changeUse(openRow, use),
                onRequired: (required: boolean) => changeRequired(openRow, required),
                // U9: members make its tools stricter for themselves.
                ...(!openRow.canEdit ? { onMemberToolRules: (rules: McpToolRules | null) => changeMemberToolRules(openRow, rules) } : {}),
              } : {}),
              // Used in: shared servers and your own (D45, D85).
              ...(openRow.storage === "cloud" && !openRow.repository ? {
                onUsedIn: (repository: string, used: boolean) => changeUsedIn(openRow, repository, used),
                onUsedInNew: (used: boolean, repositories: string[]) => changeUsedInNew(openRow, used, repositories),
              } : localUsedIn && canSwitchLocalUsedIn(openRow) ? {
                onUsedIn: (repoRoot: string, used: boolean) => changeLocalUsedIn(openRow, repoRoot, used),
                onUsedInNew: (used: boolean, repoRoots: string[]) => changeLocalUsedInNew(openRow, used, repoRoots),
              } : {}),
              ...(openRow.storage === "cloud" && viewRepository ? { onRepositoryAccount: (accountId: string) => changeRepositoryAccount(openRow, accountId) } : {}),
              ...(accountActions(openRow) ? { accounts: accountActions(openRow)! } : {}),
            }}
          />
        ) : addOpen ? (
          <McpAddDrawerContent
            key={`${view}:${opened?.owner ?? ""}:${opened?.kind === "add" ? opened.step ?? "" : ""}`}
            targetLabel={currentLabel}
            targetHint={addTargetHint(view, organizationName)}
            takenNames={takenNamesFor(addTargetRows)}
            {...(githubRepo && organizationName ? {
              // Members see the owner fixed to Myself (Cust-MCP-Edit-flows #5).
              owner: canAdmin ? addOwner : "user" as const,
              owners: [{ value: "user" as const, label: "Myself" }, { value: "organization" as const, label: organizationName }],
              ...(canAdmin ? { onOwnerChange: setAddOwner } : {}),
              repository: githubRepo,
            } : {})}
            {...(view === "org" && canAdmin && organizationName ? { shareWith: organizationName } : {})}
            canImport={view === "local"}
            thisComputerOption={view === "user" || checkoutAdd}
            thisComputerFixed={view === "local"}
            repositories={{ data: repositories.data, error: repositories.error?.message ?? null }}
            inCloud={cloudView || checkoutAdd}
            secretsStayHere={!cloudView && !checkoutAdd}
            {...(checkoutAdd && repoProject ? { thisComputerNote: `Adds to ${repoProject.name} on this computer only.` } : {})}
            {...(opened?.kind === "add" && opened.step ? { initialStep: opened.step } : {})}
            findDuplicate={(server) => findDuplicateAddress(server, addressEntries, view)}
            onAdd={addServer}
            onCancel={() => setOpened(null)}
          />
        ) : null}
      </SideDrawer>
      <McpNoBrowserSignInDialog
        // A dialog over the page, with the drawer waiting behind it (Cust-MCP-Signin #2).
        state={signIn.headless}
        busy={signIn.headlessBusy}
        onCancel={signIn.cancel}
        onComplete={(code) => void signIn.completeHeadless(code)}
      />
    </div>
  );
}
