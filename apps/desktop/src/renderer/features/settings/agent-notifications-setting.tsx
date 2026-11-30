import { useId } from "react";
import { useNativeRuntime } from "../../platform/runtime";
import { Button } from "../../shared/ui/primitives/button";
import { Switch } from "../../shared/ui/primitives/switch";
import { openMacNotificationSettings, setAgentNotifications, useAgentNotificationSettings } from "./agent-notifications-settings";
import { SettingsRow } from "./settings-ui";

export function AgentNotificationsSetting() {
  const { ready } = useNativeRuntime();
  const id = useId();
  const { enabled, permission, saving, error } = useAgentNotificationSettings(ready);
  if (!ready) return null;
  return (
    <SettingsRow
      label="Agent notifications"
      hint={error?.message ?? (permission === "denied"
        ? "Notifications are off for Zeros in macOS System Settings"
        : "Get a Mac notification when an agent finishes or needs your approval.")}
      htmlFor={id}
    >
      {error ? (
        <Button variant="ghost" size="compact" aria-label="Retry agent notifications setting"
          onClick={() => { void error.retry(); }}>Retry</Button>
      ) : permission === "denied" && (
        <Button variant="ghost" size="compact" onClick={() => { void openMacNotificationSettings(); }}>
          Open System Settings
        </Button>
      )}
      <Switch
        id={id}
        checked={enabled ?? true}
        disabled={enabled === null || saving}
        onCheckedChange={value => { void setAgentNotifications(value); }}
      />
    </SettingsRow>
  );
}
