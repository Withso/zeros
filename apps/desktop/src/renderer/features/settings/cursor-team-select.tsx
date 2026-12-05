import { useState, useSyncExternalStore } from "react";

import { providerAuthRevision, subscribeProviderAuth } from "../../platform/provider-auth-state";
import { nativeInvoke, useNativeRuntime } from "../../platform/runtime";
import { toast } from "../../shared/ui/primitives/elements";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/ui/primitives/select";
import { useDocumentActive } from "../../state/use-document-active";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { PROVIDER_USAGE_MAX_AGE_MS, providerUsageCache, providerUsageKey, readProviderUsage } from "./provider-usage";
import { SettingsRow } from "./settings-ui";
import { useSubscriptionStatus } from "./use-subscription-status";

const noSubscription = () => () => {};

/** Shown only on a Cursor Team plan: the signed-in login's teams, from the
 *  same usage read as its provider card. The choice reaches Local runs with
 *  that login's credential. */
export function CursorTeamSelect({ active }: { active: boolean }) {
  const visible = useDocumentActive(active);
  const native = useNativeRuntime().ready;
  const status = useSubscriptionStatus("cursor", active).data;
  const revision = useSyncExternalStore(visible ? subscribeProviderAuth : noSubscription, providerAuthRevision, providerAuthRevision);
  const accountId = status?.state === "connected" && status.method === "account" ? status.activeAccountId : undefined;
  const key = accountId
    ? providerUsageKey("cursor", "account", accountId, revision, JSON.stringify([status?.email, status?.organization]))
    : null;
  const usage = useRecoveringRead(providerUsageCache, key, readProviderUsage, {
    enabled: visible && native,
    connected: native,
    maxAgeMs: PROVIDER_USAGE_MAX_AGE_MS,
  }).data;
  const [busy, setBusy] = useState(false);
  const teams = usage?.teams;
  if (!key || !accountId || !teams?.length) return null;

  const choose = async (teamId: number) => {
    if (busy || teamId === usage?.teamId) return;
    setBusy(true);
    try {
      await nativeInvoke("provider_subscription", { provider: "cursor", action: "select-team", accountId, teamId });
      await providerUsageCache.load(key, () => readProviderUsage(key, true), { force: true });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Couldn't change the Cursor team.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsRow label="Team" hint="Runs and usage on this Mac">
      <Select
        value={usage?.teamId ? String(usage.teamId) : undefined}
        disabled={!native || busy}
        onValueChange={(value) => void choose(Number(value))}
      >
        <SelectTrigger width="fixed" aria-label="Cursor team"><SelectValue placeholder="Choose a team" /></SelectTrigger>
        <SelectContent>
          {teams.map((team) => (
            <SelectItem key={team.id} value={String(team.id)}>{team.name}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingsRow>
  );
}
