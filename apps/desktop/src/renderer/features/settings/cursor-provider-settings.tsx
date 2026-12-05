import { useState } from "react";

import { useBridge, useBridgeStatus } from "../../platform/bridge/use-bridge";
import { cursorCommitCreditCache, PROVIDER_DIAGNOSTIC_MAX_AGE_MS } from "../../state/read-caches";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { Button } from "../../shared/ui/primitives/button";
import { toast } from "../../shared/ui/primitives/elements";
import { Switch } from "../../shared/ui/primitives/switch";
import { readCursorCommitCredit, writeCursorCommitCredit } from "./cursor-commit-credit";
import { CursorTeamSelect } from "./cursor-team-select";
import { SettingsRow } from "./settings-ui";

const KEY = "cursor";

/** The credit lives in Cursor's own CLI config on this Mac, so it also
 *  applies outside Zeros. A team admin's off still wins inside Cursor. */
export function CursorProviderSettings({ active, onChange }: { active: boolean; onChange: () => void }) {
  const bridge = useBridge();
  const status = useBridgeStatus();
  const local = !!bridge && bridge.executionIdentity.kind === "local";
  const connected = local && status === "connected";
  const read = useRecoveringRead(
    cursorCommitCreditCache,
    active && local ? KEY : null,
    () => readCursorCommitCredit(bridge!),
    { maxAgeMs: PROVIDER_DIAGNOSTIC_MAX_AGE_MS, connected },
  );
  const [busy, setBusy] = useState(false);
  const credit = read.data;

  const update = async (enabled: boolean) => {
    if (!bridge || !credit || busy) return;
    cursorCommitCreditCache.setData(KEY, { enabled });
    setBusy(true);
    try {
      cursorCommitCreditCache.setData(KEY, await writeCursorCommitCredit(bridge, enabled));
      onChange();
    } catch (cause) {
      cursorCommitCreditCache.setData(KEY, credit);
      toast.error(cause instanceof Error ? cause.message : "Couldn't update Cursor's config.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {read.error && (
        <SettingsRow label="Couldn't read Cursor's config">
          <Button variant="ghost" onClick={read.refresh}>Retry</Button>
        </SettingsRow>
      )}
      <SettingsRow label="Made with Cursor" hint="Commits and PRs, also outside Zeros" htmlFor="cursor-commit-credit">
        <Switch
          id="cursor-commit-credit"
          checked={credit?.enabled ?? false}
          disabled={!connected || !credit || busy}
          onCheckedChange={(enabled) => void update(enabled)}
          aria-label="Credit Cursor in commits and pull requests"
        />
      </SettingsRow>
      <CursorTeamSelect active={active} />
    </>
  );
}
