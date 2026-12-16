import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Copy, Ellipsis } from "lucide-react";
import { Button, Input } from "../../shared/ui";
import { toast } from "../../shared/ui/primitives/elements";
import { Avatar, AvatarFallback } from "../../shared/ui/primitives/avatar";
import { initialsOf } from "../../shared/lib/initials";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { Checkbox } from "../../shared/ui/primitives/checkbox";
import { useTeams } from "../team/team-store";
import { modelsForAgent } from "../agent/model-catalog";
import { NATIVE_BROWSER_UNAVAILABLE } from "../agent/native-browser-availability";
import { SettingsAddRow, SettingsGroup, SettingsRow } from "./settings-ui";
import { invalidateCloudOrganizationAgentRegistry } from "../agent/workspace-agent-registry";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { ProviderConnectionDialog } from "./provider-connection-dialog";
import { CLOUD_AGENT_RUNTIME_VERSIONS } from "./cloud-agent-runtime";
import { InstalledVersion } from "./installed-version";
import { CloudCredentialRemovalDialog } from "./cloud-credential-removal-dialog";
import { useCloudCredentialRemoval } from "./use-cloud-credential-removal";
import { connectedAccountLabel, type ConnectionMethod } from "./connection-methods";
import { readScopedSettingsSelection, settingsOwnerKey } from "./settings-scope";
import { subscribeProviderSettingsTab } from "./settings-navigation";
import { connectCloudProviderSignIn } from "./cloud-provider-sign-in";
import { shellOpenUrl } from "../../platform/app";
import type { CloudProviderAuthStatus } from "@zeros/protocol/provider-auth";
import {
  cloudOrganizationConnectionsCache,
  readCloudOrganizationConnections,
  cloudOrganizationCredentialRemovalTarget,
  cloudProviderDisconnectTarget,
  defaultCloudAccountName,
  hasMacApiKey,
  importMacApiKeyToCloud,
  saveCloudProviderCredential,
  selectCloudOrganizationCredential,
  type CloudProviderCredential,
} from "./cloud-provider-connection";

// Account connections can exist before a VM; runtime support is checked separately per workspace.
const PROVIDERS = [
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "cursor", name: "Cursor" },
];
type Provider = { id: string; name: string; beta?: boolean };

/** OpenAI documents device code sign-in as a ChatGPT security setting for
 * personal plans (no stable settings URL is published, so this opens the
 * documentation) and a workspace permission an admin turns on for Business. */
export const CHATGPT_DEVICE_CODE_SETTINGS = {
  personal: "https://learn.chatgpt.com/docs/auth#preferred-device-code-authentication-beta",
  business: "https://chatgpt.com/admin/permissions",
} as const;

function openExternal(url: string, failure: string) {
  void shellOpenUrl(url).catch(() => toast.error(failure));
}

function connectionErrorMessage(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error
    ? error.code : error instanceof Error ? error.message : null;
  if (code === "cloud_agent_credential_busy")
    return "Your cloud connection is being updated. Try again in a moment.";
  if (code === "agent_credential_conflict" || code === "agent_connection_conflict")
    return "Your saved accounts changed. Review the refreshed list, then connect again.";
  return error instanceof Error ? error.message : "Cloud connection failed";
}

// Retain chat sign-in destinations until the requested provider card can be revealed.
export function CloudProviderConnections({
  organizationId,
  surfaceActive,
}: {
  organizationId: string;
  surfaceActive: boolean;
}) {
  const { me } = useTeams();
  const owner = settingsOwnerKey(me?.user.id ?? "pending", organizationId);
  const snapshot = useRecoveringRead(
    cloudOrganizationConnectionsCache,
    me ? owner : null,
    () => readCloudOrganizationConnections(organizationId),
    { enabled: surfaceActive, maxAgeMs: 30_000 },
  );
  const sections = useRef(new Map<string, HTMLElement>());
  const requested = useRef<string | null | undefined>(undefined);
  if (requested.current === undefined)
    requested.current = readScopedSettingsSelection(owner, "provider", "claude");
  const [request, setRequest] = useState(0);
  useEffect(
    () =>
      subscribeProviderSettingsTab((id) => {
        requested.current = id;
        setRequest((value) => value + 1);
      }, owner),
    [owner],
  );
  useEffect(() => {
    if (!surfaceActive) return;
    // The page reveals this panel in the same commit; scroll after layout.
    const frame = requestAnimationFrame(() => {
      const id = requested.current;
      requested.current = null;
      if (id) sections.current.get(id)?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [surfaceActive, request]);
  return (
    <div className="flex flex-col gap-4">
      <CloudConnectionsError error={snapshot.error} onRetry={() => void snapshot.refresh()} />
      <div className="flex flex-col gap-8">
        {me &&
          PROVIDERS.map((agent) => (
            <div
              key={`${owner}:${agent.id}`}
              ref={(node) => {
                if (node) sections.current.set(agent.id, node);
                else sections.current.delete(agent.id);
              }}
            >
              <CloudProviderConnection
                key={`${owner}:${agent.id}`}
                organizationId={organizationId}
                userId={me.user.id}
                agent={agent}
                surfaceActive={surfaceActive}
              />
            </div>
          ))}
      </div>
      <CloudConnectionsFootnotes />
    </div>
  );
}

function CloudConnectionsError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (!error) return null;
  return (
    <MessageRow
      tone="error"
      role="alert"
      flush
      actions={
        <Button variant="ghost" size="compact" onClick={onRetry}>
          Retry
        </Button>
      }
    >
      {connectionErrorMessage(error)}
    </MessageRow>
  );
}

function CloudConnectionsFootnotes() {
  return (
    <>
      <p className="text-fg3 m-0 text-3xxs leading-4">
        {NATIVE_BROWSER_UNAVAILABLE}
      </p>
      {/* A turn uses the workspace creator's selected credentials even when someone else sends it. */}
      <p className="text-fg3 m-0 text-3xxs leading-4" data-creator-pays-hint="">
        Your login runs every turn in cloud workspaces you created.
      </p>
    </>
  );
}

/** One agent's cloud connection, for a page that shows each agent's Mac and cloud parts together. */
export function CloudAgentConnection({
  organizationId,
  userId,
  agentId,
  surfaceActive,
  title,
}: {
  organizationId: string;
  userId: string;
  agentId: string;
  surfaceActive: boolean;
  title: ReactNode;
}) {
  const agent = PROVIDERS.find((row) => row.id === agentId);
  const snapshot = useRecoveringRead(
    cloudOrganizationConnectionsCache,
    settingsOwnerKey(userId, organizationId),
    () => readCloudOrganizationConnections(organizationId),
    { enabled: surfaceActive, maxAgeMs: 30_000 },
  );
  if (!agent) return null;
  return (
    <div className="flex flex-col gap-4">
      <CloudConnectionsError error={snapshot.error} onRetry={() => void snapshot.refresh()} />
      <CloudProviderConnection
        organizationId={organizationId}
        userId={userId}
        agent={agent}
        surfaceActive={surfaceActive}
        title={title}
      />
      <CloudConnectionsFootnotes />
    </div>
  );
}


function CloudProviderConnection({
  organizationId,
  userId,
  agent,
  surfaceActive,
  title = agent.name,
}: {
  organizationId: string;
  userId: string;
  agent: Provider;
  surfaceActive: boolean;
  title?: ReactNode;
}) {
  const key = settingsOwnerKey(userId, organizationId);
  const snapshot = useRecoveringRead(
    cloudOrganizationConnectionsCache,
    key,
    () => readCloudOrganizationConnections(organizationId),
    { enabled: surfaceActive, maxAgeMs: 30_000 },
  );
  const matching = (snapshot.data?.credentials ?? []).filter((row) =>
    row.kind.startsWith(`${agent.id}-`),
  );
  const connection = snapshot.data?.connections.find(
    (row) => row.provider === agent.id,
  );
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<CloudProviderCredential | null>(
    null,
  );
  const [method, setMethod] = useState<ConnectionMethod>("account");
  const [displayName, setDisplayName] = useState("");
  const [token, setToken] = useState("");
  // Whether this Mac has a saved API key for this agent, and whether to send it.
  const [macKey, setMacKey] = useState(false);
  const [useMacKey, setUseMacKey] = useState(false);
  const [connectionBusy, setBusy] = useState(false);
  const inFlight = useRef(false),
    mounted = useRef(true);
  const active = useRef(surfaceActive);
  active.current = surfaceActive;
  const operationEpoch = useRef(0);
  const signIn = useRef<AbortController | null>(null);
  const [authStatus, setAuthStatus] = useState<CloudProviderAuthStatus | null>(
    null,
  );
  const models = useMemo(
    () =>
      modelsForAgent(agent.id, null).filter(
        (row) =>
          row.value.length <= 256 &&
          /^[A-Za-z0-9][A-Za-z0-9._:/-]*(?:\[1m\])?$/.test(row.value),
      ),
    [agent.id],
  );
  const createIntent = useRef<{
    token: string;
    displayName: string;
    method: ConnectionMethod;
    id: string;
    operationId: string;
    macKey?: true;
  } | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      operationEpoch.current += 1;
      createIntent.current = null;
      signIn.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!surfaceActive) {
      operationEpoch.current += 1;
      setOpen(false);
      setToken("");
      createIntent.current = null;
      signIn.current?.abort();
      setAuthStatus(null);
    }
  }, [surfaceActive]);
  const refresh = async () => {
    if (!mounted.current || !active.current || !removal.current()) return;
    cloudOrganizationConnectionsCache.invalidate(key);
    invalidateCloudOrganizationAgentRegistry(organizationId);
    await snapshot.refresh();
  };
  const removal = useCloudCredentialRemoval({ userId, organizationId, active: surfaceActive, onRemoved: refresh });
  const busy = connectionBusy || removal.pending || !surfaceActive;
  const readyCredential = matching.find(credential => connection?.credentialId === credential.id &&
    connection.connected && connection.health?.status === "ready" &&
    connection.health.credentialRevision === credential.revision && !credential.revoked);
  // Retain a pending import for retry, but derive readiness from current metadata.
  const displayedCredential = matching.find(credential => credential.id === selected?.id) ?? selected;
  const connected = !!selected && readyCredential?.id === selected.id;
  const codexAccount = agent.id === "codex" && method === "account" && !displayedCredential;
  const run = async (action: (current: () => boolean) => Promise<void>) => {
    if (inFlight.current || removal.isPending() || !surfaceActive || !removal.current()) return;
    const epoch = operationEpoch.current;
    // An old import cannot select or report after owner A-B-A or dialog retirement.
    const current = () => mounted.current && active.current && removal.current() && operationEpoch.current === epoch;
    inFlight.current = true;
    setBusy(true);
    try {
      await action(current);
      if (current()) await refresh();
    } catch (error) {
      if (
        current() &&
        !(error instanceof DOMException && error.name === "AbortError")
      )
        toast.error(connectionErrorMessage(error));
      if (current()) await refresh().catch(() => {});
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const connect = () =>
    run(async current => {
      if (!snapshot.data) return;
      // Only an explicit Connect adopts refreshed revisions; a conflict keeps the import available for retry.
      let chosen = selected ? snapshot.data.credentials.find(row => row.id === selected.id && !row.revoked) : null;
      if (selected && !chosen) throw new Error("This saved account is unavailable. Refresh accounts and choose again.");
      if (!chosen) {
        const name =
          displayName.trim() ||
          defaultCloudAccountName(`${agent.name} ${method === "apiKey" ? "API" : "account"}`, matching);
        if (
          method === "account" &&
          (agent.id === "codex" || agent.id === "cursor")
        ) {
          const abort = new AbortController();
          signIn.current = abort;
          chosen = await connectCloudProviderSignIn(
            { organizationId, provider: agent.id, displayName: name },
            abort.signal,
            status => { if (current() && !abort.signal.aborted) setAuthStatus(status); },
          );
          abort.signal.throwIfAborted();
        } else if (method === "apiKey" && useMacKey) {
          if (!createIntent.current?.macKey || createIntent.current.displayName !== name)
            createIntent.current = { token: "", displayName: name, method, id: crypto.randomUUID(),
              operationId: crypto.randomUUID(), macKey: true };
          chosen = await importMacApiKeyToCloud({ ...createIntent.current, organizationId, agentId: agent.id });
        } else {
          if (!token.trim()) return;
          if (
            createIntent.current?.macKey ||
            createIntent.current?.token !== token.trim() ||
            createIntent.current.method !== method ||
            createIntent.current.displayName !== name
          )
            createIntent.current = {
              token: token.trim(),
              displayName: name,
              method,
              id: crypto.randomUUID(),
              operationId: crypto.randomUUID(),
            };
          chosen = (
            await saveCloudProviderCredential({
              ...createIntent.current,
              organizationId,
              agentId: agent.id,
              setupToken: method === "account",
            })
          ).credential;
        }
        if (!current()) return;
        setSelected(chosen);
        setToken("");
        createIntent.current = null;
      }
      if (!current()) return;
      await selectCloudOrganizationCredential(organizationId, agent.id, {
        expectedRevision: connection?.revision ?? 0,
        credentialId: chosen.id,
        credentialRevision: chosen.revision,
        models: models.slice(0, 32).map((row) => row.value),
        allModels: true,
        // Send the compatibility field for older control planes.
        consent: "zeros-managed",
      });
      if (current()) {
        setOpen(false);
        toast.success(`${agent.name} connected`);
      }
    });
  const disconnect = async () => {
    if (busy || inFlight.current || !connection) return;
    await removal.start(cloudProviderDisconnectTarget(organizationId, agent.id, connection));
  };
  const remove = async (credential: CloudProviderCredential) => {
    if (busy || inFlight.current) return;
    await removal.start(cloudOrganizationCredentialRemovalTarget(organizationId, credential));
  };
  // Probe on the opening click; presence never decrypts the key.
  const probeMacKey = () => {
    const epoch = operationEpoch.current;
    void hasMacApiKey(agent.id).then(found => {
      if (mounted.current && operationEpoch.current === epoch) setMacKey(found);
    });
  };
  const configure = (credential: CloudProviderCredential | null, reconnect = false) => {
    operationEpoch.current += 1;
    setMacKey(false);
    setUseMacKey(false);
    probeMacKey();
    setSelected(reconnect ? null : credential);
    setToken("");
    setDisplayName(reconnect ? credential?.displayName ?? "" : "");
    setAuthStatus(null);
    createIntent.current = null;
    setMethod(
      !credential ||
        credential.connectionMethod === "account" ||
        credential.kind === "claude-setup-token" ||
        credential.kind === "codex-chatgpt"
        ? "account"
        : "apiKey",
    );
    setOpen(true);
  };
  return (
    <>
      <SettingsGroup
        title={<span className="inline-flex items-center gap-2">{title}<InstalledVersion version={CLOUD_AGENT_RUNTIME_VERSIONS[agent.id]} /></span>}
        aria-label={agent.name}
      >
        {matching.map((credential) => {
          const isSelected = connection?.credentialId === credential.id;
          const health = isSelected ? connection?.health : undefined;
          const ready = readyCredential?.id === credential.id;
          const reconnect = isSelected && (credential.revoked || health?.status === "expired" ||
            health?.status === "expiring" || health?.status === "credential_unavailable");
          // Health is an observation, not a model or refresh grant; absent health and legacy consent_required leave readiness unknown.
          const status = !isSelected ? "Saved" : !health ? "Selected · Status unavailable"
            : health.status === "ready" ? ready ? "Connected" : "Account changed"
            : ({ not_selected: "Status unavailable", consent_required: "Status unavailable",
                credential_unavailable: "Account unavailable", credential_changed: "Account changed",
                expiring: "Connection expires soon", expired: "Connection expired" })[health.status];
          const kind = credential.connectionMethod === "account" ||
            !credential.kind.endsWith("api-key") ? "Account" : "API";
          return (
            <SettingsRow
              key={credential.id}
              leading={
                <Avatar aria-hidden>
                  <AvatarFallback>{initialsOf(credential.displayName)}</AvatarFallback>
                </Avatar>
              }
              label={<span className="block truncate">{credential.displayName}</span>}
              hint={`${status} · ${kind}`}
            >
              <Button
                variant="secondary"
                size="compact"
                disabled={busy}
                onClick={() => configure(credential, reconnect)}
              >
                {reconnect ? "Reconnect" : isSelected ? "Configure" : "Use account"}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconButton
                    size="compact"
                    label={`More actions for ${credential.displayName}`}
                    disabled={busy}
                  >
                    <Ellipsis />
                  </IconButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {isSelected ? (
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={busy}
                      onSelect={() => void disconnect()}
                    >
                      Disconnect
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={busy}
                      onSelect={() => void remove(credential)}
                    >
                      Remove
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </SettingsRow>
          );
        })}
        {matching.length === 0 ? (
          <SettingsRow label="Not connected" hint={`For ${agent.name} in cloud sessions.`}>
            <Button
              variant="secondary"
              size="compact"
              onClick={() => configure(null)}
              disabled={!snapshot.data || busy}
            >
              Connect
            </Button>
          </SettingsRow>
        ) : (
          <SettingsAddRow
            label="Add account"
            onClick={() => configure(null)}
            disabled={!snapshot.data || busy}
          />
        )}
      </SettingsGroup>
      <CloudCredentialRemovalDialog state={removal.state} active={surfaceActive && removal.current()}
        busy={removal.busy} onDecision={action => { void removal.decide(action); }} />
      <ProviderConnectionDialog
        provider={agent.id}
        name={agent.name}
        open={surfaceActive && open}
        onOpenChange={(value) => {
          setOpen(value);
          if (!value) {
            operationEpoch.current += 1;
            setToken("");
            createIntent.current = null;
            signIn.current?.abort();
            setAuthStatus(null);
          }
        }}
        method={method}
        onMethodChange={(value) => {
          operationEpoch.current += 1;
          setMethod(value);
          setSelected(null);
          setToken("");
          setUseMacKey(false);
          createIntent.current = null;
          probeMacKey();
        }}
        connected={connected}
        connectedIdentity={displayedCredential?.displayName}
        busy={busy}
        methodOptions={[
          {
            id: "account",
            label: "Account",
            description: "Connect your subscription.",
          },
          {
            id: "apiKey",
            label: "API",
            description: "Connect with an API key.",
          },
        ]}
      >
        {displayedCredential ? (
          (!connected || method === "account") && (
            <p className="text-fg1 min-w-0 break-words text-sm" role={connected ? "status" : undefined}>
              {connected ? connectedAccountLabel(method, displayedCredential.displayName) : displayedCredential.displayName}
            </p>
          )
        ) : (
          <>
            {!codexAccount && (
              <Input
                aria-label="Account name"
                placeholder="Account name"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                maxLength={80}
                disabled={busy}
              />
            )}
            {method === "account" && agent.id === "claude" && (
              <>
                <p className="text-fg2 text-xs">Run this, then paste the token.</p>
                <CopyableCode value="claude setup-token" label="Copy command" />
              </>
            )}
            {codexAccount && !authStatus && (
              <p className="text-fg2 text-xs">Sign in to ChatGPT with a one-time code.</p>
            )}
            {method === "account" && agent.id === "cursor" && (
              <p className="text-fg2 text-xs">
                Continue with your Cursor account in your browser.
              </p>
            )}
            {method === "apiKey" && macKey && (
              <Checkbox
                checked={useMacKey}
                onChange={() => {
                  createIntent.current = null;
                  setUseMacKey(value => !value);
                }}
                disabled={busy}
                label="Use the key saved on this Mac"
              />
            )}
            {((method === "apiKey" && !useMacKey) || (agent.id === "claude" && method === "account")) && (
              <Input
                type="password"
                autoComplete="off"
                aria-label={
                  method === "account" ? "Cloud setup token" : "Cloud API key"
                }
                placeholder={
                  method === "account" ? "Paste setup token" : "Paste API key"
                }
                value={token}
                onChange={(event) => setToken(event.target.value)}
                disabled={busy}
              />
            )}
          </>
        )}
        {authStatus?.deviceCode && (
          <div className="flex flex-col gap-3">
            <p className="text-fg2 text-xs">Enter this code in ChatGPT.</p>
            <CopyableCode value={authStatus.deviceCode.userCode} />
            <Button
              className="self-start"
              onClick={() => {
                const code = authStatus.deviceCode!;
                void navigator.clipboard.writeText(code.userCode)
                  .catch(() => toast.error("Could not copy code"));
                openExternal(code.verificationUrl, "Could not open ChatGPT");
              }}
            >
              Copy code and open ChatGPT
            </Button>
          </div>
        )}
        {codexAccount && authStatus && (authStatus.deviceCode || authStatus.state === "failed") && (
          <div className="flex flex-wrap items-center gap-2" data-device-code-help="">
            <span className="text-fg3 text-xs">Device codes off?</span>
            <Button variant="secondary" size="compact"
              onClick={() => openExternal(CHATGPT_DEVICE_CODE_SETTINGS.personal, "Could not open ChatGPT help")}>
              Personal plan
              <ArrowUpRight aria-hidden="true" />
            </Button>
            <Button variant="secondary" size="compact"
              onClick={() => openExternal(CHATGPT_DEVICE_CODE_SETTINGS.business, "Could not open ChatGPT admin settings")}>
              Business plan
              <ArrowUpRight aria-hidden="true" />
            </Button>
          </div>
        )}
        <p className="text-fg2 text-xs">
          Stored encrypted for your cloud sessions in this organization until you
          disconnect.
        </p>
        <div className="flex justify-end gap-2">
          {busy && authStatus && (
            <Button variant="secondary" onClick={() => signIn.current?.abort()}>
              Cancel
            </Button>
          )}
          <Button
            disabled={
              busy ||
              connected ||
              !snapshot.data ||
              (!selected &&
                !token.trim() &&
                !(method === "apiKey" && useMacKey) &&
                (method === "apiKey" || agent.id === "claude"))
            }
            onClick={() => void connect()}
          >
            {busy ? "Connecting…" : connected ? "Connected" : "Connect"}
          </Button>
        </div>
      </ProviderConnectionDialog>
    </>
  );
}

/** A short literal (a command or a one-time code) with an optional copy action. */
function CopyableCode({ value, label }: { value: string; label?: string }) {
  return (
    <div className="border-border1 flex min-h-8 items-center justify-between gap-2 rounded-md border px-3 py-0.5">
      <code className="text-fg1 min-w-0 truncate font-mono text-xs">{value}</code>
      {label && (
        <IconButton
          size="compact"
          label={label}
          onClick={() =>
            void navigator.clipboard.writeText(value)
              .then(() => toast.success("Copied"))
              .catch(() => toast.error("Could not copy"))
          }
        >
          <Copy />
        </IconButton>
      )}
    </div>
  );
}
