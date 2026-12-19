// ──────────────────────────────────────────────────────────
// Customize redesign: MCP sources per view
// ──────────────────────────────────────────────────────────
//
// One row shape for every storage owner, built from today's reads:
//   This computer and local repositories → the Mac engine's settings layers,
//     gateway status, composed (managed) servers and other tools' configs.
//   Myself, the organization and its repositories → the control plane's
//     extensions for the selected organization (`readCloudMcp`).
// Every read is keyed by its exact owner (RULES §4): a reply for another
// engine connection, account or organization is never shown here.
//
// This computer requests name no workspace, cwd or cloud key, so the
// workspace runtime routes them to the Mac engine whichever workspace tab is
// active; cloud reads never depend on the active workspace.

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import {
  bridgeMcpScanNative,
  bridgeMcpSetUsedIn,
  bridgeMcpUsedIn,
  bridgeSettingsRead,
  workspaceOp,
  type ComposedMcpServerWire,
  type DiscoveredMcpSourceWire,
  type GatewayBackendStatusWire,
  type McpGatewayStatusWire,
  type McpServerIconWire,
  type McpServerLogWire,
  type McpStoredCheckWire,
  type McpOrganizationStatusWire,
  bridgeMcpServerLogs,
  bridgeMcpOrganizationStatus,
  type McpUsedInWire,
  type SettingsReadWire,
} from "../../../platform/bridge/workspace-bridge";
import { runtimeExecutionKey, type RuntimeClient } from "../../../platform/bridge/ws-client";
import { KeyedAsyncCache } from "../../../shared/lib/keyed-async-cache";
import { useCachedRead } from "../../../state/use-cached-read";
import { useRecoveringRead } from "../../../state/use-recovering-read";
import { mcpGatewayStatusCache, mcpOrganizationStatusCache, mcpOrganizationStatusKey, mcpServerLogsCache, mcpServerLogsKey } from "../../../state/read-caches";
import { useBridge } from "../../../platform/bridge/use-bridge";
import { primeSettingsLayer, useSettingsChanged, useSettingsLayer } from "../../settings/use-settings";
import { getMcpSecret } from "../../agent/mcp-secrets";
import { layerLabel, rawFromComposed, useMcpComposedRead, useMcpGatewayStatusRead } from "../customize-mcp";
import { mcpConnectionView, type McpConnectionView } from "../mcp-connection-view";
import type { McpSecretChanges } from "../mcp-form-save";
import { importToSettings } from "../mcp-import-dialog";
import { asString, MCP_SECRET_SENTINEL, readRawServers, transportOf, type RawServer } from "../mcp-server-model";
import { isMcpCustomLogo } from "../../../../../shared/mcp-custom-logo";
import {
  cloudMcpCache,
  cloudMcpKey,
  readCloudMcp,
  readCloudMcpRepositories,
  removeCloudMcp,
  restoreCloudMcp,
  saveCloudMcp,
  setCloudMcpAccountRepository,
  setCloudMcpUse,
  setCloudMcpMemberToolRules,
  setCloudMcpUsedIn,
  setCloudMcpNewRepositories,
  type CloudMcpCreateUsedIn,
  type CloudMcpExtension,
  type CloudMcpLastCheck,
  type CloudMcpRepositoryOption,
} from "../mcp-cloud-api";
import type { McpProbeResult } from "../mcp-server-editor";
import { cloudSecretFields, comparedThisComputer, foundToolName, importedSourceText, mcpRowIds, mcpSourceText, placeKnown, type McpToolRules } from "./mcp-drawer-model";
import { githubRepositoryOfRemote, rowNeedsAttention, type CustomizeViewId, type GithubPlacement, type McpAvailability } from "./customize-view-model";

export interface McpRow extends McpAvailability {
  /** Unique across views and stable while the server exists. */
  key: string;
  server: RawServer;
  /** The views this row is listed in. */
  views: CustomizeViewId[];
  /** Metadata › Source. */
  source: string;
  canEdit: boolean;
  status: McpConnectionView;
  tone: McpConnectionView["tone"];
  detail?: string;
  toolCount?: number;
  tools?: string[];
  /** The names in `tools` the server marks read-only. */
  readOnlyTools?: string[];
  /** Icons the server reported when it connected (gateway servers). */
  icons?: McpServerIconWire[];
  needsAttention: boolean;
  cloud?: CloudMcpExtension;
  /** Local repository rows: the repository root they belong to. */
  repoRoot?: string;
  /** An organization server the person turned off for themselves (D5), or
   * one their own off copy keeps off (D57, `offByCopy`). */
  memberOff?: boolean;
  /** D57: the person's own copy of its name is off, which keeps this
   * organization server off for them until they turn theirs on or remove it. */
  offByCopy?: boolean;
  /** Repository views: its Used in leaves this repository out (D45). */
  notUsedHere?: boolean;
  /** A Myself or organization server as it runs on this computer, in an
   * organization-owned Local workspace (U1); `status` stays the cloud's. */
  thisComputer?: McpConnectionView;
  /** A This computer command server that couldn't start for a chat (Cust-MCP-States #4). */
  startFailure?: NonNullable<McpServerLogWire["failure"]>;
  /** Its output log on this Mac, for Open logs (Cust-MCP-Accounts #3). */
  logPath?: string;
  /** A repository view you lost access to: its own servers don't run (Cust-MCP-Repo-view #5). */
  notRunning?: boolean;
  /** A Myself server moved here from This computer while this page was open:
   * its sign-ins here weren't uploaded (Cust-MCP-RunsIn #4). */
  movedToCloud?: boolean;
  /** Rows from other tools' configs (D1): the discovered definition. */
  found?: DiscoveredMcpSourceWire["servers"][number];
  /** Found rows: the tool it was found in, kept as the server's Source once added. */
  foundIn?: string;
  /** The logo chosen for it (Cust-MCP-Add-flows #2), shown in place of the one found for it. */
  customLogo?: string;
}

const TONE_RANK: Record<McpConnectionView["tone"], number> = { neutral: 0, success: 1, warning: 2, error: 3 };

function finishRow(row: Omit<McpRow, "tone" | "needsAttention">): McpRow {
  // A problem in either place needs attention once both are known (U1).
  const here = comparedThisComputer(row);
  const placed = here && TONE_RANK[here.tone] > TONE_RANK[row.status.tone] ? here.tone : row.status.tone;
  // Turned off for yourself (D5): it runs nowhere for you, so it needs nothing.
  const tone = row.memberOff ? "neutral" : placed;
  return { ...row, tone, needsAttention: !row.memberOff && rowNeedsAttention({ server: row.server, tone }) };
}

/** The open server with a check the drawer just ran as its status, joined
 * with this computer's state as the list joins it (U1), so the drawer never
 * reads "Connected" where the row names a problem in either place. */
export function checkedRow(row: McpRow, check: McpProbeResult): McpRow {
  const { tone: _tone, needsAttention: _needsAttention, ...rest } = row;
  return finishRow({ ...rest, status: mcpConnectionView(row.server, check), ...(check.toolCount !== undefined ? { toolCount: check.toolCount } : {}) });
}

// ── Pure row builders ────────────────────────────────────

/** A sign-in or API-key server while this computer's tool gateway is down. */
export const GATEWAY_PAUSED: McpConnectionView = {
  label: "Paused on this computer",
  hint: "Zeros couldn’t start the tool gateway on this computer.",
  tone: "neutral",
};
const isEnabledServer = (server: RawServer) => server.enabled !== false;

/** Servers in one local settings layer, joined with the gateway status of
 * that exact layer. A gateway that cannot start pauses its managed servers;
 * the page names the one problem (Cust-MCP-Page-states #3). */
export function localRows(input: {
  servers: readonly RawServer[];
  gateway: McpGatewayStatusWire | undefined;
  view: CustomizeViewId;
  storage: "local" | "repo-local";
  repoRoot?: string;
  repositoryName?: string;
  canEdit: boolean;
  /** The engine's start failures and logs, by server name (`mcp.serverLogs`). */
  logs?: readonly McpServerLogWire[];
  /** When each server was added, by lowercase name (zeros.db; settings files have none). */
  addedAt?: Readonly<Record<string, string>>;
  /** The tool each imported server came from, by lowercase name (zeros.db). */
  importedFrom?: Readonly<Record<string, string>>;
  /** Each server's last connection check, by lowercase name (zeros.db), so it reads the same after a restart. */
  lastCheck?: Readonly<Record<string, McpStoredCheckWire>>;
  /** The logo chosen for each server, by lowercase name (zeros.db). */
  logos?: Readonly<Record<string, string>>;
}): McpRow[] {
  const statuses = new Map<string, GatewayBackendStatusWire>((input.gateway?.servers ?? []).map((row) => [row.name, row]));
  const logs = new Map((input.logs ?? []).map((entry) => [entry.name, entry]));
  const ids = mcpRowIds(input.servers, input.view);
  return input.servers.map((server, index) => {
    const managed = server.auth === "oauth" || server.auth === "header";
    const status = managed && statuses.get(asString(server.name))?.url === server.url ? statuses.get(asString(server.name)) : undefined;
    const down = managed && !!input.gateway?.error;
    const logged = logs.get(asString(server.name));
    // A command the engine couldn't start (Cust-MCP-States #4); sign-in and
    // API-key servers report through the gateway instead.
    const failure = transportOf(server) === "stdio" ? logged?.failure : undefined;
    // A server the gateway doesn't run (no sign-in or API key) has only its
    // last check; the others report through the gateway.
    const check = !managed && transportOf(server) !== "stdio" ? input.lastCheck?.[asString(server.name).toLowerCase()] : undefined;
    const logo = input.logos?.[asString(server.name).toLowerCase()];
    return finishRow({
      key: ids[index]!,
      server,
      views: [input.view],
      storage: input.storage,
      ...(input.repoRoot ? { repoRoot: input.repoRoot } : {}),
      ...(input.repositoryName ? { repositoryName: input.repositoryName } : {}),
      source: (() => {
        const name = asString(server.name).toLowerCase(), tool = input.importedFrom?.[name];
        return tool ? importedSourceText(tool, input.addedAt?.[name]) : mcpSourceText("added", undefined, input.addedAt?.[name]);
      })(),
      canEdit: input.canEdit,
      status: down && isEnabledServer(server) ? GATEWAY_PAUSED
        : check ? mcpConnectionView(server, checkResult(check)) : mcpConnectionView(server, undefined, failure ? "error" : status?.state, status?.reason),
      detail: (down ? input.gateway?.error : failure ? failure.detail : status?.detail) ?? undefined,
      ...(failure ? { startFailure: failure } : {}),
      ...(logged?.log?.path ? { logPath: logged.log.path } : {}),
      ...(status?.state === "connected" ? { toolCount: status.tools?.length ?? status.toolCount, ...(status.tools ? { tools: status.tools } : {}),
        ...(status.readOnlyTools ? { readOnlyTools: status.readOnlyTools } : {}) } : {}),
      ...(status?.icons?.length ? { icons: status.icons } : {}),
      ...(check?.status === "connected" && check.toolCount !== undefined && isEnabledServer(server) ? { toolCount: check.toolCount } : {}),
      ...(isMcpCustomLogo(logo) ? { customLogo: logo } : {}),
    });
  });
}

/** Who sets a server from another settings layer, in place of its state
 * (Cust-MCP-Repos #3). */
function inheritedStatus(source: string): McpConnectionView {
  const label = source === "managed" ? "Set by this computer’s admin profile"
    : source === "team" ? "Set by your team’s settings" : `Set by ${layerLabel(source)} settings`;
  return { label, hint: "", tone: "neutral" };
}

/** Servers this computer gets from other settings layers (managed, team),
 * read-only. Names already in the user layer win. They list with This
 * computer's servers, saying who sets them (Cust-MCP-Repos #3). */
export function inheritedRows(composed: readonly ComposedMcpServerWire[] | undefined, ownNames: ReadonlySet<string>): McpRow[] {
  return (composed ?? [])
    .filter((row) => row.source !== "user" && !ownNames.has(row.name))
    .map((row) => finishRow({
      key: `${row.source}:${row.name}`,
      server: rawFromComposed(row),
      views: ["local"],
      storage: "inherited",
      source: layerLabel(row.source),
      canEdit: false,
      status: inheritedStatus(row.source),
    }));
}

/** Servers in other tools' configs that are not yet on this computer (D1). */
export function foundRows(sources: readonly DiscoveredMcpSourceWire[] | undefined, ownNames: ReadonlySet<string>): McpRow[] {
  const seen = new Set<string>();
  const rows: McpRow[] = [];
  for (const source of sources ?? []) {
    for (const found of source.servers) {
      const key = `found:${source.source}:${found.name}`;
      if (ownNames.has(found.name) || seen.has(key)) continue;
      seen.add(key);
      const server: RawServer = found.transport === "stdio"
        ? { name: found.name, transport: "stdio", command: found.command, ...(found.args?.length ? { args: found.args } : {}) }
        : { name: found.name, transport: found.transport, url: found.url };
      rows.push(finishRow({
        key, server, found, foundIn: foundToolName(source.label), views: ["local"], storage: "found", source: `From ${source.label}`, canEdit: false,
        // Not added: it runs nowhere in Zeros, so it never needs attention.
        status: { label: "Not added", hint: "Add it to use it with your agents.", tone: "neutral" },
      }));
    }
  }
  return rows;
}

/** Control-plane servers of one organization. Members read the
 * organization's servers; `canEdit` comes from the control plane. */
export function cloudRows(extensions: readonly CloudMcpExtension[] | undefined, input: {
  editable: boolean;
  /** How each server runs on this computer, by id (`mcp.organizationStatus`), for this organization only. */
  thisComputer?: ReadonlyMap<string, McpOrganizationStatusWire>;
}): McpRow[] {
  return (extensions ?? []).map((extension) => {
    const views: CustomizeViewId[] = [extension.owner === "organization" ? "org" : "user"];
    if (extension.repository) views.push(`gh:${extension.repository}`);
    const cloud = cloudStatus(extension);
    const running = input.thisComputer?.get(extension.id);
    const thisComputer = running ? mcpConnectionView(extension.config, undefined, running.state, running.reason) : undefined;
    // A problem only this computer has: its reason, for the drawer.
    const hereOnly = thisComputer && cloud.status.tone === "success" && placeKnown(thisComputer) && thisComputer.tone !== "success";
    return finishRow({
      key: `cloud:${extension.id}`,
      server: extension.config,
      cloud: extension,
      views,
      storage: "cloud",
      owner: extension.owner,
      repository: extension.repository,
      source: mcpSourceText(extension.owner === "organization" ? "shared" : "added", extension.createdBy, extension.createdAt),
      canEdit: input.editable && extension.canEdit,
      ...(extension.owner === "organization" && (extension.use === false || extension.offByCopy) ? { memberOff: true } : {}),
      ...(extension.owner === "organization" && extension.offByCopy ? { offByCopy: true } : {}),
      ...cloud,
      ...(thisComputer ? { thisComputer } : {}),
      ...(hereOnly ? { detail: running?.detail ?? thisComputer.hint } : {}),
      ...(isMcpCustomLogo(extension.logo) ? { customLogo: extension.logo } : {}),
    });
  });
}

/** A cloud row's status: a sign-in server's account, else the last check of
 * this revision (anyone's for a shared server, as its keys are everyone's). */
function cloudStatus(extension: CloudMcpExtension): Pick<McpRow, "status" | "toolCount"> {
  const check = extension.lastCheck ?? undefined;
  const toolCount = check?.status === "connected" ? check.toolCount : undefined;
  if (extension.config.auth === "oauth") {
    const status = mcpConnectionView(extension.config, undefined, extension.oauth?.status, extension.oauth?.reason);
    return { status, ...(extension.oauth?.status === "connected" && toolCount !== undefined ? { toolCount } : {}) };
  }
  return {
    status: mcpConnectionView(extension.config, check && checkResult(check)),
    ...(toolCount !== undefined ? { toolCount } : {}),
  };
}

const checkResult = (check: CloudMcpLastCheck | McpStoredCheckWire): McpProbeResult => ({
  status: check.status,
  stages: check.failedStage ? [{ stage: check.failedStage, status: "failed" }] : [],
  ...(check.toolCount !== undefined ? { toolCount: check.toolCount } : {}),
});

/** Whether a check the drawer just made differs from the list's, so the
 * list reads the one the control plane recorded. */
export function cloudCheckChanged(listed: CloudMcpLastCheck | null | undefined, result: McpProbeResult): boolean {
  if (!listed || listed.status !== result.status) return true;
  if (result.status === "connected") return listed.toolCount !== result.toolCount;
  return listed.failedStage !== result.stages.find((stage) => stage.status === "failed")?.stage;
}

/** Where a row in a repository view comes from. */
export function rowOrigin(row: Pick<McpRow, "storage" | "owner">, organizationName: string | null): string {
  if (row.storage !== "cloud") return "This computer";
  return row.owner === "organization" ? organizationName ?? "Organization" : "Myself";
}

/** Whether a server's Used in includes a repository (D45): every repository
 * unless one is excluded. Names compare without case, as the control plane
 * stores them. */
export function usedInRepository(row: Pick<McpRow, "cloud">, repository: string): boolean {
  const name = repository.toLowerCase(), usedIn = row.cloud?.usedIn;
  if ((usedIn?.excluded ?? []).some((excluded) => excluded.toLowerCase() === name)) return false;
  // New repositories off: only the repositories it names.
  return usedIn?.newRepositories !== false || (usedIn.included ?? []).some((included) => included.toLowerCase() === name);
}

/** A repository view (D42): servers added only for this repository, then the
 * ones it gets from Myself, This computer and the organization. Servers whose
 * Used in leaves this repository out stay listed, off, after the rest.
 * `placed` holds rows switched in the list during this visit (D83) by key,
 * with whether they were used before: they keep that place until the view
 * opens again, so the row stays under the pointer and Undo is easy.
 * `lostAccess`: the person can no longer reach the repository on GitHub. */
export function repositoryViewRows(repository: string, cloud: readonly McpRow[], local: readonly McpRow[], placed?: ReadonlyMap<string, boolean>, lostAccess = false): { own: McpRow[]; also: McpRow[] } {
  const name = repository.toLowerCase();
  // Lost access (Cust-MCP-Repo-view #5): its own servers are kept but don't
  // run, so they need nothing until access comes back.
  const own = cloud.filter((row) => row.repository?.toLowerCase() === name)
    .map((row) => lostAccess ? { ...row, notRunning: true, tone: "neutral" as const, needsAttention: false } : row);
  const shared = cloud.filter((row) => !row.repository);
  const here = (row: McpRow): McpRow => usedInRepository(row, name) ? row : { ...row, notUsedHere: true, tone: "neutral" as const, needsAttention: false };
  const mine = shared.filter((row) => row.owner !== "organization").map(here);
  const organization = shared.filter((row) => row.owner === "organization").map(here);
  const listedUsed = (row: McpRow) => placed?.get(row.key) ?? !row.notUsedHere;
  const unused = (row: McpRow) => !listedUsed(row);
  // Myself, This computer, then the organization; those off here last (Cust-MCP-Repo-view #2),
  // This computer ones off here after every other (D45).
  return {
    own,
    also: [
      ...mine.filter(listedUsed), ...local.filter(listedUsed), ...organization.filter(listedUsed),
      ...mine.filter(unused), ...organization.filter(unused), ...local.filter(unused),
    ],
  };
}

/** Whether a row's Used in can change from a repository list (D83, D85):
 * a server for every repository, by whoever may edit it (admins for the
 * organization's, the owner for their own). Offline only disables it. */
export function canSwitchUsedIn(row: Pick<McpRow, "storage" | "repository" | "cloud">): boolean {
  return row.storage === "cloud" && !row.repository && !!row.cloud?.canEdit && row.cloud.usedIn !== undefined;
}

// ── Used in for This computer servers (D45, D85) ─────────

/** Per repository folder, the This computer servers that are off there, by name without case. */
export type LocalUsedInOff = ReadonlyMap<string, ReadonlySet<string>>;

export function localUsedInOff(wire: McpUsedInWire): LocalUsedInOff {
  return new Map(wire.repositories.map((entry) => [entry.repoRoot, new Set(entry.off.map((name) => name.trim().toLowerCase()))]));
}

/** A This computer server for every repository, which can be turned off for single repositories. Repository-only
 * servers already belong to one repository. */
export function canSwitchLocalUsedIn(row: Pick<McpRow, "storage" | "canEdit">): boolean {
  return row.storage === "local" && row.canEdit;
}

/** Whether a This computer server is used in these folders (a view's checkouts): off in any reads as off. */
export function localUsedInRepositories(row: Pick<McpRow, "server">, repoRoots: readonly string[], off: LocalUsedInOff): boolean {
  const name = asString(row.server.name).trim().toLowerCase();
  return !repoRoots.some((root) => off.get(root)?.has(name));
}

/** This computer rows in a repository view: those off there are marked, like an organization server whose
 * Used in leaves the repository out. Rows that can't switch stay as they are. */
export function markLocalUsedHere(rows: readonly McpRow[], repoRoots: readonly string[], off: LocalUsedInOff | null): McpRow[] {
  if (!off || repoRoots.length === 0) return [...rows];
  return rows.map((row) => !canSwitchLocalUsedIn(row) || localUsedInRepositories(row, repoRoots, off)
    ? row : { ...row, notUsedHere: true, tone: "neutral" as const, needsAttention: false });
}

/** The folders a repository view's This computer switches change: the checkout the view is for, or every
 * checkout on this Mac whose origin is the GitHub repository the view is for. */
export function localViewRoots(view: { repoRoot?: string | null; githubRepository?: string | null }, projects: readonly { repoRoot: string; originUrl?: string | null }[]): string[] {
  if (view.repoRoot) return [view.repoRoot];
  const name = view.githubRepository?.toLowerCase();
  if (!name) return [];
  return projects.filter((project) => githubRepositoryOfRemote(project.originUrl) === name).map((project) => project.repoRoot);
}

export interface LocalUsedIn {
  off: LocalUsedInOff;
  /** Servers whose New repositories is off, by name without case; null from an engine before it. */
  newOff: ReadonlySet<string> | null;
  /** Turn a This computer server on or off in these folders, or in repositories added later (keeping it in the
   * folders given); resolves once the new choices are read back. */
  set: (input: { name: string; repoRoots: readonly string[]; used: boolean } | { name: string; repoRoots: readonly string[]; newRepositories: boolean }) => Promise<void>;
}

const localUsedInCache = new KeyedAsyncCache<McpUsedInWire>(4);

/** Used in for This computer servers, read from the Local engine for these folders. Null while unread, through a
 * cloud connection, or while This computer servers still come from settings files (no Used in there). */
export function useLocalUsedIn(input: { bridge: RuntimeClient | null; execution: string; repoRoots: readonly string[]; active: boolean }): LocalUsedIn | null {
  const { bridge, execution, repoRoots, active } = input;
  const roots = useMemo(() => [...new Set(repoRoots)].sort(), [repoRoots]);
  const local = !!bridge && bridge.executionIdentity.kind === "local";
  const key = bridge && local && roots.length ? JSON.stringify([nativeScanOwner(bridge, execution), roots]) : null;
  const fetcher = useMemo(() => async (requested: string) => {
    const matches = () => bridge && requested === JSON.stringify([nativeScanOwner(bridge, runtimeExecutionKey(bridge.executionIdentity)), roots]);
    if (!bridge || !matches()) throw new Error("MCP connection changed.");
    const wire = await bridgeMcpUsedIn(bridge, roots);
    if (!matches()) throw new Error("MCP connection changed.");
    return wire;
  }, [bridge, roots]);
  const read = useCachedRead(localUsedInCache, key, fetcher, { enabled: active, maxAgeMs: 60_000 });
  // Another window, Undo, or the engine moving a folder changes these too.
  const refresh = read.refresh;
  useSettingsChanged(useMemo(() => () => { if (active) refresh(); }, [active, refresh]));
  const data = key && read.data?.available ? read.data : null;
  const off = useMemo(() => data ? localUsedInOff(data) : null, [data]);
  const newOff = useMemo(() => data?.newRepositoriesOff ? new Set(data.newRepositoriesOff.map((name) => name.trim().toLowerCase())) : null, [data]);
  return useMemo(() => {
    if (!off || !bridge || !key) return null;
    return {
      off,
      newOff,
      set: async (input) => {
        if (runtimeExecutionKey(bridge.executionIdentity) !== execution) throw new Error("The connection changed. Reopen this server before changing it.");
        await bridgeMcpSetUsedIn(bridge, input);
        await localUsedInCache.load(key, () => fetcher(key), { force: true }).catch(() => undefined);
      },
    };
  }, [off, newOff, bridge, key, execution, fetcher]);
}

// ── This computer ────────────────────────────────────────

export interface LocalSource {
  bridge: RuntimeClient | null;
  execution: string;
  statusKey: string | null;
  servers: RawServer[];
  rows: McpRow[];
  loading: boolean;
  error: string | null;
  /** Its servers live in zeros.db, where a removal can be undone and a server can move to Zeros. */
  inLocalStore: boolean;
  /** The layer has been read, so `rows` is what it holds rather than nothing yet. */
  layerLoaded: boolean;
  gatewayUpdatedAt: number;
  /** The gateway status of this layer has been read at least once. */
  gatewayLoaded: boolean;
  /** The gateway status of this layer couldn't be read and none is known. */
  gatewayFailed: boolean;
  /** The gateway of this layer couldn't start: why, as it reported. */
  gatewayError: string | null;
  /** The loopback address this layer's servers sign in through (D33), once the engine says. */
  callbackUrl: string | null;
  refreshGateway: () => void;
  /** Reads the layer again, such as after a check the engine kept. */
  refreshLayer: () => void;
  /** Reads this Mac's start failures and logs again, such as after a Retry. */
  refreshLogs: () => void;
}

/** One local settings layer: the user layer, or a repository's personal
 * layer when `repoRoot` is set. Reads only while `active`. */
export function useLocalMcpSource(input: {
  view: CustomizeViewId;
  repoRoot?: string;
  repositoryName?: string;
  active: boolean;
  canEdit: boolean;
}): LocalSource {
  const { view, repoRoot, repositoryName, active, canEdit } = input;
  const { layer, loading, error, refresh: refreshLayer } = useSettingsLayer(repoRoot ? "repo-local" : "user", repoRoot, active);
  const servers = useMemo(() => readRawServers(layer?.doc), [layer?.doc]);
  const { bridge, execution, statusKey, gatewayRead } = useMcpGatewayStatusRead(repoRoot, active);
  // A changed configuration revalidates the same gateway key.
  const previous = useRef({ statusKey, servers });
  useEffect(() => {
    if (statusKey && previous.current.statusKey === statusKey && previous.current.servers !== servers) mcpGatewayStatusCache.invalidate(statusKey);
    previous.current = { statusKey, servers };
  }, [statusKey, servers]);
  const refreshGateway = gatewayRead.refresh;
  useEffect(() => {
    if (!active) return;
    const refresh = () => { if (document.visibilityState !== "hidden") refreshGateway(); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [active, refreshGateway]);
  // Start failures and logs come from this Mac's engine; another client is refused and shows none.
  const logsKey = bridge ? mcpServerLogsKey(bridge, execution) : null;
  const logsRead = useCachedRead(mcpServerLogsCache, logsKey, async (key) => {
    const matches = () => bridge && key === mcpServerLogsKey(bridge, runtimeExecutionKey(bridge.executionIdentity));
    if (!bridge || !matches()) throw new Error("MCP connection changed.");
    const entries = await bridgeMcpServerLogs(bridge);
    if (!matches()) throw new Error("MCP connection changed.");
    return entries;
  }, { enabled: active, maxAgeMs: 30_000 });
  const refreshLogs = logsRead.refresh;
  useEffect(() => {
    if (!active) return;
    const refresh = () => { if (document.visibilityState !== "hidden") refreshLogs(); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [active, refreshLogs]);
  const rows = useMemo(() => localRows({
    servers, gateway: gatewayRead.data, view, storage: repoRoot ? "repo-local" : "local", repoRoot, repositoryName, canEdit,
    ...(logsRead.data ? { logs: logsRead.data } : {}),
    ...(layer?.mcpServersAddedAt ? { addedAt: layer.mcpServersAddedAt } : {}),
    ...(layer?.mcpServersImportedFrom ? { importedFrom: layer.mcpServersImportedFrom } : {}),
    ...(layer?.mcpServersLastCheck ? { lastCheck: layer.mcpServersLastCheck } : {}),
    ...(layer?.mcpServersLogo ? { logos: layer.mcpServersLogo } : {}),
  }), [servers, gatewayRead.data, view, repoRoot, repositoryName, canEdit, logsRead.data, layer?.mcpServersAddedAt, layer?.mcpServersImportedFrom, layer?.mcpServersLastCheck, layer?.mcpServersLogo]);
  return {
    bridge, execution, statusKey, servers, rows,
    loading: loading && !layer, error: error ?? null, inLocalStore: layer?.mcpServersInLocalStore === true, layerLoaded: !!layer,
    gatewayUpdatedAt: gatewayRead.updatedAt, gatewayLoaded: gatewayRead.data !== undefined,
    gatewayFailed: gatewayRead.data === undefined && gatewayRead.error !== null,
    gatewayError: gatewayRead.data?.error ?? null, callbackUrl: gatewayRead.data?.callbackUrl ?? null, refreshGateway, refreshLayer, refreshLogs,
  };
}

/** Managed and other-tool servers for This computer, read-only. */
export function useLocalExtraRows(input: { bridge: RuntimeClient | null; execution: string; servers: readonly RawServer[]; active: boolean; repoRoots: readonly string[] }) {
  const { bridge, execution, servers, active, repoRoots } = input;
  const composedRead = useMcpComposedRead(bridge, execution, servers, active);
  const scanKey = bridge ? JSON.stringify([nativeScanOwner(bridge, execution), [...repoRoots].sort()]) : null;
  const scanRead = useCachedRead(nativeScanCache, scanKey, async (key) => {
    const matches = () => bridge && key === JSON.stringify([nativeScanOwner(bridge, runtimeExecutionKey(bridge.executionIdentity)), [...repoRoots].sort()]);
    if (!bridge || !matches()) throw new Error("MCP connection changed.");
    const sources = await bridgeMcpScanNative(bridge, [...repoRoots]);
    if (!matches()) throw new Error("MCP connection changed.");
    return sources;
  }, { enabled: active, maxAgeMs: 60_000 });
  const names = useMemo(() => new Set(servers.map((server) => asString(server.name))), [servers]);
  const inherited = useMemo(() => inheritedRows(composedRead.data, names), [composedRead.data, names]);
  const allNames = useMemo(() => new Set([...names, ...(composedRead.data ?? []).map((row) => row.name)]), [names, composedRead.data]);
  const found = useMemo(() => foundRows(scanRead.data, allNames), [scanRead.data, allNames]);
  return {
    inherited, found,
    inheritedError: composedRead.error && !composedRead.data ? composedRead.error : null,
    settled: !composedRead.loading,
  };
}

const nativeScanCache = new KeyedAsyncCache<DiscoveredMcpSourceWire[]>(4);
const nativeScanOwners = new WeakMap<object, number>();
let nativeScanSequence = 0;
function nativeScanOwner(bridge: object, execution: string): string {
  let id = nativeScanOwners.get(bridge);
  if (id === undefined) { id = ++nativeScanSequence; nativeScanOwners.set(bridge, id); }
  return `${id}:${execution}`;
}

/** The request a This computer write sends. It never names a workspace, so
 * the runtime client sends it to the Mac engine. */
export function localWriteParams(input: { repoRoot?: string; previous: RawServer | null; server: RawServer | null; secrets?: McpSecretChanges; toolPermissions?: McpToolRules | undefined;
  /** A new server imported from another tool, by its name (Metadata › Source). */
  importedFrom?: string }) {
  return {
    layer: input.repoRoot ? "repo-local" as const : "user" as const,
    ...(input.repoRoot ? { repoRoot: input.repoRoot } : {}),
    previous: input.previous,
    ...(input.server ? { server: input.server } : {}),
    ...(input.secrets ? { secrets: input.secrets } : {}),
    ...(input.server && input.toolPermissions ? { toolPermissions: input.toolPermissions } : {}),
    ...(input.server && !input.previous && input.importedFrom ? { importedFrom: input.importedFrom } : {}),
  };
}

export interface LocalWriteResult {
  servers: RawServer[];
  /** The id the saved entry reads back with (`mcp.saveServer`). */
  savedId?: string;
  /** Set only by the local MCP store, whose removals `mcp.restoreServer` can undo. */
  removedId?: string;
}

/** Writes one server in a local layer, compared against the entry it
 * replaces so hand-written fields round-trip. Throws when the engine
 * connection changed underneath. */
export async function writeLocalServer(bridge: RuntimeClient, execution: string, input: Parameters<typeof localWriteParams>[0]): Promise<LocalWriteResult> {
  if (runtimeExecutionKey(bridge.executionIdentity) !== execution) throw new Error("The connection changed. Reopen this server before saving.");
  const params = localWriteParams(input);
  const result = await workspaceOp(bridge, input.server ? "mcp.saveServer" : "mcp.deleteServer", params) as Pick<SettingsReadWire, "path" | "doc"> & { savedId?: unknown; removedId?: unknown };
  if (runtimeExecutionKey(bridge.executionIdentity) !== execution) throw new Error("The connection changed. Reopen this server before saving.");
  primeSettingsLayer(params.layer, input.repoRoot, result);
  return {
    servers: readRawServers(result.doc),
    ...(typeof result.savedId === "string" ? { savedId: result.savedId } : {}),
    ...(typeof result.removedId === "string" ? { removedId: result.removedId } : {}),
  };
}

/** The logo a This computer server shows (Cust-MCP-Add-flows #2), or null for
 * the one found for it again (Reset). The server is named as its layer lists
 * it; the engine answers with the layer, which primes its read. */
export async function setLocalServerLogo(bridge: RuntimeClient, execution: string, input: { repoRoot?: string; name: string; logo: string | null }): Promise<void> {
  if (runtimeExecutionKey(bridge.executionIdentity) !== execution) throw new Error("The connection changed. Reopen this server before saving.");
  const layer = input.repoRoot ? "repo-local" as const : "user" as const;
  const result = await workspaceOp(bridge, "mcp.setLogo", { layer, ...(input.repoRoot ? { repoRoot: input.repoRoot } : {}), name: input.name, logo: input.logo }) as SettingsReadWire;
  if (runtimeExecutionKey(bridge.executionIdentity) !== execution) throw new Error("The connection changed. Reopen this server before saving.");
  primeSettingsLayer(layer, input.repoRoot, result);
}

/** Undo for a removed This computer server. The layer is read again here, not
 * by the page, because the toast can outlive it. */
export async function restoreLocalServer(bridge: RuntimeClient, input: { id: string; repoRoot?: string }): Promise<void> {
  await workspaceOp(bridge, "mcp.restoreServer", { id: input.id });
  const layer = input.repoRoot ? "repo-local" as const : "user" as const;
  primeSettingsLayer(layer, input.repoRoot, await bridgeSettingsRead(bridge, layer, input.repoRoot));
}

/** This computer → Myself in one engine step (`mcp.moveToCloud`): the engine
 * uploads the server with its vault values over the private host pipe, so they
 * never reach the renderer, then soft-deletes it here. `name` uploads it under
 * a new name when Myself has one by its own (D29). Answers the Myself row's key. */
export async function moveLocalServerToCloud(bridge: RuntimeClient, execution: string, input: { previous: RawServer; organizationId: string; key: string; name?: string }): Promise<{ key: string }> {
  if (runtimeExecutionKey(bridge.executionIdentity) !== execution) throw new Error("The connection changed. Reopen this server before moving it.");
  const serverId = crypto.randomUUID();
  const result = await workspaceOp(bridge, "mcp.moveToCloud", {
    previous: input.previous, organizationId: input.organizationId, serverId, ...(input.name !== undefined ? { name: input.name } : {}),
  }, 60_000) as Pick<SettingsReadWire, "path" | "doc"> & { extension?: { id?: unknown } };
  primeSettingsLayer("user", undefined, result);
  cloudMcpCache.invalidate(input.key);
  return { key: `cloud:${typeof result.extension?.id === "string" ? result.extension.id : serverId}` };
}

/** The This computer entry for a Myself server, with the secret values the
 * person typed again (D76): Zeros never sends stored ones back. Tool choices
 * the settings entry can't hold refuse the move. */
export function localServerFromCloud(row: McpRow, typed: McpSecretChanges = {}): { server: RawServer; secrets?: McpSecretChanges } {
  const { tool_permissions: permissions, credential_id: _id, ...server } = row.server;
  if (permissions && typeof permissions === "object" && Object.values((permissions as { tools?: Record<string, unknown> }).tools ?? {}).includes("ask"))
    throw new Error("Its tool permissions can’t move yet.");
  const fields = cloudSecretFields(row);
  const secrets: McpSecretChanges = {};
  for (const field of fields) {
    const value = field.kind === "oauthClientSecret" ? typed.oauthClientSecret : typed[field.kind]?.[field.name];
    if (typeof value !== "string" || !value.trim()) throw new Error(`Enter a value for ${field.label} before moving this server.`);
    if (field.kind === "oauthClientSecret") secrets.oauthClientSecret = value;
    else {
      secrets[field.kind] = { ...secrets[field.kind], [field.name]: value };
      // The vault takes a value only for a name the entry marks as secret.
      const marked = server[field.kind];
      server[field.kind] = { ...(marked && typeof marked === "object" && !Array.isArray(marked) ? marked : {}), [field.name]: MCP_SECRET_SENTINEL };
    }
  }
  // Zeros' published identity names the control plane's client document; this Mac names its own.
  if (server.oauth_client_mode === "metadata") delete server.oauth_client_id;
  // Zeros seals every header, so a server without its own sign-in comes back with only sealed headers. Here the
  // registry drops those from a directly run server; it sends them through the gateway, as an import sets it up.
  const headers = secrets.headers ? Object.keys(secrets.headers) : [];
  if (transportOf(server) !== "stdio" && server.auth !== "oauth" && server.auth !== "header" && headers.length) {
    delete server.header_name;
    server.auth = "header";
    server.header_names = headers;
  }
  return { server: { ...server, credential_id: crypto.randomUUID() }, ...(fields.length ? { secrets } : {}) };
}

/** Myself → This computer: write the copy here first, with any secrets typed
 * again into this Mac's vault, under `name` when this computer has one by its
 * own (D29), then remove it from Zeros; if that fails, take the copy here back
 * out so one remains. Answers the This computer row's key. */
export async function moveCloudServerToLocal(bridge: RuntimeClient, execution: string, input: { key: string; row: McpRow; secrets?: McpSecretChanges; name?: string }): Promise<{ key: string }> {
  const local = localServerFromCloud(input.row, input.secrets);
  const server = input.name !== undefined ? { ...local.server, name: input.name } : local.server;
  const secrets = local.secrets;
  const saved = await writeLocalServer(bridge, execution, { previous: null, server, ...(secrets ? { secrets } : {}) });
  const id = saved.savedId ?? server.credential_id;
  const index = saved.servers.findIndex((candidate) => candidate.credential_id === id);
  try {
    await deleteCloudServer(input.key, input.row);
  } catch (error) {
    const entry = saved.servers[index];
    const rolledBack = entry ? await writeLocalServer(bridge, execution, { previous: entry, server: null }).then(() => true, () => false) : false;
    if (!rolledBack) throw new Error("This server is now on this computer and still in Zeros. Remove one of them.");
    throw error;
  }
  return { key: index >= 0 ? mcpRowIds(saved.servers, "local")[index]! : `local:${asString(server.name)}` };
}

/** A connection edit gets a credential id, as the full editor does, and an
 * older stdio entry's Keychain references move into the vault with it. */
export async function prepareLocalConnectionSave(input: { previous: RawServer | null; server: RawServer; secrets: McpSecretChanges; repoRoot?: string }): Promise<{ server: RawServer; secrets: McpSecretChanges }> {
  const id = typeof input.previous?.credential_id === "string" ? input.previous.credential_id : crypto.randomUUID();
  const secrets = { ...input.secrets };
  if (transportOf(input.server) === "stdio" && input.previous && !input.previous.credential_id) {
    for (const [name, value] of Object.entries((input.server.env ?? {}) as Record<string, string>)) {
      if (value !== MCP_SECRET_SENTINEL || secrets.env?.[name] !== undefined) continue;
      const stored = await getMcpSecret(name, input.repoRoot ? { kind: "repo", repoRoot: input.repoRoot } : { kind: "user" });
      if (stored === null) throw new Error(`Enter a value for ${name} before saving.`);
      secrets.env = { ...secrets.env, [name]: stored };
    }
  }
  return { server: { ...input.server, credential_id: id }, secrets };
}

/** "Add to mine" for a server found in another tool. */
export function foundServerEntry(row: McpRow): { server: RawServer; secrets: McpSecretChanges } {
  if (!row.found) throw new Error("This server can’t be added.");
  const { entry, secrets } = importToSettings(row.found);
  return { server: entry, secrets };
}

// ── Myself and the organization ──────────────────────────

/** The control-plane read for one organization. `null` organization (signed
 * out, or no cloud) reads nothing. `repositoryKey` carries the chosen GitHub
 * placement: the repository catalog and repository writes use it, so Cloud
 * uses the organization's Cloud GitHub and This Mac keeps the Mac path. */
/** How this organization's Myself and organization servers run on this Mac
 * (U1): only its organization-owned Local workspaces run them here. Another
 * client, or an engine without the op, reads none, and the rows read as before. */
function useThisComputerZerosStatus(organizationId: string | null, active: boolean): ReadonlyMap<string, McpOrganizationStatusWire> | undefined {
  const bridge = useBridge();
  const execution = useSyncExternalStore(
    useCallback((changed) => bridge?.onExecutionIdentityChange(changed) ?? (() => {}), [bridge]),
    useCallback(() => bridge ? runtimeExecutionKey(bridge.executionIdentity) : "", [bridge]),
  );
  const key = bridge && organizationId ? mcpOrganizationStatusKey(bridge, execution) : null;
  const read = useCachedRead(mcpOrganizationStatusCache, key, async (requested) => {
    const matches = () => bridge && requested === mcpOrganizationStatusKey(bridge, runtimeExecutionKey(bridge.executionIdentity));
    if (!bridge || !matches()) throw new Error("MCP connection changed.");
    const servers = await bridgeMcpOrganizationStatus(bridge);
    if (!matches()) throw new Error("MCP connection changed.");
    return servers;
  }, { enabled: active, maxAgeMs: 30_000 });
  const refresh = read.refresh;
  useEffect(() => {
    if (!active || !key) return;
    const onFocus = () => { if (document.visibilityState !== "hidden") refresh(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [active, key, refresh]);
  const data = key ? read.data : undefined;
  return useMemo(() => data && organizationId
    ? new Map(data.filter((entry) => entry.organizationId === organizationId).map((entry) => [entry.id, entry]))
    : undefined, [data, organizationId]);
}

export function useCloudMcpSource(input: { organizationId: string | null; githubPlacement?: GithubPlacement; active: boolean; editable: boolean }) {
  const { organizationId, githubPlacement = "local", active, editable } = input;
  const key = organizationId ? cloudMcpKey(organizationId, "local") : null;
  const repositoryKey = organizationId ? cloudMcpKey(organizationId, githubPlacement) : null;
  const read = useRecoveringRead(cloudMcpCache, key, readCloudMcp, { enabled: active, maxAgeMs: 30_000 });
  const refresh = read.refresh;
  useEffect(() => {
    if (!active || !key) return;
    const onFocus = () => { if (document.visibilityState !== "hidden") refresh(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [active, key, refresh]);
  const thisComputer = useThisComputerZerosStatus(organizationId, active);
  const rows = useMemo(() => cloudRows(read.data, { editable, ...(thisComputer ? { thisComputer } : {}) }), [read.data, editable, thisComputer]);
  return {
    key, repositoryKey, rows, data: read.data, loading: read.loading, refreshing: read.refreshing,
    error: read.error, readError: read.readError, refresh, updatedAt: read.updatedAt,
  };
}

export const cloudRepositoriesCache = new KeyedAsyncCache<CloudMcpRepositoryOption[]>(8);

/** The organization's repositories from its GitHub catalog, read on demand. */
export function useCloudRepositories(key: string | null, active: boolean) {
  return useRecoveringRead(cloudRepositoriesCache, key, readCloudMcpRepositories, { enabled: active && key !== null, maxAgeMs: 5 * 60_000 });
}

export async function writeCloudServer(key: string, input: { row: McpRow | null; id?: string; owner: "organization" | "user"; repository: string | null; config: RawServer; secrets?: McpSecretChanges }) {
  const existing = input.row?.cloud ?? null;
  return saveCloudMcp(key, {
    id: existing?.id ?? input.id ?? crypto.randomUUID(),
    owner: existing?.owner ?? input.owner,
    repository: existing ? existing.repository : input.repository,
    expectedRevision: existing?.revision ?? null,
    config: input.config,
    ...(input.secrets ? { secrets: input.secrets } : {}),
  });
}

/** Share's Used in for the create: each repository left out (lowercase
 * names, as the checklist keeps them) with the GitHub ID the repository list
 * shows for it, so the control plane leaves out that repository and refuses
 * one renamed or replaced since. */
export function createUsedIn(excluded: readonly string[], repositories: readonly CloudMcpRepositoryOption[] | undefined): CloudMcpCreateUsedIn {
  const ids = new Map((repositories ?? []).flatMap((row) => row.id ? [[row.value.toLowerCase(), row.id] as const] : []));
  return { excluded: [...new Set(excluded.map((name) => name.toLowerCase()))].map((repository) => {
    const repositoryId = ids.get(repository);
    return repositoryId ? { repository, repositoryId } : { repository };
  }) };
}
const controlPlaneCode = (error: unknown) => error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : null;
/** Share (D45): creates a server for every repository, already left out of
 * the repositories `usedIn` names, in one request. A control plane before
 * that refuses the key as an invalid configuration, having created nothing:
 * the same server is then created without it, and `excludeLater` says its
 * exclusions are still to save one by one, as before. A repository that
 * changed or is gone refuses the whole Share and reads the repositories again. */
export async function shareCloudServer(key: string, input: { owner: "organization" | "user"; config: RawServer; secrets?: McpSecretChanges; usedIn: CloudMcpCreateUsedIn }):
  Promise<{ extension: CloudMcpExtension; excludeLater: boolean }> {
  const { usedIn, ...rest } = input;
  const create = { ...rest, id: crypto.randomUUID(), repository: null, expectedRevision: null };
  if (!usedIn.excluded.length) return { extension: await saveCloudMcp(key, create), excludeLater: false };
  try {
    return { extension: await saveCloudMcp(key, { ...create, usedIn }), excludeLater: false };
  } catch (error) {
    const code = controlPlaneCode(error);
    if (code === "mcp_repository_changed" || code === "repository_not_found") cloudRepositoriesCache.invalidate(key);
    if (code !== "invalid_mcp_config") throw error;
  }
  return { extension: await saveCloudMcp(key, create), excludeLater: true };
}

/** `restorable`: Zeros keeps the server for Undo (`restoreCloudServer`). */
export async function deleteCloudServer(key: string, row: McpRow): Promise<{ restorable: boolean }> {
  if (!row.cloud) throw new Error("This server can’t be removed here.");
  return removeCloudMcp(key, row.cloud);
}

/** Undo for a removed Zeros server. */
export async function restoreCloudServer(key: string, id: string): Promise<void> {
  await restoreCloudMcp(key, id);
}

/** A member's Use switch on an organization server (D5): only their own chats change. */
export async function setMemberUse(key: string, row: McpRow, use: boolean): Promise<void> {
  if (!row.cloud || row.owner !== "organization") throw new Error("Only a shared server can be turned off for yourself.");
  await setCloudMcpUse(key, row.cloud.id, use);
}

/** U9: a member's own rules for an organization server, which only make its tools stricter for them. */
export async function setMemberToolRules(key: string, row: McpRow, rules: McpToolRules | null): Promise<void> {
  if (!row.cloud || row.owner !== "organization") throw new Error("Only a shared server takes your own tool rules.");
  await setCloudMcpMemberToolRules(key, row.cloud.id, rules);
}

/** Used in (D45): whoever can edit the server includes or excludes one repository. */
export async function setServerUsedIn(repositoryKey: string, row: McpRow, repository: string, used: boolean): Promise<void> {
  if (!row.cloud || row.repository) throw new Error("This server’s repositories can’t change here.");
  await setCloudMcpUsedIn(repositoryKey, row.cloud.id, repository, used);
}

/** Used in's New repositories: off keeps it in `repositories` (those shown as used) only. */
export async function setServerNewRepositories(repositoryKey: string, row: McpRow, used: boolean, repositories: readonly string[]): Promise<void> {
  if (!row.cloud || row.repository) throw new Error("This server’s repositories can’t change here.");
  await setCloudMcpNewRepositories(repositoryKey, row.cloud.id, used, repositories);
}

/** The caller's account for one repository (D21, D22); the Default clears the choice. */
export async function setRepositoryAccount(repositoryKey: string, row: McpRow, repository: string, accountId: string): Promise<void> {
  const account = row.cloud?.accounts?.find((candidate) => candidate.id === accountId);
  if (!row.cloud || !account) throw new Error("This account isn’t available.");
  await setCloudMcpAccountRepository(repositoryKey, row.cloud.id, repository, account.isDefault ? null : account.id);
}
