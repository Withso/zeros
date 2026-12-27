// Bots server state. Every read is keyed by the signed-in owner, the Cloud
// organization and (for one Bot) its ID, so an owner or organization change
// can never paint another account's Bots. Reads keep their last confirmed
// snapshot while revalidating; writes refresh the keys they affect.

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import {
  getBot,
  getBotMessages,
  getBotOptions,
  listBots,
  watchBot,
  type BotHistory,
  type BotMessage,
  type BotOptions,
  type BotProfile,
  type BotQueueItem,
  type BotSummary,
} from "../../platform/cloud-bots";
import { getCloudProjects, type CloudProjects } from "../../platform/cloud-github-levels";
import { CHANNEL, isFeatureEnabled } from "../../config/release-channel";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { cloudOrganizationConnectionsCache, readCloudOrganizationConnections } from "../settings/cloud-provider-connection";
import { useInternalFeatureActive, useIsInternalUser } from "../settings/internal-features";
import { settingsOwnerKey } from "../settings/settings-scope";
import { ControlPlaneError } from "../team/control-plane";
import { cloudOrganizationFor } from "../team/cloud-owner";
import { useActiveOrganizationContext, useTeams } from "../team/team-store";
import { forgetBotEdits } from "./bot-edits";
import { forgetRefusedFiles } from "./bot-files";
import { discardPendingSend, forgetPendingSends } from "./bot-send";
import { forgetStops } from "./bot-stop";
import { botsOffered, fitChoice, isDisconnected, isRefused, missingBotAgent, modelsDiffer, type ModelChoice } from "./bots-model";
import { forgetBotsScope } from "./bots-nav";

export interface BotsScope {
  userId: string;
  organizationId: string;
}

export function useBotsOffered(): boolean {
  return botsOffered(CHANNEL, useIsInternalUser(), useInternalFeatureActive("bots"));
}

/** A Personal Cloud owner keeps their history when Pro ends. */
export function useBotsScope(): BotsScope | null {
  const { me } = useTeams();
  const { organization } = useActiveOrganizationContext();
  const offered = useBotsOffered();
  const userId = me?.user.id ?? null;
  const organizationId = offered && isFeatureEnabled("cloud-workspaces")
    ? cloudOrganizationFor(organization)?.id
    : null;
  return useMemo(
    () => (userId && organizationId ? { userId, organizationId } : null),
    [organizationId, userId],
  );
}

function subscribeOnline(listener: () => void): () => void {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => { window.removeEventListener("online", listener); window.removeEventListener("offline", listener); };
}
export const isOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;
export const useOnline = (): boolean => useSyncExternalStore(subscribeOnline, isOnline, isOnline);

export const scopeKey = (scope: BotsScope) => JSON.stringify([scope.userId, scope.organizationId]);
export const botKey = (scope: BotsScope, botId: string) => JSON.stringify([scope.userId, scope.organizationId, botId]);
const parseKey = (key: string) => JSON.parse(key) as [string, string, string?];

/** Null: this control plane has no Bots (the routes answer 404). */
export const botsListCache = new KeyedAsyncCache<BotSummary[] | null>({ maxEntries: 8 });
export const botProfileCache = new KeyedAsyncCache<BotProfile>({ maxEntries: 32 });
/** A refusal or failed repository check replaces even a previously readable conversation. */
export const unverifiedHistory = Symbol("unverifiedHistory");
type HistoryRead = BotHistory | null | typeof unverifiedHistory;
export const botHistoryCache = new KeyedAsyncCache<HistoryRead>({
  maxEntries: 16,
  weightOf: (history) => history === unverifiedHistory ? 0 : history?.messages.reduce((sum, message) => sum + message.text.length, 0) ?? 0,
  maxWeight: 4_000_000,
});
const optionsCache = new KeyedAsyncCache<BotOptions>({ maxEntries: 16 });
const projectsCache = new KeyedAsyncCache<CloudProjects | null>({ maxEntries: 8 });

const absent = (error: unknown) => {
  if (error instanceof ControlPlaneError && error.status === 404) return null;
  throw error;
};

export function useBotsList(scope: BotsScope | null) {
  const key = scope ? scopeKey(scope) : null;
  const list = useRecoveringRead(
    botsListCache,
    key,
    (key) => { const [, org] = parseKey(key); return listBots(org).catch(absent); },
    { maxAgeMs: 15_000 },
  );
  // Only a successful list for this owner can confirm deletion in another window.
  useEffect(() => {
    if (!key || !scope || !list.data || list.readError || botsListCache.owesRead(key)) return;
    const known = new Set(list.data.map(bot => botKey(scope, bot.id)));
    forgetPendingSends(key.slice(0, -1), known);
    forgetBotEdits(key.slice(0, -1), known);
    forgetStops(key.slice(0, -1), known);
    forgetRefusedFiles(key.slice(0, -1), known);
  }, [key, scope, list.data, list.readError]);
  return list;
}

export function useBotProfile(scope: BotsScope | null, botId: string | null) {
  return useRecoveringRead(
    botProfileCache,
    scope && botId ? botKey(scope, botId) : null,
    (key) => {
      const [, org, id] = parseKey(key);
      return getBot(org, id!).catch((error: unknown) => {
        // The service checks a project's repositories on every read: what was read of them leaves with the first refusal.
        if (isRefused(error)) botHistoryCache.setData(key, null);
        throw error;
      });
    },
    { maxAgeMs: 15_000 },
  );
}

/** Every page of one Bot's history, oldest first. Passive: reading never wakes it. */
export async function readWholeHistory(org: string, id: string): Promise<BotHistory> {
  const messages: BotMessage[] = [];
  let after = 0, expired = false;
  for (let page = 0; page < 200; page++) {
    const result = await getBotMessages(org, id, after);
    // Keep one Pro state across the page set, including responses from older servers.
    if (after && expired !== !!result.proRequired) {
      messages.length = 0;
      after = 0;
      continue;
    }
    expired = !!result.proRequired;
    messages.push(...result.messages);
    if (result.nextAfter === null || result.nextAfter <= after) return { ...result, messages };
    after = result.nextAfter;
  }
  throw new Error("Bot history is too long to read");
}

const readHistory = (org: string, id: string): Promise<HistoryRead> =>
  readWholeHistory(org, id).catch((error: unknown) => {
    if (isRefused(error)) return null;
    if (error instanceof ControlPlaneError && error.code === "bot_source_unverified") return unverifiedHistory;
    throw error;
  });

/** Null closes only this Bot while repository access is denied or unverified.
 * The owner's drafts and pending sends stay available after a successful check. */
export function useBotHistory(scope: BotsScope | null, botId: string | null) {
  const read = useRecoveringRead(
    botHistoryCache,
    scope && botId ? botKey(scope, botId) : null,
    (key) => { const [, org, id] = parseKey(key); return readHistory(org, id!); },
    { maxAgeMs: 10_000 },
  );
  return { ...read, data: read.data === unverifiedHistory ? null : read.data, unverified: read.data === unverifiedHistory };
}

export function useBotOptions(scope: BotsScope | null) {
  return useRecoveringRead(
    optionsCache,
    scope ? scopeKey(scope) : null,
    (key) => { const [, org] = parseKey(key); return getBotOptions(org); },
    { maxAgeMs: 30_000 },
  );
}

/** The models, and the owner's agent connections through Settings' own keyed read. A connection
 * made or removed there changes the models: they are read again, once per answer. */
function useConnectedModels(scope: BotsScope | null, agents?: readonly ModelChoice["agent"][]) {
  const options = useBotOptions(scope);
  const connections = useRecoveringRead(
    cloudOrganizationConnectionsCache,
    scope ? settingsOwnerKey(scope.userId, scope.organizationId) : null,
    (key) => { const [, org] = parseKey(key); return readCloudOrganizationConnections(org); },
    { maxAgeMs: 30_000 },
  );
  const connected = connections.readError ? undefined : connections.data?.connections;
  const outdated = !!options.data && !!connected && options.updatedAt < connections.updatedAt && modelsDiffer(options.data, connected, agents);
  const { refresh: readModels } = options;
  const { refresh: readConnections } = connections;
  useEffect(() => { if (outdated) readModels(); }, [connections.updatedAt, outdated, readModels]);
  const unknown = !connected;
  const refresh = useCallback(() => {
    readModels();
    if (unknown) readConnections();
  }, [readConnections, readModels, unknown]);
  return { options, connected, outdated, refresh };
}

/** What New Bot can run on, and why there is nothing. */
export function useNewBotModels(scope: BotsScope) {
  const { options, connected, outdated, refresh } = useConnectedModels(scope);
  const none = !!options.data && !fitChoice(options.data);
  const ready = none && outdated ? null : options.data ?? null;
  return {
    options: ready,
    error: ready ? null : options.readError,
    retry: refresh,
    /** Only for an empty list, once the connections are known. */
    missing: !!ready && none && !!connected && missingBotAgent(connected),
  };
}

/** What a Bot's messages can go out with, and why there is nothing. Only its own agent's connection counts. */
export function useBotModels(scope: BotsScope | null, agent: ModelChoice["agent"] | undefined) {
  const { options, connected, outdated, refresh } = useConnectedModels(scope, agent ? [agent] : []);
  return {
    options: options.data,
    readError: options.readError,
    busy: options.loading || options.refreshing,
    refresh,
    /** The agent was connected or disconnected since: its models are being read. */
    outdated: outdated && !options.readError,
    disconnected: !!agent && !!options.data && !!connected && isDisconnected(options.data, connected, agent),
  };
}

/** Read the organization's choices again: one of them was refused. The agent's connection may be why. */
export function refreshBotOptions(scope: BotsScope): void {
  optionsCache.invalidate(scopeKey(scope));
  cloudOrganizationConnectionsCache.invalidate(settingsOwnerKey(scope.userId, scope.organizationId));
}

/** The same, and what the choices are now. Null when they can't be read. */
export function rereadBotOptions(scope: BotsScope): Promise<BotOptions | null> {
  refreshBotOptions(scope);
  return optionsCache.load(scopeKey(scope), () => getBotOptions(scope.organizationId)).catch(() => null);
}

export function useBotProjects(scope: BotsScope | null, enabled = true) {
  return useRecoveringRead(
    projectsCache,
    scope ? scopeKey(scope) : null,
    (key) => { const [, org] = parseKey(key); return getCloudProjects(org).catch(absent); },
    { maxAgeMs: 30_000, enabled },
  );
}

/** Refetch what a change to one Bot can affect: its summary row, profile and history. */
export function refreshBot(scope: BotsScope, botId: string): void {
  botsListCache.invalidate(scopeKey(scope));
  botProfileCache.invalidate(botKey(scope, botId));
  botHistoryCache.invalidate(botKey(scope, botId));
}

/** Reads a Bot and its conversation now and shows both, after a write whose own
 * answer doesn't settle what happened. Null when the conversation can't be
 * read; of a refused one, only what the Bot itself says. */
export async function rereadBot(scope: BotsScope, botId: string): Promise<BotHistory | null> {
  const [history, profile] = await Promise.all([
    readHistory(scope.organizationId, botId).catch(() => undefined),
    getBot(scope.organizationId, botId).catch(() => null),
  ]);
  if (history !== undefined) botHistoryCache.setData(botKey(scope, botId), history);
  if (profile) publishProfile(scope, profile);
  if (history === unverifiedHistory) return null;
  if (history !== null) return history ?? null;
  return profile && { messages: [], nextAfter: null, queue: [], lifecycle: profile.lifecycle, activity: profile.activity, recovery: null, failureReason: profile.failureReason };
}

export function refreshBotsList(scope: BotsScope): void {
  botsListCache.invalidate(scopeKey(scope));
}

/** The service took a message. Its model, or its place among the waiting
 * ones, shows at once, while the Bot is read again. */
export function publishTaken(scope: BotsScope, botId: string, choice: ModelChoice | undefined, waiting?: BotQueueItem): void {
  const key = botKey(scope, botId);
  const history = waiting && botHistoryCache.peekSnapshot(key).data;
  if (history && history !== unverifiedHistory && !history.queue.some((item) => item.id === waiting.id)) botHistoryCache.patchData(key, { ...history, queue: [...history.queue, waiting] });
  const profile = !waiting && choice && botProfileCache.peekSnapshot(key).data;
  if (profile) botProfileCache.patchData(key, { ...profile, ...choice });
}

/** A saved profile shown at once, while its row is read again. */
export function publishProfile(scope: BotsScope, profile: BotProfile): void {
  botProfileCache.setData(botKey(scope, profile.id), profile);
  const key = scopeKey(scope);
  const list = botsListCache.peekSnapshot(key).data;
  if (list) {
    const summary: BotSummary = {
      id: profile.id, name: profile.name, avatar: profile.avatar, revision: profile.revision,
      updatedAt: profile.updatedAt, lifecycle: profile.lifecycle, activity: profile.activity,
      hasRun: profile.hasRun, failureReason: profile.failureReason,
    };
    const known = list.some((bot) => bot.id === profile.id);
    botsListCache.setData(key, known ? list.map((bot) => (bot.id === profile.id ? summary : bot)) : [summary, ...list]);
  }
  botsListCache.invalidate(key);
}

/** Drop a deleted Bot everywhere at once. */
export function forgetBot(scope: BotsScope, botId: string): void {
  const key = scopeKey(scope);
  const list = botsListCache.peekSnapshot(key).data;
  if (list) botsListCache.setData(key, list.filter((bot) => bot.id !== botId));
  discardPendingSend(botKey(scope, botId));
  forgetBotEdits(botKey(scope, botId));
  forgetStops(botKey(scope, botId));
  forgetRefusedFiles(botKey(scope, botId));
  botProfileCache.forget(botKey(scope, botId));
  botHistoryCache.forget(botKey(scope, botId));
  botsListCache.invalidate(key);
}

/** The owner is no longer in the organization: nothing of its Bots stays. */
export function leaveBotsScope(scope: BotsScope): void {
  clearBotsScope(scope);
  forgetBotsScope(scopeKey(scope));
  forgetPendingSends(scopeKey(scope).slice(0, -1));
}

export function clearBotsScope(scope: BotsScope): void {
  const prefix = JSON.stringify([scope.userId, scope.organizationId]).slice(0, -1);
  for (const cache of [botsListCache, botProfileCache, botHistoryCache, optionsCache, projectsCache] as unknown as KeyedAsyncCache<unknown>[]) {
    for (const key of cache.keys()) if (key === scopeKey(scope) || key.startsWith(prefix + ",")) cache.forget(key);
  }
  forgetBotEdits(prefix + ",");
  forgetStops(prefix + ",");
  forgetRefusedFiles(prefix + ",");
}

/** Follow the Bot on screen only; changes refetch its row, profile and history. */
export function useWatchBot(scope: BotsScope | null, botId: string | null, active: boolean): void {
  const org = scope?.organizationId ?? null;
  const userId = scope?.userId ?? null;
  useEffect(() => {
    if (!active || !org || !userId || !botId) return;
    const current: BotsScope = { userId, organizationId: org };
    return watchBot(org, botId, () => refreshBot(current, botId));
  }, [active, botId, org, userId]);
}
