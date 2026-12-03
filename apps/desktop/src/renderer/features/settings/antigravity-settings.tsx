import { useState, useSyncExternalStore } from "react";
import { antigravityMethodSchema, type AntigravitySettingsSnapshot } from "@zeros/protocol/provider-auth";
import { flushAgentPreferences } from "../../platform/agent-preferences";
import { providerAuthChanged, providerAuthRevision, subscribeProviderAuth } from "../../platform/provider-auth-state";
import { nativeInvoke } from "../../platform/runtime";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { Button } from "../../shared/ui/primitives/button";
import { Input } from "../../shared/ui/primitives/input";
import { useCachedRead } from "../../state/use-cached-read";
import { useDocumentActive } from "../../state/use-document-active";
import { ProviderAdvanced, ProviderAuthentication } from "./acp-provider-settings";
import { getProviderPrefs, setProviderPrefs } from "./provider-prefs";
import { SettingsField } from "./settings-ui";

const methods = [
  { id: "google", label: "Sign in with Google", description: "Connect a Google account in your browser." },
  { id: "cli", label: "CLI", description: "Use the account signed in to Antigravity CLI on this Mac." },
  { id: "apiKey", label: "API key", description: "Use a Gemini API key saved on this Mac." },
] as const;

const cache = new KeyedAsyncCache<AntigravitySettingsSnapshot>(4);
const read = () => nativeInvoke<AntigravitySettingsSnapshot>("antigravity_settings", { action: "status", includeAccountQuota: true });
const action = (name: string, args: Record<string, unknown> = {}) => nativeInvoke<void>("antigravity_settings", { action: name, ...args });

export function AntigravitySettings({ surfaceActive }: { surfaceActive: boolean }) {
  const active = useDocumentActive(surfaceActive);
  const revision = useSyncExternalStore(subscribeProviderAuth, providerAuthRevision);
  const key = String(revision);
  const state = useCachedRead(cache, key, read, { maxAgeMs: 60_000, enabled: active });
  const data = state.data;
  const [draftKey, setDraftKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [keyError, setKeyError] = useState("");
  const refresh = async () => { await cache.load(key, read, { force: true }); };
  const saveKey = async (value: string | null) => {
    setSaving(true);
    setKeyError("");
    try {
      await action("saveKey", { key: value });
      setDraftKey("");
      providerAuthChanged();
    } catch {
      setKeyError("Couldn’t save the API key. Try again.");
    } finally {
      setSaving(false);
    }
  };
  const select = async (value: string) => {
    await action("select", { method: antigravityMethodSchema.parse(value) });
    setDraftKey("");
    setKeyError("");
    providerAuthChanged();
  };
  const savePath = async (path: string) => {
    setProviderPrefs("antigravity", { ...getProviderPrefs("antigravity"), binaryPath: path.trim() });
    await flushAgentPreferences();
    providerAuthChanged();
  };
  const connected = data?.status === "connected";
  const accountActions = [];
  if (data && data.method !== "apiKey") {
    accountActions.push({ label: connected ? "Switch account" : "Sign in with Google", onClick: () => action("login") });
  }
  if (data?.upgrade) accountActions.push({ label: "Upgrade", onClick: () => action("upgrade") });
  const rows = [];
  if (connected) {
    rows.push({ label: "Auth", value: data.method === "apiKey" ? "Gemini API key" : "Google account" });
    if (data.plan) rows.push({ label: "Plan", value: data.plan });
    for (const limit of data.limits) rows.push({ label: limit.label, value: (100 - limit.usedPercent) + "% remaining" });
  }
  return (
    <div className="flex flex-col gap-6">
      <ProviderAuthentication methods={methods} selected={data?.method ?? null} onSelect={select}
        status={connected ? "Connected" : !data ? (state.error ? "Account unavailable" : "Checking account…") :
          data.status === "unavailable" ? "Account unavailable" : "Not signed in"}
        onRefresh={refresh} actions={accountActions} rows={rows}
        error={data?.accountError ?? (state.error ? "Couldn’t check the account. Try Refresh." : undefined)} />
      {data?.method === "apiKey" && (
        <SettingsField label="Gemini API key" htmlFor="antigravity-api-key">
          <form className="flex flex-wrap items-center gap-2" onSubmit={event => { event.preventDefault(); void saveKey(draftKey.trim()); }}>
            <Input id="antigravity-api-key" type="password" autoComplete="off" spellCheck={false}
              placeholder={data.keyConfigured ? "Replace saved key" : "Enter API key"}
              disabled={saving} value={draftKey} onChange={event => setDraftKey(event.target.value)} />
            <Button type="submit" variant="secondary" disabled={saving || !draftKey.trim()}>Save key</Button>
            {data.keyConfigured && <Button type="button" variant="ghost" disabled={saving} onClick={() => void saveKey(null)}>Remove</Button>}
          </form>
          {keyError && <p role="alert" className="text-danger text-xs">{keyError}</p>}
        </SettingsField>
      )}
      <ProviderAdvanced title="Antigravity" version={data?.version ?? null} onRefresh={async () => { await action("install"); await refresh(); }}
        onReveal={() => action("reveal")} onDocs={() => action("docs")} executablePath={data?.executablePath ?? ""}
        onSavePath={savePath} settingsPath="~/.gemini/antigravity-cli/settings.json"
        onOpenSettings={() => action("settings")} error={data?.runtimeError} />
    </div>
  );
}
