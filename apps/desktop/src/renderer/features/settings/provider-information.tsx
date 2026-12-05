import React, { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { RefreshCw } from "lucide-react";
import type {
  BrowserSubscriptionProvider,
  ProviderSubscriptionStatus,
} from "@zeros/protocol/provider-auth";
import { ZerosSpinner } from "../../shared/ui/loading/zeros-spinner";
import { ProgressBar } from "../../shared/ui/primitives/progress-bar";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { nativeInvoke, useNativeRuntime } from "../../platform/runtime";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../shared/ui/primitives/select";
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
  usageResetLabel,
} from "./provider-usage";
import { SUBSCRIPTION_NAMES } from "./subscription-connection-panel";
import { RunStream } from "@/renderer/shared/ui/loading/run-stream";

const vendors = { claude: "Anthropic", codex: "OpenAI", cursor: "Cursor" };
const noSubscription = () => () => {};
const subscribeCodexQuota = (listener: () => void) => providerQuotaCache.subscribe("codex", listener);
const getCodexQuota = () => providerQuotaCache.getSnapshot("codex").data;
const labels = {
  "five-hour": "5-hour limit",
  weekly: "Weekly limit",
  cursor: "Cursor models · Monthly",
  "third-party": "Third-party models · Monthly",
};

export function ProviderInformation({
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
  const subscription = connected && method !== "apiKey" ? status : undefined;
  const organization = data?.organization ?? subscription?.organization;
  // Shown only on a Cursor Team plan: the login's teams, from its usage read.
  const teams = provider === "cursor" && method === "account" && data?.teams?.length ? data.teams : undefined;
  const [teamBusy, setTeamBusy] = useState(false);
  const chooseTeam = async (teamId: number) => {
    const accountId = status?.activeAccountId;
    if (!accountId || !key || teamBusy || teamId === data?.teamId) return;
    setTeamBusy(true);
    try {
      await nativeInvoke("provider_subscription", { provider: "cursor", action: "select-team", accountId, teamId });
      await providerUsageCache.load(key, () => readProviderUsage(key, true), { force: true });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Couldn't change the Cursor team.");
    } finally {
      setTeamBusy(false);
    }
  };
  const fields = [
    ["Provider", vendors[provider]],
    [
      "Plan",
      connected && method === "apiKey"
        ? "API"
        : (data?.plan ?? subscription?.plan ?? "—"),
    ],
    ["Account", subscription?.email ?? "—"],
    ...(provider === "claude" || (organization && !teams)
      ? [["Org", organization ?? "—"]]
      : []),
  ];
  const windows =
    provider === "cursor"
      ? (["cursor", "third-party"] as const)
      : (["five-hour", "weekly"] as const);
  return (
    <section
      className="border-border1 mt-2 min-w-0 rounded-lg border"
      aria-label={`${SUBSCRIPTION_NAMES[provider]} account information`}
    >
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-3 p-4 text-sm">
        {fields.map(([label, value]) => (
          <React.Fragment key={label}>
            <dt className="text-fg2">{label}</dt>
            <dd className="text-fg1 min-w-0 break-words">{value}</dd>
          </React.Fragment>
        ))}
        {teams && (
          <>
            <dt className="text-fg2 self-center">Team</dt>
            <dd className="min-w-0">
              <Select
                value={data?.teamId ? String(data.teamId) : undefined}
                disabled={!active || teamBusy}
                onValueChange={(value) => void chooseTeam(Number(value))}
              >
                <SelectTrigger width="fixed" aria-label="Cursor team"><SelectValue placeholder="Choose a team" /></SelectTrigger>
                <SelectContent>
                  {teams.map((team) => (
                    <SelectItem key={team.id} value={String(team.id)}>{team.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </dd>
          </>
        )}
      </dl>
      <div className="border-border1 flex flex-col gap-4 border-t p-4">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-fg1 text-xs leading-4.5 font-medium">Usage limits</h3>
          <Tooltip label="Refresh usage">
            <IconButton
              size="standard"
              label={`Refresh ${SUBSCRIPTION_NAMES[provider]} usage`}
              aria-busy={refreshing}
              disabled={!active || read.loading || read.refreshing}
              onClick={() => {
                if (active && key)
                  void providerUsageCache
                    .load(key, () => readProviderUsage(key, true), {
                      force: true,
                    })
                    .catch(() => {});
              }}
            >
              {refreshing ? <RunStream size={16} /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
            </IconButton>
          </Tooltip>
        </div>
        {coldLoading ? (
          <div
            className="text-fg2 flex items-center gap-2 text-sm"
            role="status"
          >
            <ZerosSpinner size={20} />
            <span>Loading usage limits</span>
          </div>
        ) : (
          data &&
          windows.map((id) => {
            const usage = data?.windows.find((entry) => entry.id === id);
            return (
              <div key={id} className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-3 text-xs">
                  <span className="text-fg1">{labels[id]}</span>
                  <span className="text-fg2 tabular-nums">
                    {usage
                      ? `${Math.round(usage.usedPercent)}% used`
                      : "Not available"}
                  </span>
                </div>
                <ProgressBar
                  value={usage?.usedPercent}
                  // Yellow from 80% of a limit, red once it is reached.
                  tone={
                    (usage?.usedPercent ?? 0) >= 100
                      ? "over"
                      : (usage?.usedPercent ?? 0) >= 80
                        ? "warning"
                        : "default"
                  }
                  aria-label={labels[id]}
                />
                {usage && (
                  <span
                    className="text-fg2 text-xs"
                    title={
                      usage.resetsAt
                        ? new Date(usage.resetsAt).toLocaleString()
                        : undefined
                    }
                  >
                    {usageResetLabel(
                      usage.resetsAt,
                      Math.max(now, data?.fetchedAt ?? 0),
                    )}
                  </span>
                )}
              </div>
            );
          })
        )}
        {read.error && (
          <p className="text-fg2 text-xs" role="status">
            {data
              ? "Could not refresh usage. Showing the last update."
              : "Usage is unavailable right now. Try refreshing."}
          </p>
        )}
        {!connected ? (
          <p className="text-fg2 text-xs">
            Connect to view your plan and usage.
          </p>
        ) : method === "apiKey" ? (
          <p className="text-fg2 text-xs">
            Subscription limits are not available with an API connection.
          </p>
        ) : method === "cli" && !status?.email?.trim() ? (
          <p className="text-fg2 text-xs">Usage is unavailable for this connection.</p>
        ) : null}
      </div>
    </section>
  );
}
