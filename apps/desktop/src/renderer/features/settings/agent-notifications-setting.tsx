import { useEffect, useId, useState } from "react";
import { nativeInvoke, useNativeRuntime } from "../../platform/runtime";
import { toast } from "../../shared/ui/primitives/elements";
import { Switch } from "../../shared/ui/primitives/switch";
import { SettingsRow } from "./settings-ui";

export function AgentNotificationsSetting() {
  const { ready } = useNativeRuntime();
  const id = useId();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!ready) return;
    let current = true;
    void nativeInvoke<boolean>("notify_user_enabled").then(value => {
      if (current) setEnabled(value);
    }, () => {
      if (current) toast.error("Couldn't load the agent notifications setting.");
    });
    return () => { current = false; };
  }, [ready]);

  if (!ready) return null;
  return (
    <SettingsRow
      label="Agent notifications"
      hint="Get a Mac notification when an agent finishes or needs your approval."
      htmlFor={id}
    >
      <Switch
        id={id}
        checked={enabled ?? true}
        disabled={enabled === null || saving}
        onCheckedChange={value => {
          setSaving(true);
          void nativeInvoke<boolean>("notify_user_enabled", { enabled: value })
            .then(setEnabled, () => toast.error("Couldn't update the agent notifications setting."))
            .finally(() => setSaving(false));
        }}
      />
    </SettingsRow>
  );
}
