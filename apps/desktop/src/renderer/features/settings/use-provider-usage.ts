import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type {
  BrowserSubscriptionProvider,
  ProviderSubscriptionStatus,
} from "@zeros/protocol/provider-auth";
import { useNativeRuntime } from "../../platform/runtime";
import {
  providerAuthRevision,
  subscribeProviderAuth,
} from "../../platform/provider-auth-state";
import { providerQuotaCache } from "../../state/read-caches";
import { useRecoveringRead } from "../../state/use-recovering-read";
import {
  documentIsVisible,
  useDocumentActive,
} from "../../state/use-document-active";
import {
  PROVIDER_USAGE_MAX_AGE_MS,
  applyCodexQuota,
  providerUsageCache,
  providerUsageKey,
  readProviderUsage,
} from "./provider-usage";

const noSubscription = () => () => {};
const subscribeCodexQuota = (listener: () => void) => providerQuotaCache.subscribe("codex", listener);
const getCodexQuota = () => providerQuotaCache.getSnapshot("codex").data;

/** One provider's plan usage for the signed-in connection: Settings → Agents
 *  and the chat's context popup read the same cache. It reads while
 *  `surfaceActive` (refreshing on reveal, on focus and every 30 minutes) and
 *  never while hidden. */
export function useProviderUsage({
  provider,
  connected,
  method,
  status,
  surfaceActive,
}: {
  provider: BrowserSubscriptionProvider;
  connected: boolean;
  method: "account" | "cli" | "apiKey";
  status: ProviderSubscriptionStatus | undefined;
  surfaceActive: boolean;
}) {
  const visible = useDocumentActive(surfaceActive);
  const native = useNativeRuntime().ready;
  const revision = useSyncExternalStore(
    visible ? subscribeProviderAuth : noSubscription,
    providerAuthRevision,
    providerAuthRevision,
  );
  const key =
    connected && method !== "apiKey" && (method === "account" || !!status?.email?.trim())
      ? providerUsageKey(
          provider,
          method,
          status?.activeAccountId,
          revision,
          JSON.stringify([status?.email, status?.organization]),
        )
      : null;
  const active = visible && native && key !== null;
  const read = useRecoveringRead(providerUsageCache, key, readProviderUsage, {
    enabled: active,
    connected: native,
    retryFetcher: key => readProviderUsage(key, true),
    maxAgeMs: PROVIDER_USAGE_MAX_AGE_MS,
  });
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active || !key) return;
    let retired = false;
    const revalidate = (force = false) => {
      if (retired || !documentIsVisible()) return;
      void providerUsageCache
        .load(key, () => readProviderUsage(key), {
          maxAgeMs: PROVIDER_USAGE_MAX_AGE_MS,
          force,
        })
        .catch(() => {});
    };
    // Refresh the retained snapshot on reveal; mounts share a request, and hidden surfaces ignore focus even before cleanup.
    revalidate(true);
    // Retained reset labels must account for hidden time before the next clock tick.
    setNow(Date.now());
    const clock = setInterval(() => setNow(Date.now()), 60_000);
    const timer = provider === "codex" ? undefined
      : setInterval(() => revalidate(true), PROVIDER_USAGE_MAX_AGE_MS);
    const onFocus = () => revalidate(provider === "codex");
    window.addEventListener("focus", onFocus);
    return () => {
      retired = true;
      clearInterval(timer);
      clearInterval(clock);
      window.removeEventListener("focus", onFocus);
    };
  }, [active, key, provider]);
  const codexQuota = useSyncExternalStore(
    active && provider === "codex" ? subscribeCodexQuota : noSubscription,
    getCodexQuota,
    getCodexQuota,
  );
  const data = useMemo(
    () => connected && read.data ? applyCodexQuota(read.data, codexQuota) : undefined,
    [connected, read.data, codexQuota],
  );
  const limits = data?.windows;
  useEffect(() => {
    if (!active || !key || provider !== "codex" || !limits) return;
    const observedAt = Date.now();
    const resetTimes = new Set(limits.map(limit => limit.resetsAt));
    const timers = [...resetTimes].flatMap(resetAt => {
      if (!resetAt || resetAt <= observedAt || resetAt - observedAt > 2_147_483_647) return [];
      return [setTimeout(() => {
        if (!documentIsVisible()) return;
        setNow(Date.now());
        void providerUsageCache
          .load(key, () => readProviderUsage(key, true), { force: true })
          .catch(() => {});
      }, resetAt - observedAt)];
    });
    return () => timers.forEach(clearTimeout);
  }, [active, key, limits, provider]);
  const coldLoading = active && !data && !read.error;
  const refreshing = active && read.refreshing;
  const refresh = () => {
    if (active && key)
      void providerUsageCache
        .load(key, () => readProviderUsage(key, true), { force: true })
        .catch(() => {});
  };
  return { data, read, active, key, now, coldLoading, refreshing, refresh };
}
