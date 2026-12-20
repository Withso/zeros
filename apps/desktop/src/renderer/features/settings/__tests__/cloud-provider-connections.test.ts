import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudProviderCredential, readCloudOrganizationConnections } from "../cloud-provider-connection";
import type { connectCloudProviderSignIn } from "../cloud-provider-sign-in";
import type { ConnectionMethod } from "../connection-methods";
import type { CloudAgentConnectionHealth } from "@zeros/protocol";

type Connections = Awaited<ReturnType<typeof readCloudOrganizationConnections>>;
const f = vi.hoisted(() => ({
  userId: "11111111-1111-4111-8111-111111111111",
  organizationId: "22222222-2222-4222-8222-222222222222",
  savedId: "33333333-3333-4333-8333-333333333333",
  createdId: "44444444-4444-4444-8444-444444444444",
  provider: "claude",
  active: true,
  current: true,
  epoch: 1,
  pending: false,
  scope: "",
  cursor: 0,
  hooks: new Map<string, unknown[]>(),
  snapshot: {
    data: undefined as Connections | undefined,
    refresh: vi.fn(async () => {}),
    error: null,
  },
  request: vi.fn<(path: string, schema: { parse(value: unknown): unknown }, options?: { body?: unknown }) => Promise<unknown>>(),
  signIn: vi.fn<typeof connectCloudProviderSignIn>(),
  hasSecret: vi.fn(async (_account: string) => false),
  native: vi.fn<(command: string, args?: unknown) => Promise<unknown>>(),
  success: vi.fn(),
  error: vi.fn(),
}));

// Preserve hook slots so explicit renders exercise handlers on the same component instance.
vi.mock("react", async original => {
  function slot<T>(initialize: () => T): { slots: unknown[]; index: number; value: T } {
    const slots = f.hooks.get(f.scope) ?? [];
    f.hooks.set(f.scope, slots);
    const index = f.cursor++;
    if (!(index in slots)) slots[index] = initialize();
    return { slots, index, value: slots[index] as T };
  }
  return {
    ...await original<typeof import("react")>(),
    useState: <T>(initial: T | (() => T)) => {
      const state = slot(() => typeof initial === "function" ? (initial as () => T)() : initial);
      return [state.value, (next: T | ((previous: T) => T)) => {
        state.slots[state.index] = typeof next === "function"
          ? (next as (previous: T) => T)(state.slots[state.index] as T) : next;
      }];
    },
    useRef: <T>(initial: T) => slot(() => ({ current: initial })).value,
    useMemo: <T>(factory: () => T) => factory(),
    useEffect: vi.fn(),
  };
});
vi.mock("../../team/team-store", () => ({ useTeams: () => ({ me: { user: { id: f.userId } } }) }));
vi.mock("../internal-features", () => ({ useInternalFeatureActive: () => false }));
vi.mock("../settings-scope", async original => ({
  ...await original<typeof import("../settings-scope")>(),
  readScopedSettingsSelection: () => f.provider,
}));
vi.mock("../../../state/use-recovering-read", () => ({ useRecoveringRead: () => f.snapshot }));
vi.mock("../use-cloud-credential-removal", () => ({ useCloudCredentialRemoval: () => {
  const epoch = f.epoch;
  return { pending: f.pending, busy: false, current: () => f.current && epoch === f.epoch,
    isPending: () => f.pending, start: vi.fn(), decide: vi.fn() };
} }));
vi.mock("../../agent/model-catalog", () => ({ modelsForAgent: () => [
  { value: "supported-first", label: "First model" },
  { value: "supported-second", label: "Second model" },
] }));
vi.mock("../../agent/workspace-agent-registry", () => ({ invalidateCloudOrganizationAgentRegistry: vi.fn() }));
vi.mock("../../agent/native-browser-availability", () => ({ NativeBrowserAvailability: () => null,
  NATIVE_BROWSER_UNAVAILABLE: "Native browser is unavailable in cloud workspaces." }));
vi.mock("../../../platform/cloud-workspaces", () => ({ cloudAccountRequest: f.request }));
vi.mock("../../../platform/app", () => ({ shellOpenUrl: vi.fn() }));
vi.mock("../../../platform/secrets", async original => ({
  ...await original<typeof import("../../../platform/secrets")>(),
  hasSecret: f.hasSecret,
}));
vi.mock("../../../platform/runtime", async original => ({
  ...await original<typeof import("../../../platform/runtime")>(),
  nativeInvoke: f.native,
}));
vi.mock("../cloud-provider-sign-in", () => ({ connectCloudProviderSignIn: f.signIn }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { success: f.success, error: f.error } }));

import { Button } from "../../../shared/ui";
import { DropdownMenuItem } from "../../../shared/ui/primitives/dropdown-menu";
import { SettingsAddRow, SettingsGroup } from "../settings-ui";
import { InstalledVersion } from "../installed-version";
import { CLOUD_AGENT_RUNTIME_VERSIONS } from "../cloud-agent-runtime";
import { Checkbox } from "../../../shared/ui/primitives/checkbox";
import { CHATGPT_DEVICE_CODE_SETTINGS, CloudProviderConnections } from "../cloud-provider-connections";
import { IconButton } from "../../../shared/ui/primitives/icon-button";
import { shellOpenUrl } from "../../../platform/app";
import { ProviderConnectionDialog } from "../provider-connection-dialog";

type Element = ReactElement<{
  children?: ReactNode;
  disabled?: boolean;
  open?: boolean;
  connected?: boolean;
  connectedIdentity?: string;
  "aria-label"?: string;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
  onMethodChange?: (method: ConnectionMethod) => void;
}>;
function elements(node: ReactNode): Element[] {
  const found: Element[] = [];
  Children.forEach(node, child => {
    if (!isValidElement(child)) return;
    const element = child as Element;
    found.push(element, ...elements(element.props.children));
  });
  return found;
}
function text(node: ReactNode): string {
  return Children.toArray(node).map(child => {
    if (!isValidElement(child)) return String(child);
    const props = (child as Element).props as { label?: ReactNode; hint?: ReactNode; children?: ReactNode };
    return text(props.label) + text(props.hint) + text(props.children);
  }).join("");
}
function tree(): ReactNode {
  f.scope = "outer";
  f.cursor = 0;
  const outer = CloudProviderConnections({ organizationId: f.organizationId, surfaceActive: f.active });
  const inner = elements(outer).find(element => typeof element.type === "function" &&
    element.type.name === "CloudProviderConnection" && (element.props as { agent?: { id: string } }).agent?.id === f.provider)!;
  f.scope = String(inner.key);
  f.cursor = 0;
  return (inner.type as (props: unknown) => ReactNode)(inner.props);
}
function action(label: string): Element {
  return elements(tree()).find(element => ((element.type === Button || element.type === DropdownMenuItem) &&
    text(element.props.children) === label) ||
    (element.type === SettingsAddRow && (element.props as { label?: string }).label === label))!;
}
function dialog(): Element {
  return elements(tree()).find(element => element.type === ProviderConnectionDialog)!;
}
function submit(): Element {
  return elements(dialog().props.children).filter(element => element.type === Button).at(-1)!;
}
function input(label: string, value: string): void {
  elements(dialog().props.children).find(element => element.props["aria-label"] === label)!.props.onChange!({ target: { value } });
}
function credential(kind = "claude-api-key"): CloudProviderCredential {
  return { id: f.createdId, kind, displayName: "New account", revision: 6, revoked: false };
}
function expectSelection(): void {
  expect(f.request).toHaveBeenLastCalledWith(
    `/v1/organizations/${f.organizationId}/agent-connections/${f.provider}`,
    expect.anything(),
    expect.objectContaining({ method: "PUT", body: {
      expectedRevision: 12,
      credentialId: f.createdId,
      credentialRevision: 6,
      models: ["supported-first", "supported-second"],
      allModels: true,
      consent: "zeros-managed",
    } }),
  );
}
async function connected(): Promise<void> {
  await vi.waitFor(() => expect(f.success).toHaveBeenCalledOnce());
  expect(dialog().props.open).toBe(false);
  expect(f.error).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  f.hooks.clear();
  f.provider = "claude";
  f.active = true;
  f.current = true;
  f.epoch = 1;
  f.pending = false;
  f.snapshot.data = {
    credentials: [{ ...credential(), id: f.savedId, displayName: "Saved account", revision: 7 }],
    connections: [{ provider: "claude", revision: 12, credentialId: f.savedId,
      models: ["legacy-only"], allModels: false, connected: true }],
  };
  f.request.mockReset().mockImplementation(async (path, schema) => schema.parse(
    path.startsWith("/v1/cloud-agent-credentials/") ? { credential: credential() } : { revision: 13 },
  ));
  f.signIn.mockReset().mockResolvedValue(credential());
  f.snapshot.refresh.mockReset().mockResolvedValue();
});

function selectedHealth(status: CloudAgentConnectionHealth["status"] = "expired"): CloudAgentConnectionHealth {
  return { version: 1, status, observedAt: "2026-10-15T11:00:00Z", selectedCredentialRevision: 7,
    credentialRevision: status === "credential_unavailable" ? null : status === "credential_changed" ? 8 : 7,
    materialVersion: status === "credential_unavailable" ? null : 3,
    expiresAt: status === "expired" ? "2026-10-15T10:59:00Z" : status === "expiring" ? "2026-10-15T11:00:30Z" : null,
    refresh: status === "ready" ? "idle" : "reconnect_required" };
}
function selectedCodex(status: CloudAgentConnectionHealth["status"] = "expired"): void {
  f.provider = "codex";
  f.snapshot.data!.credentials[0]!.kind = "codex-chatgpt";
  Object.assign(f.snapshot.data!.connections[0]!, { provider: "codex", connected: false, health: selectedHealth(status) });
  f.signIn.mockResolvedValue(credential("codex-chatgpt"));
}

describe("selected cloud account health and reconnect", () => {
  it.each(["claude", "codex", "cursor"])("keeps an already connected %s account from offering another Connect", provider => {
    f.provider = provider;
    f.snapshot.data!.credentials[0]!.kind = `${provider}-api-key`;
    Object.assign(f.snapshot.data!.connections[0]!, { provider, health: selectedHealth("ready") });
    expect(text(tree())).toContain("Connected");
    action("Configure").props.onClick!();
    expect(dialog().props.connected).toBe(true);
    expect(submit().props.children).toBe("Connected");
    expect(submit().props.disabled).toBe(true);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.signIn).not.toHaveBeenCalled();
  });

  it("keeps the open Codex dialog on the current selected credential after metadata revalidates", () => {
    selectedCodex("ready");
    f.snapshot.data!.connections[0]!.connected = true;
    action("Configure").props.onClick!();
    expect(dialog().props.connected).toBe(true);
    f.snapshot.data = {
      credentials: [{ ...f.snapshot.data!.credentials[0]!, revision: 8, displayName: "Refreshed account" }],
      connections: [{ ...f.snapshot.data!.connections[0]!, revision: 13,
        health: { ...selectedHealth("ready"), selectedCredentialRevision: 8, credentialRevision: 8 } }],
    };
    expect(text(tree())).toContain("Connected · Account");
    expect(dialog().props.connected).toBe(true);
    expect(dialog().props.connectedIdentity).toBe("Refreshed account");
    expect(text(dialog().props.children)).toContain("Refreshed account is connected");
    expect(submit().props.children).toBe("Connected");
    expect(submit().props.disabled).toBe(true);
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each(["expired", "changed revision", "revoked", "missing credential", "missing health", "unselected"])(
    "does not retain connected feedback when the open account becomes %s", change => {
      selectedCodex("ready");
      f.snapshot.data!.connections[0]!.connected = true;
      action("Configure").props.onClick!();
      expect(dialog().props.connected).toBe(true);
      const source = f.snapshot.data!;
      f.snapshot.data = {
        credentials: source.credentials.map(row => ({ ...row })),
        connections: source.connections.map(row => ({ ...row })),
      };
      const credential = f.snapshot.data.credentials[0]!, connection = f.snapshot.data.connections[0]!;
      if (change === "expired") connection.health = selectedHealth("expired");
      if (change === "changed revision") credential.revision += 1;
      if (change === "revoked") credential.revoked = true;
      if (change === "missing credential") f.snapshot.data.credentials = [];
      if (change === "missing health") delete connection.health;
      if (change === "unselected") connection.credentialId = f.createdId;
      expect(dialog().props.connected).toBe(false);
      expect(text(dialog().props.children)).not.toContain("is connected");
      expect(submit().props.children).toBe("Connect");
      expect(f.request).not.toHaveBeenCalled();
      expect(f.signIn).not.toHaveBeenCalled();
    },
  );

  it.each(["claude", "codex", "cursor"])("uses only %s's selected cloud identity for connected feedback", provider => {
    f.provider = provider;
    const saved = f.snapshot.data!.credentials[0]!;
    saved.kind = `${provider}-api-key`;
    saved.connectionMethod = "account";
    saved.displayName = "cloud@example.test";
    Object.assign(f.snapshot.data!.connections[0]!, { provider, health: selectedHealth("ready") });
    action("Configure").props.onClick!();
    expect(dialog().props.connected).toBe(true);
    expect(dialog().props.connectedIdentity).toBe("cloud@example.test");
    expect(text(dialog().props.children)).toContain("cloud@example.test is connected");

    dialog().props.onMethodChange!("apiKey");
    expect(dialog().props.connected).toBe(false);
    expect(dialog().props.connectedIdentity).toBeUndefined();
    expect(text(dialog().props.children)).not.toContain("cloud@example.test");
  });

  it("supplies the selected cloud API credential's name instead of any device account", () => {
    f.snapshot.data!.credentials[0]!.displayName = "Cloud automation";
    f.snapshot.data!.connections[0]!.health = selectedHealth("ready");
    action("Configure").props.onClick!();
    expect(dialog().props.connected).toBe(true);
    expect(dialog().props.connectedIdentity).toBe("Cloud automation");
  });
  it.each(["expired", "expiring"] as const)("shows %s instead of Connected and starts a fresh native ceremony", async status => {
    selectedCodex(status);
    // A stale legacy flag must not override the exact health observation.
    f.snapshot.data!.connections[0]!.connected = true;
    expect(text(tree())).not.toContain("Connected");
    expect(text(tree())).toContain(status === "expired" ? "Connection expired" : "Connection expires soon");
    expect(action("Disconnect")).toBeDefined();
    action("Reconnect").props.onClick!();
    expect(dialog().props.open).toBe(true);
    // Codex sign-in asks for no name; reconnecting keeps the account's own.
    expect(elements(dialog().props.children).some(element => element.props["aria-label"] === "Account name")).toBe(false);
    expect((dialog().props as { connected?: boolean }).connected).toBe(false);
    submit().props.onClick!();
    await connected();
    expect(f.signIn).toHaveBeenCalledOnce();
    expect(f.signIn.mock.calls[0]![0]).toMatchObject({ provider: "codex", displayName: "Saved account" });
    expectSelection();
  });

  it("does not treat a new unselected import as health for the old selection", () => {
    selectedCodex();
    f.snapshot.data!.credentials.push(credential("codex-chatgpt"));
    expect(text(tree())).toContain("Connection expired");
    expect(text(tree())).not.toContain("Connected");
    expect(action("Reconnect")).toBeDefined();
  });

  it("keeps a legacy selection's health explicitly unavailable", () => {
    expect(text(tree())).toContain("Status unavailable");
    expect(text(tree())).not.toContain("Connected");
    expect(action("Configure")).toBeDefined();
  });

  it("shows Connected only for ready health at the exact selected source revision", () => {
    selectedCodex("ready");
    f.snapshot.data!.connections[0]!.connected = true;
    expect(text(tree())).toContain("Connected");
    f.snapshot.data!.credentials[0]!.revision += 1;
    expect(text(tree())).not.toContain("Connected");
    expect(text(tree())).toContain("Account changed");
  });

  it("never asks for permission or consent: an older control plane's consent_required reads as status unavailable", () => {
    selectedCodex("consent_required");
    expect(text(tree())).toContain("Status unavailable");
    expect(text(tree())).not.toMatch(/permission|consent/i);
    expect(text(tree())).not.toContain("Connected");
    expect(action("Configure")).toBeDefined();
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each([
    ["credential_changed", "Account changed", "Configure"],
    ["credential_unavailable", "Account unavailable", "Reconnect"],
  ] as const)("keeps %s as a closed observation with an explicit action", (status, label, actionLabel) => {
    selectedCodex(status);
    expect(text(tree())).toContain(label);
    expect(text(tree())).not.toContain("Connected");
    expect(action(actionLabel)).toBeDefined();
    expect(action("Disconnect")).toBeDefined();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.signIn).not.toHaveBeenCalled();
  });

  it("does not turn an in-progress refresh observation into readiness or a client refresh", () => {
    selectedCodex();
    Object.assign(f.snapshot.data!.connections[0]!, { health: { ...selectedHealth(), refresh: "in_progress" } });
    expect(text(tree())).toContain("Connection expired");
    expect(text(tree())).not.toContain("Connected");
    expect(action("Reconnect")).toBeDefined();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.signIn).not.toHaveBeenCalled();
  });

  it.each(["agent_credential_conflict", "agent_connection_conflict"])("retains the new import after %s and retries only on an explicit click", async code => {
    selectedCodex();
    f.request.mockRejectedValueOnce(Object.assign(new Error("untrusted conflict detail"), { code, status: 409 }));
    f.snapshot.refresh.mockImplementationOnce(async () => {
      f.snapshot.data!.connections[0]!.revision = 14;
      f.snapshot.data!.credentials.push({ ...credential("codex-chatgpt"), revision: 8 });
    });
    // Add account also must preserve a completed import on selection failure.
    action("Add account").props.onClick!();
    submit().props.onClick!();
    await vi.waitFor(() => expect(f.snapshot.refresh).toHaveBeenCalledOnce());
    expect(f.error).toHaveBeenCalledExactlyOnceWith("Your saved accounts changed. Review the refreshed list, then connect again.");
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.signIn).toHaveBeenCalledOnce();
    expect(dialog().props.open).toBe(true);
    expect(text(dialog().props.children)).toContain("New account");
    expect(submit().props.disabled).toBe(false);
    f.error.mockClear();
    submit().props.onClick!();
    await connected();
    expect(f.signIn).toHaveBeenCalledOnce();
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.request.mock.calls[1]?.[2]).toEqual(expect.objectContaining({ body: expect.objectContaining({
      expectedRevision: 14, credentialId: f.createdId, credentialRevision: 8,
    }) }));
  });

  it.each(["owner-retired", "owner-a-b-a", "hidden"])("does not select or publish an import after %s", async state => {
    selectedCodex();
    let resolve!: (value: CloudProviderCredential) => void;
    f.signIn.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    action("Add account").props.onClick!();
    submit().props.onClick!();
    expect(f.signIn).toHaveBeenCalledOnce();
    if (state === "owner-retired") f.current = false;
    if (state === "owner-a-b-a") f.epoch += 2;
    if (state === "hidden") f.active = false;
    tree();
    resolve(credential("codex-chatgpt"));
    await vi.waitFor(() => expect(f.signIn.mock.settledResults[0]?.type).toBe("fulfilled"));
    expect(f.request).not.toHaveBeenCalled();
    expect(f.snapshot.refresh).not.toHaveBeenCalled();
    expect(f.success).not.toHaveBeenCalled();
    expect(f.error).not.toHaveBeenCalled();
  });

  it("does not publish a late native device code after owner A to B to A", async () => {
    selectedCodex();
    let resolve!: (value: CloudProviderCredential) => void;
    f.signIn.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    action("Add account").props.onClick!();
    submit().props.onClick!();
    f.epoch += 2;
    tree();
    f.signIn.mock.calls[0]![2]({ attemptId: f.createdId, organizationId: f.organizationId, provider: "codex", state: "connecting",
      deviceCode: { verificationUrl: "https://auth.openai.com/codex/device", userCode: "RETIRED-CODE" } });
    expect(text(dialog().props.children)).not.toContain("RETIRED-CODE");
    resolve(credential("codex-chatgpt"));
    await vi.waitFor(() => expect(f.signIn.mock.settledResults[0]?.type).toBe("fulfilled"));
    expect(f.request).not.toHaveBeenCalled();
  });

  it("does not recreate or select an imported account absent from refreshed metadata", async () => {
    selectedCodex();
    f.request.mockRejectedValueOnce(Object.assign(new Error("agent_connection_conflict"), { code: "agent_connection_conflict" }));
    action("Add account").props.onClick!();
    submit().props.onClick!();
    await vi.waitFor(() => expect(submit().props.disabled).toBe(false));
    expect(text(dialog().props.children)).toContain("New account");
    f.error.mockClear();
    submit().props.onClick!();
    await vi.waitFor(() => expect(f.error).toHaveBeenCalledOnce());
    expect(f.error).toHaveBeenCalledWith("This saved account is unavailable. Refresh accounts and choose again.");
    expect(f.signIn).toHaveBeenCalledOnce();
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.success).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"])("does not publish a late selection %s after the owner changes", async outcome => {
    let resolve!: (value: unknown) => void, reject!: (error: unknown) => void;
    f.request.mockImplementationOnce(() => new Promise((done, fail) => { resolve = done; reject = fail; }));
    action("Configure").props.onClick!();
    submit().props.onClick!();
    f.epoch += 2;
    tree();
    if (outcome === "resolve") resolve({ revision: 13 });
    else reject(Object.assign(new Error("agent_credential_conflict"), { code: "agent_credential_conflict" }));
    await vi.waitFor(() => expect(submit().props.children).toBe("Connect"));
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.success).not.toHaveBeenCalled();
    expect(f.error).not.toHaveBeenCalled();
    expect(f.snapshot.refresh).not.toHaveBeenCalled();
  });
});

describe("one-step organization provider connection", () => {
  it("shows the approved storage copy and Connect without model controls", () => {
    action("Configure").props.onClick!();
    const form = dialog();
    expect(form.props.open).toBe(true);
    expect(elements(form.props.children).filter(element => element.type === "p").map(element => text(element.props.children)))
      .toContain("Stored encrypted for your cloud sessions in this organization until you disconnect.");
    expect(text(form.props.children)).not.toMatch(/Allow all models|Allowed models|Includes future models/);
    expect(elements(form.props.children).some(element => element.type === Checkbox)).toBe(false);
    expect(submit().props.children).toBe("Connect");
  });

  it.each([false, undefined])("reconnects a legacy allModels=%s account with every supported model", async allModels => {
    f.snapshot.data!.connections[0]!.allModels = allModels;
    action("Configure").props.onClick!();
    expect(submit().props.disabled).toBe(false);
    submit().props.onClick!();
    await connected();
    expect(f.request).toHaveBeenCalledExactlyOnceWith(
      `/v1/organizations/${f.organizationId}/agent-connections/claude`, expect.anything(),
      expect.objectContaining({ method: "PUT", body: {
        expectedRevision: 12, credentialId: f.savedId, credentialRevision: 7,
        models: ["supported-first", "supported-second"], allModels: true, consent: "zeros-managed",
      } }),
    );
    expect(f.signIn).not.toHaveBeenCalled();
  });

  it("saves and connects a new API credential without a model-selection step", async () => {
    action("Add account").props.onClick!();
    dialog().props.onMethodChange!("apiKey");
    expect(submit().props.disabled).toBe(true);
    input("Account name", " New API account ");
    input("Cloud API key", " synthetic-test-token ");
    submit().props.onClick!();
    await connected();
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.request.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ method: "PUT", body: expect.objectContaining({
      displayName: "New API account", organizationId: f.organizationId, expectedRevision: 0,
      material: { kind: "claude-api-key", apiKey: "synthetic-test-token" },
    }) }));
    expectSelection();
  });

  it.each(["codex", "cursor"] as const)("connects a new %s sign-in with all models and the exact organization", async provider => {
    f.provider = provider;
    f.snapshot.data!.connections = [{ provider, revision: 12, credentialId: null, models: [], connected: false }];
    f.signIn.mockResolvedValue(credential(provider === "codex" ? "codex-chatgpt" : "cursor-account"));
    action("Connect").props.onClick!();
    submit().props.onClick!();
    await connected();
    expect(f.signIn).toHaveBeenCalledExactlyOnceWith({ organizationId: f.organizationId, provider,
      displayName: provider === "codex" ? "Codex account" : "Cursor account" }, expect.any(AbortSignal), expect.any(Function));
    expect(f.request).toHaveBeenCalledOnce();
    expectSelection();
  });

  it("shows Connecting… and keeps a held selection single-flight", async () => {
    let release!: (value: unknown) => void;
    f.request.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    action("Configure").props.onClick!();
    const connect = submit().props.onClick!;
    connect();
    expect(submit().props.children).toBe("Connecting…");
    expect(submit().props.disabled).toBe(true);
    connect();
    expect(f.request).toHaveBeenCalledOnce();
    release({ revision: 13 });
    await connected();
  });

  it("explains a busy credential update and keeps the connection ready to retry", async () => {
    f.request.mockRejectedValueOnce(Object.assign(new Error("cloud_agent_credential_busy"), {
      code: "cloud_agent_credential_busy", status: 503,
    }));
    action("Configure").props.onClick!();
    submit().props.onClick!();
    await vi.waitFor(() => expect(f.error).toHaveBeenCalledOnce());
    expect(f.error).toHaveBeenCalledWith("Your cloud connection is being updated. Try again in a moment.");
    expect(dialog().props.open).toBe(true);
    expect(submit().props.disabled).toBe(false);
    expect(f.success).not.toHaveBeenCalled();
    f.error.mockClear();
    submit().props.onClick!();
    await connected();
  });

  it.each(["hidden", "removal-pending", "retired-owner"])("keeps a %s dialog from submitting", async state => {
    action("Configure").props.onClick!();
    if (state === "hidden") f.active = false;
    if (state === "removal-pending") f.pending = true;
    if (state === "retired-owner") f.current = false;
    submit().props.onClick!();
    await Promise.resolve();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.signIn).not.toHaveBeenCalled();
  });
});

describe("cloud runtime version", () => {
  it.each(["claude", "codex", "cursor"])("shows the pinned cloud %s runtime beside the Cloud title", provider => {
    f.provider = provider;
    const group = elements(tree()).find(element => element.type === SettingsGroup)!;
    const badge = elements((group.props as { title?: ReactNode }).title).find(element => element.type === InstalledVersion)!;
    expect((badge.props as { version?: string }).version).toBe(CLOUD_AGENT_RUNTIME_VERSIONS[provider]);
  });
});

describe("simpler cloud sign-in", () => {
  const code = { verificationUrl: "https://auth.openai.com/codex/device" as const, userCode: "ABCD-1234" };
  const writeText = vi.fn(async (_value: string) => {});
  beforeEach(() => {
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.mocked(shellOpenUrl).mockResolvedValue();
    f.hasSecret.mockReset().mockResolvedValue(false);
    f.native.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());
  function newCodex(): (status: Parameters<Parameters<typeof connectCloudProviderSignIn>[2]>[0]) => void {
    f.provider = "codex";
    f.snapshot.data!.credentials = [{ ...credential("codex-chatgpt"), id: f.savedId, displayName: "Codex account" }];
    f.snapshot.data!.connections = [{ provider: "codex", revision: 12, credentialId: null, models: [], connected: false }];
    f.signIn.mockImplementationOnce(() => new Promise(() => {}));
    action("Add account").props.onClick!();
    submit().props.onClick!();
    return f.signIn.mock.calls[0]![2];
  }
  const buttons = () => elements(dialog().props.children).filter(element => element.type === Button);
  const button = (label: string) => buttons().find(element => text(element.props.children) === label);

  it("asks Codex for no name, defaults a distinct one and shows device-code help only with the code", () => {
    const publish = newCodex();
    expect(elements(dialog().props.children).some(element => element.props["aria-label"] === "Account name")).toBe(false);
    expect(f.signIn.mock.calls[0]![0]).toEqual({ organizationId: f.organizationId, provider: "codex", displayName: "Codex account 2" });
    expect(text(dialog().props.children)).not.toContain("Device codes off?");
    publish({ attemptId: f.createdId, organizationId: f.organizationId, provider: "codex", state: "connecting", deviceCode: code });
    expect(text(dialog().props.children)).toContain("Device codes off?");
    expect(elements(dialog().props.children).some(element => (element.props as { value?: string }).value === code.userCode)).toBe(true);
    expect(button("Copy code") ?? button("Open verification page")).toBeUndefined();
    button("Copy code and open ChatGPT")!.props.onClick!();
    expect(writeText).toHaveBeenCalledWith(code.userCode);
    expect(shellOpenUrl).toHaveBeenCalledWith(code.verificationUrl);
  });

  it("opens the documented device-code settings for Personal and Business plans", () => {
    const publish = newCodex();
    publish({ attemptId: f.createdId, organizationId: f.organizationId, provider: "codex", state: "failed",
      error: "Could not complete the provider sign-in. Try again." });
    button("Personal plan")!.props.onClick!();
    button("Business plan")!.props.onClick!();
    expect(vi.mocked(shellOpenUrl).mock.calls).toEqual([[CHATGPT_DEVICE_CODE_SETTINGS.personal], [CHATGPT_DEVICE_CODE_SETTINGS.business]]);
    expect(CHATGPT_DEVICE_CODE_SETTINGS).toEqual({
      personal: "https://learn.chatgpt.com/docs/auth#preferred-device-code-authentication-beta",
      business: "https://chatgpt.com/admin/permissions",
    });
  });

  it("offers a copy action for the Claude setup-token command", () => {
    action("Add account").props.onClick!();
    const command = elements(dialog().props.children).find(element => (element.props as { value?: string }).value === "claude setup-token")!;
    const rendered = (command.type as (props: unknown) => ReactElement)(command.props);
    const copy = elements(rendered).find(element => element.type === IconButton) as Element;
    expect((copy.props as { label?: string }).label).toBe("Copy command");
    copy.props.onClick!();
    expect(writeText).toHaveBeenCalledWith("claude setup-token");
  });

  it("hides the Mac key option when this Mac has no saved key", async () => {
    action("Add account").props.onClick!();
    dialog().props.onMethodChange!("apiKey");
    await vi.waitFor(() => expect(f.hasSecret).toHaveBeenLastCalledWith("anthropic-api-key"));
    await Promise.resolve();
    expect(elements(dialog().props.children).some(element => element.type === Checkbox)).toBe(false);
  });

  it("sends the key saved on this Mac through main only after it is chosen", async () => {
    f.hasSecret.mockResolvedValue(true);
    f.native.mockResolvedValue(credential());
    action("Add account").props.onClick!();
    dialog().props.onMethodChange!("apiKey");
    const option = await vi.waitFor(() => {
      const found = elements(dialog().props.children).find(element => element.type === Checkbox);
      expect(found).toBeDefined();
      return found as ReactElement<{ checked: boolean; onChange: () => void }>;
    });
    expect(option.props.checked).toBe(false);
    expect(submit().props.disabled).toBe(true);
    option.props.onChange();
    expect(elements(dialog().props.children).some(element => element.props["aria-label"] === "Cloud API key")).toBe(false);
    expect(submit().props.disabled).toBe(false);
    submit().props.onClick!();
    await connected();
    expect(f.native).toHaveBeenCalledExactlyOnceWith("cloud_provider_import_mac_key", {
      organizationId: f.organizationId, provider: "claude", credentialId: expect.any(String),
      operationId: expect.any(String), displayName: "Claude Code API",
    });
    expect(f.request.mock.calls.some(([path]) => path.startsWith("/v1/cloud-agent-credentials/"))).toBe(false);
    expectSelection();
  });
});
