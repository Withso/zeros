import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  ANTIGRAVITY_SETTINGS_RELATIVE_PATH,
  antigravityMethodSchema,
  antigravitySettingsRequest,
  type AntigravityLoginAttempt,
  type AntigravitySettingsRequest,
  type AntigravitySettingsSnapshot,
} from "../../../../shared/antigravity-settings";
import { flushAgentPreferences, queueAgentPreferenceChanges } from "../../platform/agent-preferences";
import { providerAuthChanged, providerAuthRevision, subscribeProviderAuth } from "../../platform/provider-auth-state";
import type { AgentInstallProgress } from "@zeros/protocol/messages";
import { setInstallProgress, useInstallLabel } from "../agent/agent-install-progress";
import { nativeInvoke, nativeListen } from "../../platform/runtime";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { Button } from "../../shared/ui/primitives/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { Input } from "../../shared/ui/primitives/input";
import { useCachedRead } from "../../state/use-cached-read";
import { useDocumentActive } from "../../state/use-document-active";
import { ProviderAdvanced, ProviderAuthentication, type ProviderAuthenticationProps } from "./acp-provider-settings";
import { ProviderSettingsError } from "./acp-provider-settings-action";
import { SettingsField } from "./settings-ui";

const methods = [
  { id: "google", label: "Sign in with Google", description: "Connect in your browser." },
  { id: "cli", label: "CLI", description: "Use your Antigravity CLI account." },
  { id: "apiKey", label: "API key", description: "Use a saved Gemini API key." },
] as const;
const cache = new KeyedAsyncCache<AntigravitySettingsSnapshot>(4);

function invoke<T = void>(request: AntigravitySettingsRequest) {
  return nativeInvoke<T>("antigravity_settings", request);
}

async function invokeWithInstallProgress<T = void>(action: "install" | "login") {
  const off = await nativeListen<AgentInstallProgress>("antigravity-install-progress", progress => setInstallProgress("native", progress));
  try {
    return await invoke<T>({ action });
  } finally {
    off();
    setInstallProgress("native", null);
  }
}

const readStatus = () => invoke<AntigravitySettingsSnapshot>({ action: "status", includeAccountQuota: true });

function accountStatusText(data: AntigravitySettingsSnapshot | undefined, error: Error | null) {
  if (!data) return error ? "Account unavailable" : "Checking account…";
  if (data.installAvailable) return "Install to connect";
  if (data.runtimeError) return "Executable unavailable";
  if (data.method === "apiKey") return data.keyConfigured ? "API key configured" : "API key required";
  if (data.status === "connected") return "Connected";
  return data.status === "unavailable" ? "Account unavailable" : "Not signed in";
}

export function AntigravitySettings({ surfaceActive }: { surfaceActive: boolean }) {
  return surfaceActive ? <AntigravityDeviceSettings /> : null;
}

function AntigravityDeviceSettings() {
  const active = useDocumentActive(true);
  const revision = useSyncExternalStore(subscribeProviderAuth, providerAuthRevision);
  const key = String(revision);
  const installLabel = useInstallLabel("antigravity");
  const installing = !!installLabel;
  useEffect(() => {
    if (installing) return () => cache.invalidate(key);
  }, [installing, key]);
  const { data, error, loading } = useCachedRead(cache, key, readStatus, { maxAgeMs: 60_000, enabled: active });
  const keyId = useId();
  const codeId = useId();
  const [draftKey, setDraftKey] = useState("");
  const [keyError, setKeyError] = useState("");
  const [loginError, setLoginError] = useState("");
  const [installError, setInstallError] = useState("");
  const [activeAttempt, setActiveAttempt] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [pending, setPending] = useState<"saveKey" | "submitCode" | "install" | "resetConnection" | null>(null);
  const [recoveryRevision, setRecoveryRevision] = useState<string | null>(null);
  const [recoveryError, setRecoveryError] = useState("");
  const mutation = useRef(false);
  const surface = useRef<object | null>(null);
  const attempt = useRef<string | null>(null);
  const canRecover = active && data?.credentialRecovery === true;
  const recoveryOpen = canRecover && recoveryRevision === key;
  const resetting = pending === "resetConnection";

  useLayoutEffect(() => {
    surface.current = {};
    return () => {
      const id = attempt.current;
      surface.current = null;
      attempt.current = null;
      if (id) void invoke({ action: "cancelLogin", attemptId: id }).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    function refreshOnFocus() {
      if (!attempt.current && !mutation.current)
        void cache.load(key, readStatus, { force: true }).catch(() => {});
    }
    window.addEventListener("focus", refreshOnFocus);
    return () => window.removeEventListener("focus", refreshOnFocus);
  }, [active, key]);

  async function mutate<T>(action: () => Promise<T>) {
    if (mutation.current) throw new Error("Antigravity settings are busy.");
    mutation.current = true;
    try {
      return await action();
    } finally {
      mutation.current = false;
    }
  }

  const refresh = async () => {
    await cache.load(key, readStatus, { force: true });
  };

  async function changeAuthentication(request: AntigravitySettingsRequest) {
    try {
      await invoke(request);
    } finally {
      providerAuthChanged();
    }
  }

  function clearAttempt() {
    attempt.current = null;
    setActiveAttempt(null);
    setCode("");
  }

  async function select(value: string) {
    if (data?.method === null) return;
    await mutate(async () => {
      const method = antigravityMethodSchema.parse(value);
      clearAttempt();
      setDraftKey("");
      setKeyError("");
      setLoginError("");
      await changeAuthentication({ action: "select", method });
    });
  }

  async function resetConnection() {
    if (!recoveryOpen || mutation.current) return;
    setPending("resetConnection");
    setRecoveryError("");
    try {
      await mutate(() => invoke({ action: "resetConnection" }));
      setRecoveryRevision(null);
      providerAuthChanged();
    } catch {
      setRecoveryError("Couldn’t reset the saved connection. Try again.");
    } finally {
      setPending(null);
    }
  }

  async function saveKey(value: string | null) {
    if (mutation.current) return;
    setPending("saveKey");
    setKeyError("");
    try {
      await mutate(() => changeAuthentication({ action: "saveKey", key: value }));
      setDraftKey("");
    } catch {
      setKeyError("Couldn’t save the API key. Try again.");
    } finally {
      setPending(null);
    }
  }

  async function startLogin() {
    const origin = surface.current;
    await mutate(async () => {
      setLoginError("");
      const { attemptId } = await invokeWithInstallProgress<AntigravityLoginAttempt>("login");
      if (surface.current !== origin) {
        await invoke({ action: "cancelLogin", attemptId });
        return;
      }
      attempt.current = attemptId;
      setActiveAttempt(attemptId);
    });
  }

  async function cancelLogin() {
    const id = attempt.current;
    if (!id) return;
    clearAttempt();
    try {
      await invoke({ action: "cancelLogin", attemptId: id });
    } catch {
      setLoginError("Couldn’t cancel Google sign-in. Try again.");
    }
  }

  async function verifyCode() {
    const id = attempt.current;
    const submittedCode = code.trim();
    if (!id || !submittedCode || mutation.current) return;
    const request = { action: "submitCode", attemptId: id, code: submittedCode } as const;
    if (!antigravitySettingsRequest.safeParse(request).success) {
      setLoginError("Paste the verification code from Google.");
      return;
    }
    setPending("submitCode");
    setCode("");
    setLoginError("");
    try {
      await mutate(() => changeAuthentication(request));
    } catch {
      if (id === attempt.current) {
        await cancelLogin();
        setLoginError("Couldn’t complete Google sign-in. Try again.");
      }
    } finally {
      if (id === attempt.current) clearAttempt();
      setPending(null);
    }
  }

  async function install() {
    if (mutation.current) return;
    setPending("install");
    setInstallError("");
    try {
      await mutate(() => invokeWithInstallProgress("install"));
    } catch {
      setInstallError("Couldn’t install Antigravity. Try again.");
      return;
    } finally {
      setPending(null);
    }
    await refresh().catch(() => {});
  }

  async function savePath(value: string) {
    await mutate(async () => {
      const executablePath = value.trim();
      if (executablePath && (!executablePath.startsWith("/") || /\p{Cc}/u.test(executablePath)))
        throw new Error("Use an absolute Antigravity executable path.");
      await cancelLogin();
      queueAgentPreferenceChanges({ providers: { antigravity: { executable_path: executablePath || null } } });
      await flushAgentPreferences();
      providerAuthChanged();
    });
  }

  const connected = data?.status === "connected";
  const apiKeyMode = data?.method === "apiKey";
  const accountActions: ProviderAuthenticationProps["actions"][number][] = [];
  if (canRecover) {
    accountActions.push({ label: "Reset saved connection", onClick: () => {
      setRecoveryError("");
      setRecoveryRevision(key);
    } });
  }
  if (data?.method && !apiKeyMode && !activeAttempt) {
    accountActions.push({
      label: connected ? "Switch account" : "Sign in with Google",
      onClick: startLogin,
      disabled: Boolean(data.runtimeError || pending),
    });
  }
  if (data?.upgrade && !apiKeyMode && !activeAttempt)
    accountActions.push({ label: "Upgrade", onClick: () => invoke({ action: "upgrade" }) });

  const rows: ProviderAuthenticationProps["rows"][number][] = [];
  if (apiKeyMode && data.keyConfigured) {
    rows.push({ label: "Auth", value: "Gemini API key" });
  } else if (connected) {
    rows.push({ label: "Auth", value: "Google account" });
    if (data.plan) rows.push({ label: "Plan", value: data.plan });
    for (const limit of data.limits) rows.push({ label: limit.label, value: (100 - limit.usedPercent) + "% remaining" });
  }

  return (
    <div className="flex flex-col gap-6" aria-busy={loading || undefined}>
      <ProviderAuthentication
        methods={methods}
        selected={data?.method ?? null}
        onSelect={select}
        status={accountStatusText(data, error)}
        onRefresh={refresh}
        actions={accountActions}
        rows={rows}
        error={loginError || (error ? "Couldn’t check the account. Try Refresh." : data?.accountError ?? data?.usageError)}
      />
      <Dialog open={recoveryOpen} onOpenChange={open => { if (!open && !resetting) setRecoveryRevision(null); }}>
        <DialogContent size="sm" showCloseButton={!resetting} onEscapeKeyDown={event => { if (resetting) event.preventDefault(); }}>
          <DialogHeader>
            <DialogTitle>Reset saved connection?</DialogTitle>
            <DialogDescription>You’ll need to re-enter any saved Gemini API key.</DialogDescription>
          </DialogHeader>
          {recoveryError && <DialogBody><ProviderSettingsError>{recoveryError}</ProviderSettingsError></DialogBody>}
          <DialogFooter>
            <Button variant="ghost" autoFocus disabled={resetting} onClick={() => setRecoveryRevision(null)}>Cancel</Button>
            <Button variant="destructive" loading={resetting} onClick={() => void resetConnection()}>Reset connection</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {activeAttempt && (
        <SettingsField label="Google verification code" htmlFor={codeId} hint="Paste the code from Google.">
          <form className="flex flex-wrap items-center gap-2" onSubmit={event => {
            event.preventDefault();
            void verifyCode();
          }}>
            <Input id={codeId} type="password" autoComplete="off" spellCheck={false} maxLength={4096}
              disabled={pending === "submitCode"} value={code} onChange={event => setCode(event.target.value)} />
            <Button type="submit" variant="secondary" disabled={!code.trim() || pending === "submitCode"} loading={pending === "submitCode"}>
              Verify
            </Button>
            <Button type="button" variant="ghost" onClick={() => void cancelLogin()}>Cancel</Button>
          </form>
        </SettingsField>
      )}
      {apiKeyMode && (
        <SettingsField label="Gemini API key" htmlFor={keyId}>
          <form className="flex flex-wrap items-center gap-2" onSubmit={event => {
            event.preventDefault();
            if (draftKey.trim()) void saveKey(draftKey.trim());
          }}>
            <Input id={keyId} type="password" autoComplete="off" spellCheck={false} maxLength={32_768}
              placeholder={data.keyConfigured ? "Replace saved key" : "Enter API key"}
              disabled={pending === "saveKey"} value={draftKey} onChange={event => setDraftKey(event.target.value)} />
            <Button type="submit" variant="secondary" disabled={pending === "saveKey" || !draftKey.trim()}>Save key</Button>
            {data.keyConfigured && <Button type="button" variant="ghost" disabled={pending === "saveKey"} onClick={() => void saveKey(null)}>Remove</Button>}
          </form>
          {keyError && <p role="alert" className="text-red-text m-0 text-xs">{keyError}</p>}
        </SettingsField>
      )}
      {data?.installAvailable && (
        <div>
          <Button variant="secondary" loading={pending === "install"} onClick={() => void install()}>Install Antigravity</Button>
        </div>
      )}
      <ProviderAdvanced
        title="Antigravity"
        installLabel={installLabel}
        version={data?.version ?? null}
        loading={loading}
        onRefresh={refresh}
        onReveal={data?.version ? () => invoke({ action: "reveal" }) : undefined}
        onDocs={() => invoke({ action: "docs" })}
        executablePath={data?.executablePath ?? ""}
        onSavePath={savePath}
        settingsPath={`~/${ANTIGRAVITY_SETTINGS_RELATIVE_PATH}`}
        onOpenSettings={() => invoke({ action: "settings" })}
        error={installError || data?.runtimeError || data?.runtimeWarning}
      />
    </div>
  );
}
