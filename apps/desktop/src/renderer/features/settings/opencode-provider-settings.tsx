import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ExternalLink } from "lucide-react";
import { OPEN_CODE_MINIMUM_VERSION, openCodeProviders } from "@zeros/protocol/opencode-providers";
import type { AdvertisedModel } from "@zeros/protocol/agent-events";
import { flushAgentPreferences, pendingAgentPreferences } from "../../platform/agent-preferences";
import { revealInFinder, shellOpenUrl } from "../../platform/app";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { useBridge, useBridgeStatus } from "../../platform/bridge/use-bridge";
import { WorkspaceOpError, workspaceOp } from "../../platform/bridge/workspace-bridge";
import type { RuntimeClient } from "../../platform/bridge/ws-client";
import type { Workspace } from "../../platform/git";
import { subscribeProviderAuth } from "../../platform/provider-auth-state";
import { nativeInvoke, useNativeRuntime } from "../../platform/runtime";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { Button } from "../../shared/ui/primitives/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import { useActiveWorkspace } from "../../state/use-active-workspace";
import { useDocumentActive } from "../../state/use-document-active";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { prepareAgentRuntime } from "../agent/session-admission-policy";
import { useInstallLabel } from "../agent/agent-install-progress";
import { AgentIcon } from "../agent/agent-icon";
import { getOpenCodeModelSelection, getOpenCodeSelectedModels, setOpenCodeModelSelection, subscribeOpenCodeModelSelection } from "../agent/opencode-model-selection";
import { getKnownPersonalOrganizationIds } from "../team/organization-membership-history";
import { PERSONAL_ORGANIZATION_ID } from "../team/personal-organization";
import { localWorkShowsEverywhere } from "../team/organization-capabilities";
import { ProviderAdvanced, ProviderCatalogSettings, ProviderKeysDialog, ProviderModelsDialog } from "./acp-provider-settings";
import { ProviderSettingsError, useProviderSettingsAction } from "./acp-provider-settings-action";
import { getProviderPrefs, setProviderPrefs, subscribeProviderPreferences } from "./provider-prefs";
import { openCodeSettingsOwner } from "./settings-navigation";
import { SettingsSection } from "./settings-ui";

// `unreadable` means this provider's saved record can't be decoded; only an explicit reset recovers it.
interface KeyInventory { ids: string[]; revision: string | null; unreadable?: true }
interface Installation { version?: string; executable?: string }
interface Checkout { id: string; owner: string }
interface RuntimeScope { owner: string; checkout?: Checkout; executablePath: string }
interface DiscoveryScope extends RuntimeScope { revision: string | null }

const inventoryKey = "opencode";
const providerKeys = new KeyedAsyncCache<KeyInventory>(1);
const installations = new KeyedAsyncCache<Installation>({
  reconcile: (previous, next) => {
    // Passive inspection cannot probe a custom executable for its version.
    if (previous?.version && next.executable === previous.executable && !next.version)
      return previous;
    return next;
  },
});
const modelCatalog = new KeyedAsyncCache<AdvertisedModel[]>();
const docs = "https://opencode.ai/docs/";
const MODEL_MAX_AGE_MS = 60 * 60_000;
const RUNTIME_TIMEOUT_MS = 30_000;
const MODEL_DISCOVERY_TIMEOUT_MS = 360_000;
const upgradeNotice = `Update your custom OpenCode to ${OPEN_CODE_MINIMUM_VERSION} or newer.`;
const executablePreferenceKey = JSON.stringify(["providers", "opencode", "executable_path"]);
const readOverride = () => getProviderPrefs("opencode").binaryPath ?? "";
const listKeys = () => nativeInvoke<KeyInventory>("opencode_provider_keys", { action: "list" });
const writeKey = (id: string, value: string | null) => nativeInvoke<KeyInventory>(
  "opencode_provider_keys", { action: "save", id, value },
);
const resetKeys = () => nativeInvoke<KeyInventory>("opencode_provider_keys", { action: "reset" });

function localRequest(
  bridge: RuntimeClient | null,
  scope: RuntimeScope,
  op: "acp.runtime" | "acp.discoverModels",
  params: { action: "inspect" | "refresh" } | { force?: true },
) {
  if (bridge?.executionIdentity?.kind !== "local") throw new Error("Connect to the local engine.");
  const timeout = op === "acp.runtime" ? RUNTIME_TIMEOUT_MS : MODEL_DISCOVERY_TIMEOUT_MS;
  return workspaceOp(bridge, op, {
    ...params,
    agentId: "opencode",
    owner: scope.checkout?.owner ?? scope.owner,
    workspaceId: scope.checkout?.id,
  }, timeout, true);
}

function localCheckout(workspace: Workspace | null, owner: string): Checkout | undefined {
  if (!workspace || workspace.placement === "cloud" || isCloudWorkspace(workspace.path) ||
      isCloudWorkspace(workspace.id) || workspace.present === false || workspace.archivedAt != null ||
      isLocalMainWorkspace(workspace)) return undefined;
  const organizationId = workspace.organizationId ?? "personal";
  if (owner === "local") {
    if (workspace.organizationId && organizationId !== PERSONAL_ORGANIZATION_ID &&
      !getKnownPersonalOrganizationIds().includes(organizationId)) return undefined;
    return { id: workspace.id, owner: organizationId };
  }
  const [, selectedOrganization] = JSON.parse(owner) as [string, string];
  // unified-workspaces: a device-owned checkout shows under every organization;
  // the engine keys its models by the selected one.
  if (!workspace.organizationId && localWorkShowsEverywhere()) return { id: workspace.id, owner: selectedOrganization };
  return organizationId === selectedOrganization ? { id: workspace.id, owner: organizationId } : undefined;
}

function checkExecutablePath({ executablePath }: RuntimeScope) {
  if (executablePath !== readOverride()) throw new Error("The executable path changed.");
}

function needsOpenCodeUpgrade(error: unknown, executablePath: string): boolean {
  return Boolean(executablePath) && error instanceof WorkspaceOpError && error.code === "WORKSPACE_OP_FAILED" &&
    error.message === `opencode requires version ${OPEN_CODE_MINIMUM_VERSION} or newer`;
}

async function withSavedExecutable<T>(scope: RuntimeScope, request: () => Promise<T>): Promise<T> {
  // The engine resolves the trusted path after the preference edit is acknowledged.
  if (pendingAgentPreferences().has(executablePreferenceKey)) await flushAgentPreferences();
  checkExecutablePath(scope);
  const result = await request();
  checkExecutablePath(scope);
  return result;
}

async function readInstallation(bridge: RuntimeClient | null, key: string, action: "inspect" | "refresh") {
  const scope = JSON.parse(key) as RuntimeScope;
  return withSavedExecutable(scope, () => localRequest(bridge, scope, "acp.runtime", { action }) as Promise<Installation>);
}

async function discoverModels(bridge: RuntimeClient | null, key: string, force?: true) {
  const { revision, ...scope } = JSON.parse(key) as DiscoveryScope;
  const models = await withSavedExecutable(scope, async () => {
    if (bridge && !scope.executablePath) {
      await prepareAgentRuntime(bridge, null, "opencode", scope.checkout?.id);
      checkExecutablePath(scope);
    }
    const result = await localRequest(bridge, scope, "acp.discoverModels", { force }) as { models: AdvertisedModel[] };
    if (providerKeys.peekSnapshot(inventoryKey).data?.revision !== revision)
      throw new Error("The configured providers changed.");
    return result.models;
  });
  // Explicit discovery can install the managed runtime on a cold Mac.
  installations.invalidate(JSON.stringify(scope));
  return models;
}

export function OpenCodeProviderSettings({ owner, surfaceActive }: { owner: string; surfaceActive: boolean }) {
  const bridge = useBridge();
  const active = useDocumentActive(surfaceActive);
  if (!active || bridge?.executionIdentity?.kind === "cloud") return null;
  const settingsOwner = openCodeSettingsOwner(owner);
  return <LocalOpenCodeSettings key={settingsOwner} owner={settingsOwner} bridge={bridge} />;
}

function LocalOpenCodeSettings({ owner, bridge }: { owner: string; bridge: RuntimeClient | null }) {
  const connected = useBridgeStatus() === "connected" && bridge?.executionIdentity?.kind === "local";
  const { ready: native, status: nativeStatus } = useNativeRuntime();
  const { workspace } = useActiveWorkspace();
  const override = useSyncExternalStore(subscribeProviderPreferences, readOverride, readOverride);
  const readSelection = () => getOpenCodeSelectedModels(owner);
  const selected = useSyncExternalStore(subscribeOpenCodeModelSelection, readSelection, readSelection);
  const [dialog, setDialog] = useState<"providers" | "models" | null>(null);
  const [outdatedInstallation, setOutdatedInstallation] = useState<string | null>(null);
  // Credentials belong to this Mac. Discovery belongs to the exact Local workspace context.
  const keys = useRecoveringRead(providerKeys, inventoryKey, listKeys, { connected: native });
  useEffect(() => {
    if (native) return subscribeProviderAuth(() => providerKeys.invalidate(inventoryKey));
  }, [native]);
  const scope: RuntimeScope = { owner, checkout: localCheckout(workspace, owner), executablePath: override };
  const installationKey = JSON.stringify(scope);
  const installLabel = useInstallLabel("opencode");
  const installing = !!installLabel && !override;
  useEffect(() => {
    if (installing) return () => installations.invalidate(installationKey);
  }, [installing, installationKey]);
  const runtime = useRecoveringRead(installations, installationKey, key => readInstallation(bridge, key, "inspect"), {
    connected, maxAgeMs: 30_000,
  });
  const inventory = keys.data?.unreadable ? undefined : keys.data;
  const modelsKey = inventory ? JSON.stringify({ ...scope, revision: inventory.revision }) : null;
  const catalog = useRecoveringRead(modelCatalog, modelsKey, key => discoverModels(bridge, key), {
    enabled: dialog === "models", connected, maxAgeMs: MODEL_MAX_AGE_MS,
    retryFetcher: key => discoverModels(bridge, key, true),
  });
  const providers = useMemo(() => {
    const configured = new Set(inventory?.ids);
    return openCodeProviders.map(provider => ({ ...provider, configured: configured.has(provider.id) }));
  }, [inventory]);
  const models = useMemo(() => {
    if (!catalog.data) return [];
    const available = catalog.data.filter(model => model.selectable !== false);
    const advertised = new Set(available.map(model => model.value));
    return [
      ...available.map(model => ({ id: model.value, label: model.label, group: "Personal" })),
      ...selected.filter(model => !advertised.has(model.value)).map(model => ({
        id: model.value, label: model.label, group: "Previously selected",
      })),
    ];
  }, [catalog.data, selected]);

  async function commitKeys(write: () => Promise<KeyInventory>) {
    try {
      providerKeys.setData(inventoryKey, await write());
    } catch (error) {
      // Main may have saved the key before the engine acknowledged it.
      providerKeys.invalidate(inventoryKey);
      throw error;
    }
  }
  const saveKey = (id: string, value: string | null) => commitKeys(() => writeKey(id, value));
  async function savePath(value: string) {
    const path = value.trim();
    if (path && !path.startsWith("/")) throw new Error("Use an absolute executable path.");
    setProviderPrefs("opencode", { ...getProviderPrefs("opencode"), binaryPath: path || undefined });
    await flushAgentPreferences();
  }
  const executable = runtime.data?.executable;
  const showRuntimeUpgrade = outdatedInstallation === installationKey;
  const showCatalogUpgrade = needsOpenCodeUpgrade(catalog.readError, override);

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection
        title={<span className="flex items-center gap-2"><AgentIcon agentId="opencode" iconUrl={null} />OpenCode</span>}
        description="The open source AI coding agent"
        action={<Button asChild variant="ghost"><a href={docs} target="_blank" rel="noreferrer">Docs <ExternalLink aria-hidden /></a></Button>}
      />
      {inventory && (
        <ProviderCatalogSettings configuredCount={inventory.ids.length} selectedCount={selected.length}
          onProviders={() => setDialog("providers")} onModels={() => setDialog("models")} />
      )}
      {keys.data?.unreadable ? (
        <UnreadableProviders onReset={() => commitKeys(resetKeys)} />
      ) : keys.error ? (
        <MessageRow tone="error" role="alert" flush actions={<Button variant="ghost" onClick={keys.refresh}>Retry</Button>}>
          Couldn’t read the saved providers.
        </MessageRow>
      ) : !keys.data && nativeStatus === "browser" ? (
        <MessageRow flush>Open the Mac app to configure providers.</MessageRow>
      ) : !keys.data && (
        <div aria-label="Provider configuration" aria-busy="true" className="flex min-h-24 flex-col justify-around">
          <SkeletonLine className="w-32" /><SkeletonLine className="w-24" />
        </div>
      )}
      <ProviderAdvanced title="OpenCode" installLabel={installLabel} version={runtime.data?.version ?? null} executablePath={override}
        loading={nativeStatus !== "browser" && runtime.loading}
        error={showRuntimeUpgrade ? upgradeNotice : runtime.error ? "Couldn’t read the installed version. Check the executable path and refresh." : undefined}
        onSavePath={savePath} onDocs={() => shellOpenUrl(docs)}
        onRefresh={async () => {
          setOutdatedInstallation(null);
          try {
            installations.setData(installationKey, await readInstallation(bridge, installationKey, "refresh"));
            if (modelsKey) modelCatalog.invalidate(modelsKey);
          } catch (error) {
            if (!needsOpenCodeUpgrade(error, override)) throw error;
            setOutdatedInstallation(installationKey);
          }
        }}
        onReveal={executable ? () => revealInFinder(executable) : undefined} />
      <ProviderKeysDialog open={dialog === "providers"} onOpenChange={open => setDialog(open ? "providers" : null)}
        providers={providers} onSave={saveKey} onRemove={id => saveKey(id, null)} />
      <ProviderModelsDialog scopeKey={modelsKey ?? installationKey} open={dialog === "models"} onOpenChange={open => setDialog(open ? "models" : null)}
        loading={catalog.loading && !showCatalogUpgrade}
        error={showCatalogUpgrade ? upgradeNotice : catalog.error ? "Couldn’t load OpenCode models. Check the executable and provider keys, then try again." : undefined}
        onRetry={async () => {
          if (!modelsKey) return;
          try {
            await modelCatalog.load(modelsKey, () => discoverModels(bridge, modelsKey, true), { force: true });
          } catch (error) {
            if (!needsOpenCodeUpgrade(error, override)) throw error;
          }
        }}
        models={models} selected={getOpenCodeModelSelection(owner)}
        onSave={ids => {
          if (!setOpenCodeModelSelection(owner, ids, catalog.data)) throw new Error("Couldn’t save the model selection.");
        }} />
    </div>
  );
}

function UnreadableProviders({ onReset }: { onReset: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const request = useProviderSettingsAction();
  const resetting = request.pending === "reset";
  return (
    <>
      <MessageRow tone="error" role="alert" flush actions={<Button variant="ghost" onClick={() => setOpen(true)}>Reset providers</Button>}>
        Saved OpenCode providers can’t be unlocked on this Mac.
      </MessageRow>
      <Dialog open={open} onOpenChange={next => {
        if (resetting) return;
        request.clearError();
        setOpen(next);
      }}>
        <DialogContent size="sm" showCloseButton={!resetting} onEscapeKeyDown={event => { if (resetting) event.preventDefault(); }}>
          <DialogHeader>
            <DialogTitle>Reset saved providers?</DialogTitle>
            <DialogDescription>You’ll need to re-enter your OpenCode provider API keys.</DialogDescription>
          </DialogHeader>
          {request.error && <DialogBody><ProviderSettingsError>{request.error}</ProviderSettingsError></DialogBody>}
          <DialogFooter>
            <Button variant="ghost" autoFocus disabled={resetting} onClick={() => {
              request.clearError();
              setOpen(false);
            }}>Cancel</Button>
            <Button variant="destructive" loading={resetting} onClick={() => void request.run(
              "reset", onReset, "Couldn’t reset the saved providers. Try again.", () => setOpen(false),
            )}>Reset</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
