// Fake native/provider transports around the production connection UI and
// session send actions. No real account or model requests.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  BrowserSubscriptionProvider,
  ProviderSubscriptionStatus,
} from "@zeros/protocol/provider-auth";
import { QueueFixture } from "./queue-fixture";
import { subscriptionChatId } from "./subscription-chat-id";
import { CloudAgentConnection } from "../features/settings/cloud-provider-connections";
import { cloudOrganizationConnectionsCache } from "../features/settings/cloud-provider-connection";
import { settingsOwnerKey } from "../features/settings/settings-scope";
import type { ProviderInventory } from "@zeros/protocol/codex-providers";
import { ProvidersPanel } from "../features/settings/providers-panel";
import { CursorTeamSelect } from "../features/settings/cursor-team-select";
import {
  requestProviderSettings,
  subscribeProviderSettingsTab,
} from "../features/settings/settings-navigation";
import { getProviderPrefs, setProviderPrefs } from "../features/settings/provider-prefs";
import { rememberConnectionMethod } from "../features/settings/connection-methods";
import { AuthenticationNotice } from "../features/agent/authentication-notice";
import {
  useAgentSessions,
  useChatSession,
} from "../features/agent/sessions-hooks";
import { AgentSessionsProvider } from "../features/agent/sessions-provider";
import { BLANK, useSessionsStore } from "../features/agent/sessions-store";
import {
  lastUserPrompt,
  authenticationTurnState,
  latestAuthenticationRecoveryTurn,
} from "../features/agent/auth-prompt-recovery";
import { groupMessagesIntoTurns } from "../features/agent/turn-grouping";
import { invalidateAgentsCache, loadAgents, refreshAgents } from "../features/agent/agents-cache";
import { registerAgentPreferencesFlush } from "../platform/agent-preferences";
import { BridgeProvider } from "../platform/bridge/use-bridge";
import { RuntimeClient } from "../platform/bridge/ws-client";
import type {
  BridgeMessage,
  BridgeRegistryAgent,
} from "../platform/bridge/messages";
import { createMessage } from "../platform/bridge/messages";
import type { AgentTextMessage } from "../features/agent/use-agent-session";
import { Button } from "../shared/ui";
import { TooltipProvider } from "../shared/ui/primitives/tooltip";
import { providerQuotaCache } from "../state/read-caches";
import { providerAuthChanged } from "../platform/provider-auth-state";
import { useWorkspaceStore } from "../state/workspace-store";

const ids = ["claude", "codex", "cursor"] as const;
const params = new URLSearchParams(location.search);
const chatIdFor = (provider: string) => subscriptionChatId(provider, params);
// Each navigation supplies a new fake engine; revalidate any registry snapshot
// persisted by the preceding fixture rather than reusing its credentials.
invalidateAgentsCache();
const cloudProvider = ids.find((id) => id === params.get("cloudProvider"));
const cloudUserId = "00000000-0000-4000-a000-000000000001";
const cloudOrganizationId = "00000000-0000-4000-a000-000000000002";
if (cloudProvider) {
  cloudOrganizationConnectionsCache.setData(settingsOwnerKey(cloudUserId, cloudOrganizationId), {
    credentials: [], connections: [],
  });
}
const queueFixture = ids.find((id) => id === params.get("queue"));
const queueTurns = new Map<string, (reason: "cancelled" | "end_turn") => void>();
const queueSteers = new Map<string, (outcome: string) => void>();
const queuePrompts: string[] = [];
const queueReplayRequests: boolean[] = [];
let queueBackgroundActive = false;
let queueProviderRestartRequired = false;
if (queueFixture) Object.assign(window, {
  __queueReplayRequests: queueReplayRequests,
  __queueRequireProviderRestart: () => { queueProviderRestartRequired = true; },
});
const queueBridgeListeners = new Map<string, Set<(message: BridgeMessage) => void>>();
const usageFixture = ids.find((id) => id === params.get("usage"));
const apiKeyFixture = ids.find((id) => id === params.get("apiKey"));
let keyPresenceRead = params.get("keyRead");
const pendingKeyReads = new Set<() => void>();
if (apiKeyFixture) {
  setProviderPrefs(apiKeyFixture, { authMethod: "apiKey" });
  rememberConnectionMethod(apiKeyFixture, "apiKey");
  Object.assign(window, {
    __keyPresence: {
      reads: () => counts.keyReads,
      pending: () => pendingKeyReads.size,
      setMode(mode: "hold" | "error" | null) {
        keyPresenceRead = mode;
        providerAuthChanged();
      },
      release() {
        for (const resolve of pendingKeyReads) resolve();
        pendingKeyReads.clear();
      },
      resume() {
        keyPresenceRead = null;
        for (const resolve of pendingKeyReads) resolve();
        pendingKeyReads.clear();
        providerAuthChanged();
      },
    },
  });
}
const identityFixture = params.has("identity");
const cliIdentities = new Map<string, { state: "connected" | "disconnected"; email?: string }>(
  ids.map(id => [id, { state: "connected", email: "cli@example.test" }]),
);
let holdIdentityReads = false;
const pendingIdentityReads = new Set<() => void>();
let holdUsage = params.has("holdUsage");
// A Cursor Team plan: its teams and the selected one.
const teamFixture = params.has("teams") ? { teamId: 7, selections: [] as Array<{ accountId: unknown; teamId: unknown }> } : null;
Object.assign(window, { teamFixture });
let observedCodexUsage: { percent: number; resetAt: number } | undefined;
const pendingUsage = new Set<() => void>();
const pendingUsageAccounts = new Map<() => void, string | undefined>();
const usageObservation = params.has("observeUsage");
const names = { claude: "Claude Code", codex: "Codex", cursor: "Cursor" };
const accounts = {
  claude: "anthropic-api-key",
  codex: "openai-api-key",
  cursor: "cursor-api-key",
};
useWorkspaceStore.setState({
  chats: ids.map((id) => ({
    id: chatIdFor(id),
    folder: "/fixture/repository",
    agentId: id,
    agentName: names[id],
    model: null,
    effort: "medium",
    permissionMode: "plan",
    title: "Authentication fixture",
    createdAt: 1,
    updatedAt: 1,
  })),
});
const listeners = new Map<string, Set<(payload: unknown) => void>>();
const statuses = new Map<
  BrowserSubscriptionProvider,
  ProviderSubscriptionStatus
>();
const reconnectingAccounts = new Map<BrowserSubscriptionProvider, string>();
const signInFailed = params.has("signInFailed");
if (signInFailed)
  statuses.set("claude", {
    provider: "claude", state: "disconnected", revision: 1, method: "account",
    error: "The provider could not finish subscription sign-in. Try again or check your account access.",
    errorReason: "This account's organization has turned off Claude Code sign-in.",
  });
if (usageFixture || queueFixture) {
  for (const [index, provider] of ids.entries()) {
    const id = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
    setProviderPrefs(provider, { authMethod: "cli", ...(provider === "cursor" ? { cursorSubscription: true } : {}) });
    rememberConnectionMethod(provider, "account");
    statuses.set(provider, {
      provider, state: "connected", revision: 1, method: "account", email: "user@example.test", plan: "Pro", activeAccountId: id,
      accounts: [
        { id, email: "user@example.test", plan: "Pro", state: "connected" },
        ...(usageObservation ? [{
          id: `00000000-0000-4000-8000-${String(index + 101).padStart(12, "0")}`,
          email: "second@example.test", plan: "Pro", state: "connected" as const,
        }] : []),
      ],
    });
  }
}
const secrets = new Map<string, string>();
const rows = new Map<string, AgentTextMessage[]>();
const counts = {
  browser: 0,
  keyReads: 0,
  registryReads: 0,
  reads: 0,
  usageReads: 0,
  code: 0,
  prompts: 0,
  terminals: 0,
  lastTerminalInput: "",
  terminalWrites: 0,
  replayedHistory: false,
  dispatchedAccount: "",
  terminalLoginProvider: "",
  selectedAccount: "",
  closed: 0,
  resumed: 0,
  newTurn: false,
  includedContext: false,
  newMessage: "",
  savedDuringReconnection: false,
};
let initialTurnId: string | null = null;
let staleCredentialHint = false;
const showCounts = () => {
  const el = document.getElementById("counts");
  if (el) el.textContent = JSON.stringify(counts);
};
const publish = (status: ProviderSubscriptionStatus) => {
  statuses.set(status.provider, status);
  for (const listener of listeners.get("provider-subscription-status") ?? [])
    listener(status);
  providerAuthChanged();
};
const finishAccountLogin = (
  status: ProviderSubscriptionStatus,
): ProviderSubscriptionStatus => {
  const reconnectId = reconnectingAccounts.get(status.provider);
  reconnectingAccounts.delete(status.provider);
  const existing = status.accounts?.find(account => account.id === reconnectId);
  const id = existing?.id ?? crypto.randomUUID();
  const email =
    existing?.email ?? ((status.accounts?.length ?? 0) === 0
      ? "user@example.test"
      : "second@example.test");
  return {
    ...status,
    state: "connected",
    email,
    plan: "Pro",
    error: undefined,
    activeAccountId: id,
    accounts: existing ? status.accounts!.map(account => account.id === id ? { ...account, state: "connected" as const } : account) : [
      ...(status.accounts ?? []),
      { id, state: "connected", email, plan: "Pro" },
    ],
  };
};
const registry = (): BridgeRegistryAgent[] =>
  ids.map((id) => ({
    id,
    name: names[id],
    version: "fixture",
    ...(params.has("versions") ? { installedVersion: { claude: "2.1.341", codex: "0.175.0", cursor: "1.5.6" }[id] } : {}),
    description: "",
    installed: true,
    authBinary: id,
    ...(apiKeyFixture === id && getProviderPrefs(id).authMethod === "apiKey"
      ? {
          apiKeySource: secrets.has(accounts[id])
            ? "saved" as const
            : params.get("keySource") === "none"
              ? "none" as const
              : "environment" as const,
        }
      : {}),
    ...(id === "claude" && getProviderPrefs(id).bedrock ? { bedrockRegion: getProviderPrefs(id).awsRegion || "us-east-1" } : {}),
    ...(id === "claude" && getProviderPrefs(id).vertex ? { vertexRegion: getProviderPrefs(id).vertexRegion || "global" } : {}),
    authenticated:
      (id === "claude" && (getProviderPrefs(id).bedrock || getProviderPrefs(id).vertex) === true) || staleCredentialHint ||
      (getProviderPrefs(id).authMethod === "apiKey"
        ? secrets.has(accounts[id]) ||
          (apiKeyFixture === id && params.get("keySource") !== "none")
        : statuses.get(id)?.state === "connected"),
  }));
window.__ZEROS_NATIVE__ = {
  async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    if (command === "keychain_get")
      return (secrets.get(args?.account as string) ?? null) as T;
    if (command === "keychain_has") {
      counts.keyReads++;
      showCounts();
      const present = secrets.has(args?.account as string);
      if (keyPresenceRead === "error")
        throw new Error("Fixture storage unavailable");
      if (keyPresenceRead === "hold")
        await new Promise<void>(resolve => pendingKeyReads.add(resolve));
      return present as T;
    }
    if (command === "keychain_set") {
      secrets.set(args?.account as string, args?.value as string);
      return undefined as T;
    }
    if (command === "keychain_delete") {
      secrets.delete(args?.account as string);
      return undefined as T;
    }
    if (command !== "provider_subscription") return undefined as T;
    const provider = args?.provider as BrowserSubscriptionProvider;
    const status = statuses.get(provider) ?? {
      provider,
      state: "disconnected",
      revision: 1,
    };
    let result: ProviderSubscriptionStatus = status;
    if (args?.action === "select-team" && teamFixture) {
      teamFixture.selections.push({ accountId: args.accountId, teamId: args.teamId });
      teamFixture.teamId = args.teamId as number;
      return { teamId: args.teamId } as T;
    }
    if (args?.action === "usage") {
      counts.usageReads++;
      showCounts();
      if (holdUsage) await new Promise<void>((resolve) => {
        const release = () => {
          pendingUsage.delete(release);
          pendingUsageAccounts.delete(release);
          resolve();
        };
        pendingUsage.add(release);
        pendingUsageAccounts.set(release, args.accountId as string | undefined);
      });
      return {
        provider,
        method: args.method,
        identity: JSON.stringify([
          status.email ?? null,
          status.organization ?? null,
        ]),
        ...(args.accountId ? { accountId: args.accountId } : {}),
        plan: "Pro",
        ...(provider === "claude" ? { organization: "Example team" } : {}),
        ...(provider === "cursor" && teamFixture ? {
          organization: teamFixture.teamId === 7 ? "Design" : "Platform",
          teams: [{ id: 7, name: "Design" }, { id: 9, name: "Platform" }], teamId: teamFixture.teamId,
        } : {}),
        windows: (provider === "cursor" ? ["cursor", "third-party"] : ["five-hour", "weekly"]).map((id, index) => ({
          id,
          usedPercent: provider === "codex" && index === 0 && observedCodexUsage
            ? observedCodexUsage.percent
            : (status.email === "second@example.test" ? 70 : 20) + index * 10,
          resetsAt: provider === "codex" && index === 0 && observedCodexUsage
            ? observedCodexUsage.resetAt
            : Date.now() + (index === 0 && provider !== "cursor" ? 5 : 48) * 3_600_000,
        })),
        fetchedAt: Date.now(),
      } as T;
    }
    if (args?.action === "status") {
      counts.reads++;
      if (identityFixture) {
        result = {
          ...status,
          ...(status.method === "cli" ? cliIdentities.get(provider) : {}),
          revision: status.revision + 1,
        };
        statuses.set(provider, result);
        showCounts();
        if (holdIdentityReads) await new Promise<void>(resolve => {
          const release = () => { pendingIdentityReads.delete(release); resolve(); };
          pendingIdentityReads.add(release);
        });
      }
    }
    if (args?.action === "connect") {
      if (typeof args.accountId === "string") reconnectingAccounts.set(provider, args.accountId);
      else reconnectingAccounts.delete(provider);
      counts.browser++;
      result = {
        ...status,
        provider,
        state: "connecting",
        revision: status.revision + 1,
        attemptId: crypto.randomUUID(),
        canSubmitCode: provider === "claude",
      };
      publish(result);
    }
    if (args?.action === "cancel") {
      result = {
        ...status,
        state:
          status.accounts?.find((a) => a.id === status.activeAccountId)
            ?.state ?? "disconnected",
        canSubmitCode: false,
        error: "Sign-in canceled.",
        revision: status.revision + 1,
      };
      publish(result);
    }
    if (args?.action === "select-method") {
      const saved = status.accounts?.find(account => account.id === status.activeAccountId);
      result = {
        ...status,
        ...(identityFixture && args.method === "cli" ? cliIdentities.get(provider) : {}),
        ...(identityFixture && args.method === "account" && saved
          ? { state: saved.state, email: saved.email, plan: saved.plan } : {}),
        method: args.method as ProviderSubscriptionStatus["method"],
        revision: status.revision + 1,
      };
      publish(result);
    }
    if (args?.action === "select-account") {
      const account = status.accounts?.find((a) => a.id === args.accountId);
      if (!account) throw new Error("Account not found");
      result = {
        ...status,
        state: account.state,
        email: account.email,
        plan: account.plan,
        activeAccountId: account.id,
        revision: status.revision + 1,
        error: undefined,
      };
      counts.selectedAccount = account.id;
      publish(result);
    }
    if (args?.action === "remove-account") {
      result = {
        ...status,
        accounts: status.accounts?.filter((a) => a.id !== args.accountId),
        activeAccountId: undefined,
        state: "disconnected",
        revision: status.revision + 1,
      };
      publish(result);
    }
    if (args?.action === "submit-code") {
      counts.code++;
      result = {
        ...status,
        state: "connected",
        email: "user@example.test",
        revision: status.revision + 1,
        canSubmitCode: false,
      };
      result = finishAccountLogin(result);
      publish(result);
    }
    showCounts();
    return result as T;
  },
  on<T>(name: string, listener: (value: T) => void) {
    const handlers = listeners.get(name) ?? new Set();
    listeners.set(name, handlers);
    handlers.add(listener as (value: unknown) => void);
    return () => {
      handlers.delete(listener as (value: unknown) => void);
    };
  },
};
if (identityFixture) Object.assign(window, {
  __providerIdentity: {
    setCli(provider: string, state: "connected" | "disconnected", email?: string) {
      // Changing an external CLI has no native event. The visible UI must probe.
      cliIdentities.set(provider, { state, email });
    },
    hold: () => { holdIdentityReads = true; },
    pending: () => pendingIdentityReads.size,
    release: () => {
      holdIdentityReads = false;
      for (const release of pendingIdentityReads) release();
    },
    counts: () => ({ ...counts }),
  },
});
if (usageFixture && usageObservation) {
  const accountId = (slot: "a" | "b") => {
    const id = statuses.get(usageFixture)?.accounts?.[slot === "a" ? 0 : 1]?.id;
    if (!id) throw new Error("Missing fixture account");
    return id;
  };
  Object.assign(window, {
    __providerUsageObservation: {
      reads: () => counts.usageReads,
      statusReads: () => counts.reads,
      registryReads: () => counts.registryReads,
      hold: () => { holdUsage = true; },
      setUsage: (percent: number, resetInMs: number) => {
        observedCodexUsage = { percent, resetAt: Date.now() + resetInMs };
      },
      publishQuota: (slot: "a" | "b", percent: number) => {
        const id = accountId(slot);
        const account = statuses.get(usageFixture)?.accounts?.find(row => row.id === id);
        providerQuotaCache.setData(usageFixture, {
          providerId: usageFixture,
          fetchedAt: Date.now(),
          settingsUsageOwner: { method: "account", accountId: id, identity: JSON.stringify([account?.email ?? null, account?.organization ?? null]) },
          primary: { usedPercent: percent, windowDurationMinutes: 300, resetsAt: Date.now() + 90_000 },
        });
      },
      release: (slot: "a" | "b") => {
        for (const release of pendingUsage)
          if (pendingUsageAccounts.get(release) === accountId(slot)) release();
      },
      pending: (slot: "a" | "b") =>
        [...pendingUsageAccounts.values()].filter((id) => id === accountId(slot)).length,
      select: (slot: "a" | "b") => window.__ZEROS_NATIVE__!.invoke("provider_subscription", {
        provider: usageFixture, action: "select-account", accountId: accountId(slot),
      }),
    },
  });
}
registerAgentPreferencesFlush(async () => {});
Object.defineProperty(RuntimeClient.prototype, "status", {
  get: () => "connected",
});
RuntimeClient.prototype.connect = () => Promise.resolve();
if (queueFixture) RuntimeClient.prototype.on = function (type, handler) {
  const handlers = queueBridgeListeners.get(type) ?? new Set();
  queueBridgeListeners.set(type, handlers);
  handlers.add(handler);
  return () => { handlers.delete(handler); };
};
RuntimeClient.prototype.send = (message) => {
  if (queueFixture && message.type === "AGENT_CANCEL" && message.sessionId) queueTurns.get(message.sessionId)?.("cancelled");
  if (message.type === "PTY_WRITE") {
    counts.lastTerminalInput = (message as { data: string }).data;
    counts.terminalWrites++;
    showCounts();
  }
};
const executionAccounts = new Map<string, string>();
RuntimeClient.prototype.request = async function <
  T extends BridgeMessage = BridgeMessage,
>(
  message: Partial<BridgeMessage> & { type: string },
  options?: Parameters<RuntimeClient["request"]>[1],
): Promise<T> {
  const request = message as unknown as {
    type: string;
    loginProvider?: string;
    agentId: BrowserSubscriptionProvider;
    sessionId: string;
    userMessageId: string;
    prompt: { type: string; text: string }[];
    op: string;
    params: Record<string, unknown>;
  };
  if (queueFixture && request.type === "AGENT_PROMPT") {
    if (queueProviderRestartRequired && queueBackgroundActive &&
        (!("localBackgroundOverride" in message) || message.localBackgroundOverride !== true)) {
      return createMessage({
        type: "AGENT_PROMPT_FAILED", source: "engine", agentId: request.agentId,
        requestId: message.id ?? "fixture-prompt", sessionId: request.sessionId,
        executionId: request.sessionId, error: "Changing provider settings must wait for background work to finish.",
        localPromptDeferred: "background-restart",
      }) as unknown as T;
    }
    // A resumed fresh thread can prepend history before the user's text.
    queuePrompts.push(request.prompt.at(-1)?.text ?? "");
    queueReplayRequests.push(request.prompt.some((block) =>
      block.type === "text" && block.text.startsWith("<previous_conversation>"),
    ));
    window.dispatchEvent(new Event("queue-fixture-change"));
    return new Promise<T>((resolve) => queueTurns.set(request.sessionId, (stopReason) => {
      queueTurns.delete(request.sessionId);
      resolve(createMessage({
        type: "AGENT_PROMPT_COMPLETE", source: "engine", agentId: request.agentId,
        requestId: message.id ?? "fixture-prompt", sessionId: request.sessionId,
        executionId: request.sessionId, stopReason, response: { stopReason },
      }) as unknown as T);
    }));
  }
  if (queueFixture && request.type === "AGENT_STEER") {
    // Navigation can leave the last Codex receipt in the queue journal. Like
    // the engine, answer a lookup without asking for another delivery.
    const steer = message as Partial<Extract<BridgeMessage, { type: "AGENT_STEER" }>>;
    const receipt = `fixture:steer:${request.sessionId}:${steer.attemptId}`;
    if (steer.receiptOnly) {
      const outcome = sessionStorage.getItem(receipt) ?? "queued";
      return { type: "AGENT_STEERED", sessionId: request.sessionId, outcome } as unknown as T;
    }
    return new Promise<T>((resolve, reject) => {
      const timeoutMs = typeof options === "number" ? options : options?.timeoutMs ?? 5_000;
      const timer = timeoutMs > 0
        ? window.setTimeout(() => reject(new Error("Request timeout: AGENT_STEER")), timeoutMs)
        : undefined;
      queueSteers.set(request.sessionId, (outcome) => {
        window.clearTimeout(timer);
        queueSteers.delete(request.sessionId);
        if (request.agentId === "codex" && steer.attemptId) sessionStorage.setItem(receipt, outcome);
        resolve({ type: "AGENT_STEERED", sessionId: request.sessionId, outcome } as unknown as T);
      });
    });
  }
  if (request.type === "AGENT_LIST_AGENTS") {
    counts.registryReads++;
    showCounts();
    return { type: "AGENT_AGENTS_LIST", agents: registry() } as unknown as T;
  }
  if (request.type === "AGENT_INIT_AGENT")
    return { type: "AGENT_AGENT_INITIALIZED", agentId: request.agentId,
      initialize: { protocolVersion: 1, agentCapabilities: { steering: true } } } as unknown as T;
  if (request.type === "AGENT_VALIDATE_KEY")
    return { type: "AGENT_KEY_VALIDATED", ok: true } as unknown as T;
  if (request.type === "RESOLVE_AGENT_BINARY")
    return {
      type: "AGENT_BINARY_RESOLVED",
      path: "/usr/bin/true",
    } as unknown as T;
  if (request.type === "PTY_CREATE") {
    counts.terminals++;
    counts.terminalLoginProvider = request.loginProvider ?? "";
    showCounts();
    return {
      type: "PTY_CREATED",
      sessionId: "fixture-terminal",
    } as unknown as T;
  }
  if (
    request.type === "AGENT_NEW_SESSION" ||
    request.type === "AGENT_LOAD_SESSION"
  ) {
    counts.savedDuringReconnection = (
      rows.get(chatIdFor(request.agentId)) ?? []
    ).some((message) => message.id === initialTurnId);
    showCounts();
  }
  if (request.type === "AGENT_NEW_SESSION") {
    executionAccounts.set(
      `execution-${request.agentId}`,
      statuses.get(request.agentId)?.activeAccountId ?? "",
    );
    return {
      type: "AGENT_SESSION_CREATED",
      agentId: request.agentId,
      initialize: { protocolVersion: 1, agentCapabilities: queueFixture ? { steering: true } : {} },
      session: {
        sessionId: `execution-${request.agentId}`,
        executionId: `execution-${request.agentId}`,
      },
    } as unknown as T;
  }
  if (request.type === "AGENT_CLOSE_SESSION") {
    counts.closed++;
    showCounts();
    return { type: "AGENT_SESSION_CLOSED" } as unknown as T;
  }
  if (request.type === "AGENT_LOAD_SESSION") {
    counts.resumed++;
    executionAccounts.set(
      `resumed-${request.agentId}`,
      statuses.get(request.agentId)?.activeAccountId ?? "",
    );
    showCounts();
    return {
      type: "AGENT_SESSION_LOADED",
      agentId: request.agentId,
      sessionId: `resumed-${request.agentId}`,
      executionId: `resumed-${request.agentId}`,
      response: {
        resumedFresh: true,
        sessionId: `resumed-${request.agentId}`,
        executionId: `resumed-${request.agentId}`,
        providerBinding: {
          version: 1,
          providerId: request.agentId,
          kind: "native",
          resumeId: "fixture-conversation",
        },
      },
    } as unknown as T;
  }
  if (request.type === "AGENT_PROMPT") {
    const selected = statuses.get(request.agentId)?.activeAccountId ?? "";
    if (
      executionAccounts.has(request.sessionId) &&
      executionAccounts.get(request.sessionId) !== selected
    ) {
      return {
        type: "AGENT_PROMPT_FAILED",
        sessionId: request.sessionId,
        agentId: request.agentId,
        error: "Account changed",
        failure: {
          kind: "session-expired",
          stage: "prompt",
          message: "Account changed",
        },
      } as unknown as T;
    }
    counts.dispatchedAccount = selected;
    counts.replayedHistory = request.prompt.some(
      (block) =>
        block.text.includes("<previous_conversation>") &&
        block.text.includes("Another message"),
    );
    counts.prompts++;
    counts.newTurn = request.userMessageId !== initialTurnId;
    counts.includedContext =
      request.prompt.some(
        (block) => block.text === "Original expanded prompt",
      ) &&
      request.prompt.some(
        (block) => block.text === "Original attachment content",
      );
    counts.newMessage = request.prompt.at(-1)?.text ?? "";
    showCounts();
    if (
      statuses.get(request.agentId)?.state !== "connected" &&
      !secrets.has(accounts[request.agentId])
    )
      return {
        type: "AGENT_PROMPT_FAILED",
        sessionId: request.sessionId,
        agentId: request.agentId,
        error: "Sign in required",
        failure: {
          kind: "auth-required",
          stage: "prompt",
          agentId: request.agentId,
          message: "Sign in required",
        },
      } as unknown as T;
    // A successful fixture send produces actual root output, as a provider
    // would. Connection hints and completion metadata alone do not resolve
    // the historical authentication notice.
    useSessionsStore.getState().applyBridgeUpdate({ sessionId: request.sessionId, update: {
      sessionUpdate: "agent_message_chunk", messageId: `reply-${request.agentId}-${counts.prompts}`,
      phase: "final_answer", content: { type: "text", text: "Continued the original request." },
    } });
    return createMessage({
      type: "AGENT_PROMPT_COMPLETE", source: "engine", agentId: request.agentId,
      requestId: message.id ?? "fixture-prompt", sessionId: request.sessionId,
      executionId: request.sessionId, stopReason: "end_turn",
      response: { stopReason: "end_turn" },
    }) as unknown as T;
  }
  const params = request.params ?? {};
  const chatId = params.chatId as string;
  let result: unknown = {};
  if (request.op === "messages.import") {
    const messages = (params.messages as { payload: string }[]).map(
      (row) => JSON.parse(row.payload) as AgentTextMessage,
    );
    const existing = rows.get(chatId) ?? [];
    for (const message of messages) {
      const index = existing.findIndex((row) => row.id === message.id);
      if (index < 0) existing.push(message);
      else existing[index] = message;
    }
    rows.set(chatId, existing);
    initialTurnId = existing[0]?.id ?? initialTurnId;
    result = { imported: messages.length };
  } else if (request.op === "turns.reset") {
    rows.delete(chatId);
    result = { truncated: 1, resetId: "" };
  } else if (request.op === "messages.truncateFrom") {
    rows.delete(chatId);
    result = { removed: 1 };
  } else if (request.op === "messages.window")
    result = (rows.get(chatId) ?? []).map((m) => ({
      msgId: m.id,
      kind: m.kind,
      payload: JSON.stringify(m),
      createdAt: m.createdAt,
    }));
  else if (request.op === "turns.get") result = null;
  else if (request.op === "workspace.list") result = { workspaces: [] };
  else if (request.op === "providers.codex.manage" && params.op === "list")
    result = { supported: true, providers: [], defaultId: "openai", canChangeDefault: true } satisfies ProviderInventory;
  else if (request.op === "settings.read")
    result = { doc: {}, raw: "", exists: true };
  return { type: "WORKSPACE_RESPONSE", op: request.op, result } as unknown as T;
};

function Harness() {
  const [provider, setProvider] =
    useState<BrowserSubscriptionProvider>(apiKeyFixture ?? usageFixture ?? "claude");
  const [settings, setSettings] = useState(Boolean(apiKeyFixture ?? usageFixture ?? signInFailed));
  const [active, setActive] = useState(true);
  const [readOnly, setReadOnly] = useState(false);
  const [draft, setDraft] = useState("Original message");
  const actions = useAgentSessions();
  const chatId = chatIdFor(provider);
  const session = useChatSession(chatId);
  const prompt = lastUserPrompt(session.messages);
  const turns = groupMessagesIntoTurns(session.messages);
  const recoveredAt = latestAuthenticationRecoveryTurn(turns);
  useEffect(() => subscribeProviderSettingsTab(() => setSettings(true)), []);
  useEffect(() => {
    const provider = apiKeyFixture ?? usageFixture ?? (signInFailed ? "claude" : undefined);
    if (provider) requestProviderSettings(provider);
  }, []);
  useEffect(() => {
    if (!useSessionsStore.getState().sessions[chatId])
      useSessionsStore.getState().setSession(chatId, {
        ...BLANK,
        transcriptState: "resident",
        agentId: provider,
        agentName: names[provider],
        cwd: "/fixture/repository",
        ...(provider === "codex"
          ? {
              executionId: "expired-execution",
              sessionId: "expired-execution",
              providerBinding: {
                version: 1,
                providerId: provider,
                kind: "native",
                resumeId: "fixture-conversation",
              } as const,
            }
          : {}),
      });
    actions.setRetainedChatIds(ids.map(chatIdFor));
    void loadAgents(actions.listAgents);
  }, [actions, chatId, provider]);
  return (
    <main className="bg-bg1 text-fg1 flex min-h-screen flex-col gap-4 p-6">
      <div className="flex flex-wrap gap-2">
        {ids.map((id) => (
          <Button
            key={id}
            onClick={() => {
              setProvider(id);
              setDraft("Original message");
              setSettings(false);
            }}
          >
            {id}
          </Button>
        ))}
        <Button
          onClick={() => {
            staleCredentialHint = !staleCredentialHint;
            void refreshAgents(actions.listAgents);
          }}
        >
          Stale credential hint
        </Button>
        <Button onClick={() => setActive((v) => !v)}>
          Toggle retained surface
        </Button>
        <Button onClick={() => setReadOnly(value => !value)}>
          Toggle read-only transcript
        </Button>
        <Button onClick={() => setSettings(false)}>Return to chat</Button>
        <Button onClick={() => {
          const status = statuses.get(provider);
          if (status?.activeAccountId) publish({ ...status, state: "expired", revision: status.revision + 1,
            accounts: status.accounts?.map(account => account.id === status.activeAccountId ? { ...account, state: "expired" } : account) });
        }}>Expire selected account</Button>
        <Button onClick={() => requestProviderSettings(provider)}>
          Settings
        </Button>
        {usageFixture && <>
          <Button onClick={() => { holdUsage = true; }}>Hold usage responses</Button>
          <Button onClick={() => { holdUsage = false; for (const resolve of pendingUsage) resolve(); pendingUsage.clear(); }}>Release usage responses</Button>
        </>}
        <Button
          onClick={() => {
            const status = statuses.get(provider);
            if (status)
              publish(
                finishAccountLogin({
                  ...status,
                  canSubmitCode: false,
                  revision: status.revision + 1,
                }),
              );
          }}
        >
          Complete browser login
        </Button>
      </div>
      <section
        hidden={!settings || !active}
        {...(!settings || !active ? { inert: "" } : {})}
      >
        <ProvidersPanel surfaceActive={settings && active} />
        {teamFixture && <div data-cursor-team-fixture><CursorTeamSelect active={settings && active} /></div>}
      </section>
      {!settings && active && (
        <section data-chat>
          {turns.map(
            (turn, index, turns) => {
              const state = authenticationTurnState({
                userPrompt: turn.userPrompt,
                events: turn.events,
                failureKind: session.failure?.kind,
                isTail: index === turns.length - 1,
                recovered: recoveredAt > index,
                readOnly,
                inFlight:
                  session.status === "streaming" || !!turn.userPrompt?.queued,
              });
              return (
                <React.Fragment key={turn.userPrompt?.id ?? index}>
                  {turn.userPrompt && (
                    <p data-user-prompt data-message-id={turn.userPrompt.id}>
                      {turn.userPrompt.text}
                    </p>
                  )}
                  {state && (
                    <AuthenticationNotice
                      name={names[provider]}
                      historical={state !== "sign-in"}
                      resolved={state === "signed-in"}
                      onSignIn={() => requestProviderSettings(provider)}
                    />
                  )}
                </React.Fragment>
              );
            },
          )}
          <input
            aria-label="Message"
            disabled={readOnly}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button
            disabled={readOnly || !draft.trim()}
            onClick={() => {
              const first = !prompt;
              void actions.sendPrompt(
                chatId,
                first ? "Original expanded prompt" : draft,
                draft,
                first
                  ? [{ type: "text", text: "Original attachment content" }]
                  : undefined,
              );
              setDraft("");
            }}
          >
            Send message
          </Button>
          <output id="session-status">{session.status}</output>
        </section>
      )}
      <output id="counts">{JSON.stringify(counts)}</output>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <BridgeProvider>
      <AgentSessionsProvider>
        {queueFixture ? <QueueFixture chatId={chatIdFor(queueFixture)} provider={queueFixture} prompts={queuePrompts}
          finish={(sessionId) => queueTurns.get(sessionId)?.("end_turn")}
          background={(sessionId, active) => {
            queueBackgroundActive = active;
            const notification = createMessage({ type: "AGENT_SESSION_UPDATE", source: "engine", agentId: queueFixture,
              notification: { sessionId, update: { sessionUpdate: "background_tasks_update", waiting: active,
                activity: { state: "idle", startedAt: 1 }, tasks: active
                  ? [{ taskId: "background-check", taskType: "local_bash", name: "Background verification", startedAt: 1, updatedAt: 1 }]
                  : [] } } });
            for (const listener of queueBridgeListeners.get("AGENT_SESSION_UPDATE") ?? []) listener(notification);
          }}
          acknowledge={(sessionId, outcome) => queueSteers.get(sessionId)?.(outcome)} /> : cloudProvider ? (
            <CloudAgentConnection organizationId={cloudOrganizationId} userId={cloudUserId}
              agentId={cloudProvider} title={names[cloudProvider]} surfaceActive />
          ) : <Harness />}
      </AgentSessionsProvider>
    </BridgeProvider>
  </TooltipProvider>,
);
