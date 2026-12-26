// Bots server state. Every read is keyed by the signed-in owner, the Cloud
// organization and (for one Bot) its ID, so an owner or organization change
// can never paint another account's Bots. Reads keep their last confirmed
// snapshot while revalidating; writes refresh the keys they affect.

import { useEffect, useMemo } from "react";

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
  type BotSummary,
} from "../../platform/cloud-bots";
import { getCloudProjects, type CloudProjects } from "../../platform/cloud-github-levels";
import { CHANNEL, isFeatureEnabled } from "../../config/release-channel";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { useInternalFeatureActive, useIsInternalUser } from "../settings/internal-features";
import { ControlPlaneError } from "../team/control-plane";
import { cloudOrganizationFor } from "../team/cloud-owner";
import { useActiveOrganizationContext, useTeams } from "../team/team-store";
import { botsOffered } from "./bots-model";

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

export const scopeKey = (scope: BotsScope) => JSON.stringify([scope.userId, scope.organizationId]);
export const botKey = (scope: BotsScope, botId: string) => JSON.stringify([scope.userId, scope.organizationId, botId]);
const parseKey = (key: string) => JSON.parse(key) as [string, string, string?];

/** Null: this control plane has no Bots (the routes answer 404). */
export const botsListCache = new KeyedAsyncCache<BotSummary[] | null>({ maxEntries: 8 });
export const botProfileCache = new KeyedAsyncCache<BotProfile>({ maxEntries: 32 });
export const botHistoryCache = new KeyedAsyncCache<BotHistory>({
  maxEntries: 16,
  weightOf: (history) => history.messages.reduce((sum, message) => sum + message.text.length, 0),
  maxWeight: 4_000_000,
});
const optionsCache = new KeyedAsyncCache<BotOptions>({ maxEntries: 16 });
const projectsCache = new KeyedAsyncCache<CloudProjects | null>({ maxEntries: 8 });

const absent = (error: unknown) => {
  if (error instanceof ControlPlaneError && error.status === 404) return null;
  throw error;
};

export function useBotsList(scope: BotsScope | null) {
  return useRecoveringRead(
    botsListCache,
    scope ? scopeKey(scope) : null,
    (key) => { const [, org] = parseKey(key); return listBots(org).catch(absent); },
    { maxAgeMs: 15_000 },
  );
}

export function useBotProfile(scope: BotsScope | null, botId: string | null) {
  return useRecoveringRead(
    botProfileCache,
    scope && botId ? botKey(scope, botId) : null,
    (key) => { const [, org, id] = parseKey(key); return getBot(org, id!); },
    { maxAgeMs: 15_000 },
  );
}

/** Every page of one Bot's history, oldest first. Passive: reading never wakes it. */
export async function readWholeHistory(org: string, id: string): Promise<BotHistory> {
  const messages: BotMessage[] = [];
  let after = 0, expired = false;
  for (let page = 0; page < 200; page++) {
    const result = await getBotMessages(org, id, after);
    // A renewal or expiry between pages changes which replies are readable.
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

export function useBotHistory(scope: BotsScope | null, botId: string | null) {
  return useRecoveringRead(
    botHistoryCache,
    scope && botId ? botKey(scope, botId) : null,
    (key) => { const [, org, id] = parseKey(key); return readWholeHistory(org, id!); },
    { maxAgeMs: 10_000 },
  );
}

export function useBotOptions(scope: BotsScope | null) {
  return useRecoveringRead(
    optionsCache,
    scope ? scopeKey(scope) : null,
    (key) => { const [, org] = parseKey(key); return getBotOptions(org); },
    { maxAgeMs: 30_000 },
  );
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

export function refreshBotsList(scope: BotsScope): void {
  botsListCache.invalidate(scopeKey(scope));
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
  botProfileCache.forget(botKey(scope, botId));
  botHistoryCache.forget(botKey(scope, botId));
  botsListCache.invalidate(key);
}

/** Access ended (owner change, revocation or removal): nothing may stay on screen. */
export function clearBotsScope(scope: BotsScope): void {
  const prefix = JSON.stringify([scope.userId, scope.organizationId]).slice(0, -1);
  for (const cache of [botsListCache, botProfileCache, botHistoryCache, optionsCache, projectsCache] as unknown as KeyedAsyncCache<unknown>[]) {
    for (const key of cache.keys()) if (key === scopeKey(scope) || key.startsWith(prefix + ",")) cache.forget(key);
  }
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
