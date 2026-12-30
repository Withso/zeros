import { useCallback, useEffect, useRef, useState } from "react";

import {
  isDownloadPermission,
  parseBrowserDownloadSettings,
  type BrowserDownloadSettings,
  type DownloadPermission,
} from "../../../../shared/browser-downloads";
import { isNativeRuntime, nativeInvoke } from "../../platform/runtime";
import { Button } from "../../shared/ui/primitives/button";
import { toast } from "../../shared/ui/primitives/elements";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/ui/primitives/select";
import { SettingsGroup, SettingsRow } from "./settings-ui";

const CHOICES: readonly { value: DownloadPermission; label: string }[] = [
  { value: "always", label: "Always allow" },
  { value: "ask", label: "Ask every time" },
  { value: "never", label: "Never allow" },
];

const read = async (answer: Promise<unknown>): Promise<BrowserDownloadSettings> => {
  const settings = parseBrowserDownloadSettings(await answer);
  if (!settings) throw new Error("No setting for downloads.");
  return settings;
};

/** Where files from the built-in browser go, and whether they may. It is this
 * Mac's own setting, so it shows under every owner and only in the Mac app. */
export function BrowserDownloadsSetting() {
  return isNativeRuntime() ? <MacDownloadsSetting /> : null;
}

function MacDownloadsSetting() {
  const [settings, setSettings] = useState<BrowserDownloadSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const mounted = useRef(true);

  const change = useCallback(async (next: Promise<BrowserDownloadSettings>, before: BrowserDownloadSettings | null) => {
    setSaving(true);
    try {
      const saved = await next;
      if (mounted.current) setSettings(saved);
    } catch {
      if (mounted.current) setSettings(before);
      toast.error("Browser setting could not be saved.", { description: "Try again in a moment." });
    } finally {
      if (mounted.current) setSaving(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void read(nativeInvoke("browser:download-settings", {})).then(
      (loaded) => { if (mounted.current) setSettings((current) => current ?? loaded); },
      () => undefined,
    );
    return () => { mounted.current = false; };
  }, []);

  const choose = (value: string) => {
    if (!settings || !isDownloadPermission(value) || value === settings.permission) return;
    setSettings({ ...settings, permission: value });
    void change(read(nativeInvoke("browser:download-permission", { permission: value })), settings);
  };

  return (
    <SettingsGroup title="Downloads">
      <SettingsRow label="Download location" hint={<span className="block truncate" title={settings?.folder}>{settings?.folder ?? "\u00a0"}</span>}>
        <Button
          variant="secondary"
          aria-label="Change download location"
          disabled={!settings || saving}
          onClick={() => void change(read(nativeInvoke("browser:download-folder", {})), settings)}
        >
          Change
        </Button>
      </SettingsRow>
      <SettingsRow label="Allow downloads">
        <Select value={settings?.permission ?? ""} disabled={!settings || saving} onValueChange={choose}>
          <SelectTrigger width="fixed" aria-label="Allow downloads">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CHOICES.map(({ value, label }) => (
              <SelectItem key={value} value={value}>{label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
    </SettingsGroup>
  );
}
