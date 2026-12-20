import { useEffect } from "react";
import { useNativeRuntime } from "../../platform/runtime";
import { Switch } from "../../shared/ui/primitives/switch";
import { toast } from "../../shared/ui/primitives/elements";
import { SettingsRow } from "./settings-ui";
import { setQuitConfirmEnabled, startQuitConfirmReporter, useQuitConfirmPreference } from "./quit-confirm";

/** App lifetime: keeps main's count of working Local agents current. */
export function QuitConfirmController() {
  const { ready } = useNativeRuntime();
  useEffect(() => (ready ? startQuitConfirmReporter() : undefined), [ready]);
  return null;
}

export function QuitConfirmSetting({ surfaceActive }: { surfaceActive: boolean }) {
  const { enabled, saving } = useQuitConfirmPreference(surfaceActive);
  return (
    <SettingsRow
      label="Ask before quitting"
      hint="While Local agents are working."
      htmlFor="ask-before-quitting"
    >
      <Switch
        id="ask-before-quitting"
        checked={enabled ?? true}
        disabled={enabled === null || saving}
        onCheckedChange={(next) => {
          void setQuitConfirmEnabled(next).catch(() => {
            toast.error("Couldn't update the quit setting.");
          });
        }}
      />
    </SettingsRow>
  );
}
