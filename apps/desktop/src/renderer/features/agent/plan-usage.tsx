// ──────────────────────────────────────────────────────────
// PlanUsage — the plan block in the chat's context popup
// ──────────────────────────────────────────────────────────
//
// Below the Context section (Chat-Prop-context-usage): the plan of the agent
// this chat uses, its signed-in account, then its limit windows as 4px
// meters with reset times. Yellow from 80%, red once a limit is reached. It
// reads the same usage cache as Settings → Agents, only while the popup is
// open (a refresh on open, never a timer while closed). OpenCode, Antigravity
// and signed-out agents have nothing to report and show no block.
// ──────────────────────────────────────────────────────────

import { sayInCorner } from "./next/around/corner";
import type { ReactNode } from "react";
import { Check, ChevronDown, Plus, Settings } from "lucide-react";
import type {
  BrowserSubscriptionProvider,
  ProviderSubscriptionStatus,
  ProviderUsageSnapshot,
} from "@zeros/protocol/provider-auth";
import { cn } from "@/renderer/shared/ui/cn";
import { ProgressBar } from "@/renderer/shared/ui/primitives/progress-bar";
import { Avatar, AvatarFallback } from "@/renderer/shared/ui/primitives/avatar";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/renderer/shared/ui/primitives";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { providerAuthRevision } from "../../platform/provider-auth-state";
import { useWorkspaceStore } from "../../state/workspace-store";
import { providerUsageCache, providerUsageKey } from "../settings/provider-usage";
import { requestProviderSettings } from "../settings/settings-navigation";
import {
  changeSubscriptionAccount,
  connectSubscription,
  isSubscriptionProvider,
} from "../settings/subscription-connection";
import { useSubscriptionStatus } from "../settings/use-subscription-status";
import { useProviderUsage } from "../settings/use-provider-usage";
import { AgentIcon } from "./agent-icon";
import { agentFamily } from "./model-catalog";

type WindowId = ProviderUsageSnapshot["windows"][number]["id"];

const WINDOW_LABELS: Record<WindowId, string> = {
  "five-hour": "5-hour limit",
  weekly: "Weekly limit",
  cursor: "Cursor models · monthly",
  "third-party": "Third-party models · monthly",
};

const PRODUCTS: Record<BrowserSubscriptionProvider, string> = {
  claude: "Claude",
  codex: "ChatGPT",
  cursor: "Cursor",
};

/** "max" → "Claude Max", "ChatGPT Pro" stays as it is. */
export function planTitle(provider: BrowserSubscriptionProvider, plan: string | undefined): string {
  const product = PRODUCTS[provider];
  const trimmed = plan?.trim();
  if (!trimmed) return product;
  const words = trimmed
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word) => (word === word.toLowerCase() ? word[0]!.toUpperCase() + word.slice(1) : word))
    .join(" ");
  return words.toLowerCase().startsWith(product.toLowerCase()) ? words : `${product} ${words}`;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December"];

/** "Resets in 42 min", "Resets in 2 h 10 min", "Resets Monday 9:00" within a
 *  week, else "Resets 1 January". */
export function planResetLabel(resetsAt: number | undefined, now: number): string {
  if (!resetsAt || !Number.isFinite(resetsAt)) return "Reset time unavailable";
  const minutes = Math.ceil((resetsAt - now) / 60_000);
  if (minutes <= 0) return "Reset pending";
  if (minutes < 60) return `Resets in ${minutes} min`;
  if (minutes < 24 * 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return `Resets in ${hours} h${rest ? ` ${rest} min` : ""}`;
  }
  const date = new Date(resetsAt);
  if (minutes < 7 * 24 * 60) {
    return `Resets ${WEEKDAYS[date.getDay()]} ${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
  }
  return `Resets ${date.getDate()} ${MONTHS[date.getMonth()]}`;
}

function windowsFor(provider: BrowserSubscriptionProvider): WindowId[] {
  return provider === "cursor" ? ["cursor", "third-party"] : ["five-hour", "weekly"];
}

export function PlanUsage({
  agentId,
  open,
}: {
  agentId: string | null | undefined;
  /** The popup is showing: reads run only then. */
  open: boolean;
}) {
  const family = agentFamily(agentId ?? null);
  const provider = isSubscriptionProvider(family) ? family : null;
  return provider ? <SubscriptionPlanUsage provider={provider} agentId={agentId!} open={open} /> : null;
}

function SubscriptionPlanUsage({
  provider,
  agentId,
  open,
}: {
  provider: BrowserSubscriptionProvider;
  agentId: string;
  open: boolean;
}) {
  const subscription = useSubscriptionStatus(provider, open);
  const status = subscription.data;
  const method = status?.method ?? "account";
  const connected = status?.state === "connected";
  const usage = useProviderUsage({ provider, connected, method, status, surfaceActive: open });
  if (!connected) return null;

  if (method === "apiKey") {
    return (
      <PlanSection>
        <div data-plan-usage-header className="flex items-center gap-2 px-1.5 text-xs leading-4.5">
          <AgentIcon agentId={agentId} iconUrl={null} size={12} className="shrink-0" />
          <span className="text-fg1 font-medium">API key</span>
          <span className="text-fg2 ml-auto">No plan limits</span>
        </div>
      </PlanSection>
    );
  }

  const data = usage.data;
  const now = Math.max(usage.now, data?.fetchedAt ?? 0);
  return (
    <PlanSection>
      <div data-plan-usage-header className="flex min-w-0 items-center gap-2 px-1.5 text-xs leading-4.5">
        <AgentIcon agentId={agentId} iconUrl={null} size={12} className="shrink-0" />
        <span className="text-fg1 shrink-0 font-medium">{planTitle(provider, data?.plan ?? status?.plan)}</span>
        {status && method === "account" && (status.accounts?.length ?? 0) > 1 ? (
          <AccountSwitch provider={provider} status={status} />
        ) : (
          status?.email && <span className="text-fg2 ml-auto min-w-0 truncate">{status.email}</span>
        )}
      </div>
      {windowsFor(provider).map((id) => {
        const entry = data?.windows.find((candidate) => candidate.id === id);
        const percent = entry ? Math.round(entry.usedPercent) : undefined;
        const reached = (entry?.usedPercent ?? 0) >= 100;
        const near = !reached && (entry?.usedPercent ?? 0) >= 80;
        return (
          <div key={id} data-plan-window={id} className="flex flex-col gap-1.5 px-1.5">
            <div className="flex items-center justify-between gap-3 text-xs leading-4.5">
              <span className="text-fg1">{WINDOW_LABELS[id]}</span>
              <span className={cn("tabular-nums", reached ? "text-red-text" : "text-fg2")}>
                {percent === undefined
                  ? usage.coldLoading ? "" : "Not available"
                  : reached ? "Limit reached" : `${percent}% used`}
              </span>
            </div>
            <ProgressBar
              value={entry?.usedPercent}
              tone={reached ? "over" : near ? "warning" : "default"}
              aria-label={WINDOW_LABELS[id]}
            />
            <span
              className="text-fg3 min-h-4 text-2xxs leading-4"
              title={entry?.resetsAt ? new Date(entry.resetsAt).toLocaleString() : undefined}
            >
              {entry
                ? `${planResetLabel(entry.resetsAt, now)}${reached ? "; switch model or account to keep going" : ""}`
                : ""}
            </span>
          </div>
        );
      })}
      {usage.read.error && (
        <p role="status" className="text-fg2 px-1.5 text-xs leading-4.5">
          {data ? "Could not refresh usage. Showing the last update." : "Usage is unavailable right now."}
        </p>
      )}
    </PlanSection>
  );
}

function PlanSection({ children }: { children: ReactNode }) {
  return (
    <section
      data-plan-usage
      aria-label="Plan usage"
      className="border-border2 mt-2 flex flex-col gap-2.5 border-t pt-3"
    >
      {children}
    </section>
  );
}

const AGENT_NAMES: Record<BrowserSubscriptionProvider, string> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
};

/** "ada@acme.dev" → "AC": the name's first letter, then the domain's, so
 *  one person's accounts stay apart. */
function initials(email: string | undefined): string {
  const [name = "", domain = ""] = (email ?? "").split("@");
  return ((name[0] ?? "") + (domain[0] ?? name[1] ?? "")).toUpperCase() || "?";
}

/** The last 5-hour reading Zeros holds for an account (its snapshot from when
 *  it was active), or undefined. Only the active account can be read live. */
function lastFiveHour(provider: BrowserSubscriptionProvider, account: NonNullable<ProviderSubscriptionStatus["accounts"]>[number]) {
  const key = providerUsageKey(provider, "account", account.id, providerAuthRevision(),
    JSON.stringify([account.email, account.organization]));
  return providerUsageCache.getSnapshot(key).data?.windows.find((entry) => entry.id === "five-hour")?.usedPercent;
}


/** The account line in the plan block (Chat-Prop-account-switch): it lists
 *  this agent's accounts with their 5-hour usage. A pick switches the account
 *  for every chat of this agent on this Mac, with Undo; the popup stays open
 *  and redraws with the new plan. */
function AccountSwitch({
  provider,
  status,
}: {
  provider: BrowserSubscriptionProvider;
  status: ProviderSubscriptionStatus;
}) {
  const accounts = (status.accounts ?? []).filter((account) => account.state === "connected" || account.id === status.activeAccountId);
  const select = async (id: string, undoTo?: string) => {
    try {
      const next = await changeSubscriptionAccount({ provider, action: "select-account", accountId: id });
      if (undoTo === undefined) return;
      const email = next.accounts?.find((account) => account.id === id)?.email ?? next.email;
      sayInCorner({ agent: provider, title: `Switched to ${email ?? "another account"}`, more: "For every chat", also: { label: "Undo", onClick: () => void select(undoTo) } }, () => toast.info(`Switched to ${email ?? "another account"}`, {
        description: `Every ${AGENT_NAMES[provider]} chat on this Mac uses it now.`,
        action: { label: "Undo", onClick: () => void select(undoTo) },
      }));
    } catch {
      sayInCorner({ red: true, title: "Account not changed", main: { label: "Try again", onClick: () => void select(id, undoTo) } }, () => toast.error("Could not switch accounts", { description: "Refresh Settings → Agents and try again." }));
    }
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="compact"
          data-plan-account-switch
          aria-label={`Account: ${status.email ?? "unknown"}. Switch account`}
          className="text-fg2 hover:text-fg1 data-[state=open]:text-fg1 -mr-1.5 ml-auto min-w-0 gap-1 px-1.5 font-normal"
        >
          <span className="min-w-0 truncate">{status.email}</span>
          <ChevronDown aria-hidden="true" className="size-3 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="center"
        side="left"
        sideOffset={8}
        className="w-70"
        footer={
          <>
            <DropdownMenuItem onSelect={() => void connectSubscription(provider).catch(() => {})}>
              <Plus aria-hidden="true" />
              Add account
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                requestProviderSettings(provider);
                useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
              }}
            >
              <Settings aria-hidden="true" />
              Manage accounts
            </DropdownMenuItem>
            <p className="text-fg3 px-2 pt-1 pb-1.5 text-2xxs leading-4">
              Percent is each account&apos;s 5-hour limit. Switching applies to every {AGENT_NAMES[provider]} chat on this Mac.
            </p>
          </>
        }
      >
        {accounts.map((account) => {
          const current = account.id === status.activeAccountId;
          const used = lastFiveHour(provider, account);
          return (
            <DropdownMenuItem
              key={account.id}
              data-plan-account={account.id}
              aria-current={current ? "true" : undefined}
              onSelect={() => {
                if (!current && status.activeAccountId) void select(account.id, status.activeAccountId);
              }}
              className="gap-2"
            >
              <Check aria-hidden="true" className={cn("size-3.5 shrink-0", !current && "invisible")} />
              <Avatar size="xs">
                <AvatarFallback className="text-2xxs">{initials(account.email)}</AvatarFallback>
              </Avatar>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-fg1 truncate text-xs">{account.email ?? "Account"}</span>
                <span className="text-fg2 truncate text-2xxs">{planTitle(provider, account.plan)}</span>
              </span>
              {used !== undefined && (
                <span
                  className={cn(
                    "shrink-0 text-xs tabular-nums",
                    used >= 100 ? "text-red-text" : used >= 80 ? "text-yellow-text" : "text-fg2",
                  )}
                >
                  {Math.round(used)}%
                </span>
              )}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
