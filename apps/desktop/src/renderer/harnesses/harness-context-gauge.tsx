// Development-only fixture for native category semantics and live popover updates.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  ContextGauge,
  type ContextGaugeProps,
} from "../features/agent/context-gauge";
import { TooltipProvider } from "../shared/ui/primitives/tooltip";
import { Toaster } from "../shared/ui/primitives/elements";
import { providerUsageCache, providerUsageKey } from "../features/settings/provider-usage";
import { providerAuthRevision } from "../platform/provider-auth-state";

declare global {
  interface Window {
    setContextFixture: (props: Omit<ContextGaugeProps, "onCompactNow">) => void;
    contextCompactions: number;
    planUsageReads: number;
    planAccountSelections: string[];
  }
}
window.contextCompactions = 0;

// ?plan=claude|codex|cursor|apikey (&used=64,42 &reset=130,5940 minutes)
// stands in for the Mac's subscription and usage reads, so the plan block
// below Context renders as it does for that agent.
const query = new URLSearchParams(location.search);
const planFixtures = ["claude", "codex", "cursor", "apikey"] as const;
const planFixture = planFixtures.find((name) => name === query.get("plan")) ?? null;
const planProvider = planFixture === "apikey" ? "claude" : planFixture;
window.planUsageReads = 0;
if (planProvider) {
  const used = (query.get("used") ?? "64,42").split(",").map(Number);
  const resets = (query.get("reset") ?? "130,5940").split(",").map(Number);
  const multi = query.has("accounts");
  const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003"];
  const fixtureAccounts = multi
    ? [
      { id: ids[0], email: "ada@studio.dev", plan: "max", state: "connected" },
      { id: ids[1], email: "ada@acme.dev", plan: "team", state: "connected" },
      { id: ids[2], email: "ada@home.dev", plan: "pro", state: "connected" },
    ]
    : [{ id: ids[0], email: "ada@studio.dev", plan: "max", state: "connected" }];
  const status: Record<string, unknown> & { activeAccountId: string; email: string; plan: string } = {
    provider: planProvider,
    state: "connected",
    revision: 1,
    method: planFixture === "apikey" ? "apiKey" : "account",
    email: "ada@studio.dev",
    plan: planProvider === "codex" ? "pro" : planProvider === "cursor" ? "pro" : "max",
    activeAccountId: "00000000-0000-4000-8000-000000000001",
    accounts: fixtureAccounts,
  };
  window.planAccountSelections = [];
  // Last-known 5-hour readings for the other accounts, as Zeros keeps them.
  if (multi) {
    for (const [account, percent] of [[fixtureAccounts[1]!, 12], [fixtureAccounts[2]!, 91]] as const) {
      providerUsageCache.setData(
        providerUsageKey("claude", "account", account.id, providerAuthRevision(), JSON.stringify([account.email, undefined])),
        { provider: "claude", method: "account", accountId: account.id, identity: JSON.stringify([account.email, null]), plan: account.plan,
          windows: [{ id: "five-hour", usedPercent: percent, resetsAt: Date.now() + 3_600_000 }], fetchedAt: Date.now() },
      );
    }
  }
  window.__ZEROS_NATIVE__ = {
    async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
      if (command !== "provider_subscription" || args?.provider !== planProvider) return undefined as T;
      if (args?.action === "select-account") {
        const account = fixtureAccounts.find((entry) => entry.id === args.accountId)!;
        window.planAccountSelections.push(account.email);
        Object.assign(status, { activeAccountId: account.id, email: account.email, plan: account.plan, revision: (status.revision as number) + 1 });
        return { ...status } as T;
      }
      if (args?.action !== "usage") return { ...status } as T;
      window.planUsageReads++;
      return {
        provider: planProvider,
        method: args.method,
        identity: JSON.stringify([status.email, null]),
        ...(args.accountId ? { accountId: args.accountId } : {}),
        plan: status.plan,
        windows: (planProvider === "cursor" ? ["cursor", "third-party"] : ["five-hour", "weekly"]).map((id, index) => ({
          id,
          usedPercent: used[index] ?? 0,
          resetsAt: Date.now() + (resets[index] ?? 60) * 60_000,
        })),
        fetchedAt: Date.now(),
      } as T;
    },
    on: () => () => {},
  } as unknown as NonNullable<Window["__ZEROS_NATIVE__"]>;
}

function Harness() {
  const [props, setProps] = useState<Omit<ContextGaugeProps, "onCompactNow">>({
    usage: query.has("empty") ? null : {
      size: 200_000,
      used: 80_000,
      categories: [
        { name: "Messages", tokens: 60_000, kind: "used" },
        { name: "Available room", tokens: 100_000, kind: "free" },
        { name: "System prompt", tokens: 8_000, kind: "used" },
        { name: "System tools", tokens: 6_000, kind: "used" },
        { name: "MCP tools", tokens: 4_000, kind: "used" },
        { name: "Memory files", tokens: 2_000, kind: "used" },
        { name: "Autocompact buffer", tokens: 20_000, kind: "buffer" },
        { name: "On-demand tools", tokens: 12_000, kind: "deferred" },
      ],
    },
  });
  window.setContextFixture = (next) => flushSync(() => setProps(next));
  return (
    <main className="bg-bg1 text-fg1 flex min-h-screen items-end justify-center p-10">
      <ContextGauge
        planAgentId={planProvider}
        {...props}
        onCompactNow={() => {
          window.contextCompactions++;
        }}
      />
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <Harness />
    <Toaster />
  </TooltipProvider>,
);
