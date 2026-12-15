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

declare global {
  interface Window {
    setContextFixture: (props: Omit<ContextGaugeProps, "onCompactNow">) => void;
    contextCompactions: number;
    planUsageReads: number;
  }
}
window.contextCompactions = 0;

// ?plan=claude|codex|cursor|apikey (&used=64,42 &reset=130,5940 minutes)
// stands in for the Mac's subscription and usage reads, so the plan block
// below Context renders as it does for that agent.
const query = new URLSearchParams(location.search);
const planFixture = query.get("plan");
const planProvider = planFixture === "apikey" ? "claude" : planFixture;
window.planUsageReads = 0;
if (planProvider) {
  const used = (query.get("used") ?? "64,42").split(",").map(Number);
  const resets = (query.get("reset") ?? "130,5940").split(",").map(Number);
  const status = {
    provider: planProvider,
    state: "connected",
    revision: 1,
    method: planFixture === "apikey" ? "apiKey" : "account",
    email: "ada@studio.dev",
    plan: planProvider === "codex" ? "pro" : planProvider === "cursor" ? "pro" : "max",
    activeAccountId: "00000000-0000-4000-8000-000000000001",
    accounts: [{ id: "00000000-0000-4000-8000-000000000001", email: "ada@studio.dev", plan: "max", state: "connected" }],
  };
  window.__ZEROS_NATIVE__ = {
    async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
      if (command !== "provider_subscription" || args?.provider !== planProvider) return undefined as T;
      if (args?.action !== "usage") return status as T;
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
  </TooltipProvider>,
);
