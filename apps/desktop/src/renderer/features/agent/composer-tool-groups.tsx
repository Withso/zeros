import { memo, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  X,
} from "lucide-react";
import {
  sessionToolGroups,
  type SessionToolsInventorySnapshot,
  type SessionToolInventoryEntry,
} from "@zeros/protocol/agent-extensions";
import { Button } from "../../shared/ui/primitives/button";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "../../shared/ui/primitives/elements/collapsible";
import { cn } from "../../shared/ui/cn";
import { McpChatLogo } from "./mcp-chat-logo";
import { mcpOwnerWords } from "./composer-tool-owners";

const LABELS = { plugins: "Plugins", apps: "Apps", mcp: "MCPs" } as const;
const STATUS_LABELS = {
  connected: "Connected",
  available: "Available",
  enabled: "Enabled",
  loaded: "Loaded",
  connecting: "Connecting",
  deferred: "Starts on first use",
  excluded: "Off for this repository",
  disabled: "Disabled",
  unavailable: "Unavailable",
  unverified: "Not verified",
  "needs-auth": "Error",
  error: "Error",
} satisfies Record<SessionToolInventoryEntry["status"], string>;

/** The MCP servers this chat gets, flat (Cust-MCP-Chat #3, Edit-flows #4);
 * plugins and apps an agent reports keep their groups below. */
export const ComposerToolGroups = memo(function ComposerToolGroups({
  snapshot,
  authBusy,
  authFailed = null,
  onAuthenticate,
  displayNames,
  customizeOrder,
  serverUrls,
  serverLogos,
  logoPlaces,
}: {
  snapshot: SessionToolsInventorySnapshot;
  authBusy: string | null;
  authFailed?: string | null;
  onAuthenticate: (id: string) => void;
  /** MCP rows named by owner, "Linear · Acme" (composer-tool-owners.ts). */
  displayNames?: ReadonlyMap<string, string>;
  /** A cloud chat's rows by their place in Customize (composer-tool-owners.ts). */
  customizeOrder?: ReadonlyMap<string, number>;
  /** A cloud chat's server URLs by row id, for their logos. */
  serverUrls?: ReadonlyMap<string, string>;
  /** A cloud chat's chosen server logos by row id. */
  serverLogos?: ReadonlyMap<string, string>;
  /** Where a chosen logo for a server of a row's name is looked up (a cloud chat's organization). */
  logoPlaces?: readonly string[];
}) {
  const groups = useMemo(() => sessionToolGroups(snapshot), [snapshot]);
  const mcp = groups.find((group) => group.kind === "mcp");
  const others = groups.filter(
    (group) => group.kind !== "mcp" && group.entries.length > 0,
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggle = (key: string) => (next: boolean) =>
    setExpanded((previous) => {
      const changed = new Set(previous);
      if (next) changed.add(key);
      else changed.delete(key);
      return changed;
    });
  if (!mcp?.entries.length && others.length === 0)
    return (
      <p role="status" className="text-fg2 text-xs">
        {snapshot.state === "pending"
          ? "Loading tools…"
          : "No tools reported for this session."}
      </p>
    );
  return (
    // The popover is the one scroll owner; it caps its own height.
    <div data-tool-groups="">
      {mcp && mcp.entries.length > 0 ? (
        <McpServerRows
          entries={mcp.entries}
          partial={mcp.state === "partial"}
          displayNames={displayNames}
          customizeOrder={customizeOrder}
          serverUrls={serverUrls}
          serverLogos={serverLogos}
          logoPlaces={logoPlaces}
          authBusy={authBusy}
          authFailed={authFailed}
          onAuthenticate={onAuthenticate}
        />
      ) : (
        <p className="text-fg3 px-1.5 py-1 text-xs">No MCP servers in this chat</p>
      )}
      {others.map((group) => {
        const open = expanded.has(group.kind);
        const label = LABELS[group.kind];
        const count =
          group.state === "partial" && !group.entries.length
            ? "—"
            : `${group.entries.length}${group.state === "partial" ? "*" : ""}`;
        return (
          <Collapsible
            key={group.kind}
            open={open}
            data-tool-group={group.kind}
            onOpenChange={toggle(group.kind)}
            className="border-border1 mt-1 border-t pt-1"
          >
            <Tooltip label="Incomplete inventory" disabled={group.state !== "partial"}>
            <CollapsibleTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                // A 12px chevron and a 6px gap put the label 24px in, the
                // column its tool rows' names start on.
                className="w-full justify-start gap-1.5"
                aria-label={`${label}, ${count === "—" ? "not reported" : count}`}
              >
                {open ? (
                  <ChevronDown className="text-fg2 size-3" />
                ) : (
                  <ChevronRight className="text-fg2 size-3" />
                )}
                <span className="min-w-0 flex-1 text-left">{label}</span>
                <span
                  className="text-fg2 text-xs tabular-nums"
                  data-tool-group-count=""
                >
                  {count}
                </span>
              </Button>
            </CollapsibleTrigger>
            </Tooltip>
            <CollapsibleContent>
              <ToolRows label={label} entries={group.entries} />
            </CollapsibleContent>
          </Collapsible>
        );
      })}
    </div>
  );
});

type Tone = "green" | "accent" | "yellow" | "red" | "neutral";
const DOT: Record<Tone, string> = {
  green: "bg-green-text",
  accent: "bg-accent-text",
  yellow: "bg-yellow-text",
  red: "bg-red-text",
  neutral: "bg-fg3",
};

/** The servers the Tools trigger counts: the ones this chat gets. Turned-off
 * servers and those off for this repository are listed, not counted. */
export function countedMcpServers(entries: readonly Pick<SessionToolInventoryEntry, "status">[]): number {
  return entries.filter((entry) => entry.status !== "disabled" && entry.status !== "excluded").length;
}

/** A server's status as the frame words it, and whether it offers Sign in. */
export function mcpServerStatus(
  entry: Pick<SessionToolInventoryEntry, "status" | "toolCount" | "canAuthenticate">,
  input: { signInFailed: boolean },
): { text: string; tone: Tone; signIn: boolean } {
  // Used in leaves it out of this repository (U6): listed, never signed in.
  if (entry.status === "excluded") return { text: STATUS_LABELS.excluded, tone: "neutral", signIn: false };
  const signIn = entry.canAuthenticate === true;
  if (signIn && (input.signInFailed || entry.status === "error"))
    return { text: "Sign-in failed", tone: "yellow", signIn };
  switch (entry.status) {
    case "connected":
      return {
        text: entry.toolCount === undefined ? "Connected" : `${entry.toolCount} ${entry.toolCount === 1 ? "tool" : "tools"}`,
        tone: "green",
        signIn: false,
      };
    case "available":
    case "enabled":
    case "loaded":
      return { text: STATUS_LABELS[entry.status], tone: "green", signIn: false };
    case "deferred":
      return { text: "Starts with this chat", tone: "neutral", signIn: false };
    case "connecting":
      return { text: "Connecting", tone: "accent", signIn: false };
    case "needs-auth":
      return { text: "Needs sign-in", tone: "yellow", signIn };
    case "disabled":
      return { text: "Off", tone: "neutral", signIn: false };
    case "unverified":
      return { text: "Not verified", tone: "neutral", signIn: false };
    case "unavailable":
      return { text: "Unavailable", tone: "red", signIn: false };
    case "error":
      return { text: "Couldn’t connect", tone: "red", signIn: false };
  }
}

/** Working servers first, then those that start with the chat, connect, need
 * attention and are off (Cust-MCP-Chat #3). Within a state: Zeros' servers
 * before the agent's own, then Customize's order where it is known, a
 * server's copies together with yours first (Edit-flows #4), else by name. */
const STATUS_RANK: Record<SessionToolInventoryEntry["status"], number> = {
  connected: 0, available: 0, enabled: 0, loaded: 0,
  deferred: 1, connecting: 2,
  "needs-auth": 3, error: 3, unavailable: 3,
  unverified: 4, disabled: 5, excluded: 5,
};
export function orderedMcpRows(
  entries: readonly SessionToolInventoryEntry[],
  shown: (entry: SessionToolInventoryEntry) => string,
  customizeOrder?: ReadonlyMap<string, number>,
): SessionToolInventoryEntry[] {
  const base = (entry: SessionToolInventoryEntry) => shown(entry).split(" · ")[0]!;
  const rank = (entry: SessionToolInventoryEntry) => STATUS_RANK[entry.status] ?? 4;
  const place = new Map<string, number>();
  for (const entry of entries) {
    const at = customizeOrder?.get(entry.id);
    if (at === undefined) continue;
    const key = `${rank(entry)}\u0000${base(entry)}`;
    place.set(key, Math.min(place.get(key) ?? at, at));
  }
  const placeOf = (entry: SessionToolInventoryEntry) => place.get(`${rank(entry)}\u0000${base(entry)}`) ?? Number.POSITIVE_INFINITY;
  return entries.map((entry, index) => ({ entry, index })).sort((a, b) =>
    rank(a.entry) - rank(b.entry)
    || Number(a.entry.source === "local") - Number(b.entry.source === "local")
    || (placeOf(a.entry) === placeOf(b.entry) ? 0 : placeOf(a.entry) < placeOf(b.entry) ? -1 : 1)
    || base(a.entry).localeCompare(base(b.entry))
    || Number(shown(a.entry).includes(" · ")) - Number(shown(b.entry).includes(" · "))
    || a.index - b.index,
  ).map(({ entry }) => entry);
}

function McpServerRows({
  entries,
  partial,
  displayNames,
  customizeOrder,
  serverUrls,
  serverLogos,
  logoPlaces,
  authBusy,
  authFailed,
  onAuthenticate,
}: {
  entries: readonly SessionToolInventoryEntry[];
  partial: boolean;
  displayNames?: ReadonlyMap<string, string>;
  customizeOrder?: ReadonlyMap<string, number>;
  serverUrls?: ReadonlyMap<string, string>;
  /** A cloud chat's chosen server logos by row id. */
  serverLogos?: ReadonlyMap<string, string>;
  /** Where a chosen logo for a server of a row's name is looked up (a cloud chat's organization). */
  logoPlaces?: readonly string[];
  authBusy: string | null;
  authFailed: string | null;
  onAuthenticate: (id: string) => void;
}) {
  const shown = (entry: SessionToolInventoryEntry) => displayNames?.get(entry.id) ?? entry.label ?? entry.name;
  const ordered = orderedMcpRows(entries, shown, customizeOrder);
  const counts = new Map<string, number>();
  for (const entry of ordered) counts.set(shown(entry), (counts.get(shown(entry)) ?? 0) + 1);
  const owners = mcpOwnerWords(ordered.map((entry) => ({ id: entry.id, shown: shown(entry) })));
  return (
    <>
      <ul aria-label="MCP servers in this chat" data-tool-group="mcp">
        {ordered.map((entry) => {
          const base = shown(entry);
          const scope = counts.get(base)! > 1 ? entry.environmentId ?? "Thread" : null;
          const name = scope ? `${base} (${scope})` : base;
          const status = mcpServerStatus(entry, { signInFailed: authFailed === entry.id });
          // RPC/browser launch and native OAuth completion share the row. A
          // native opening state survives the URL response until its result.
          const opening = entry.canAuthenticate === true &&
            (authBusy === entry.id || (entry.status === "connecting" && authFailed !== entry.id));
          const owner = entry.source === "local" ? "local" : owners.get(entry.id);
          const text = owner ? `${owner} · ${status.text}` : status.text;
          const why = entry.source === "local"
            ? "Declared in this agent’s own settings on this machine"
            : entry.detail;
          return (
            <li
              key={entry.id}
              data-tool-id={entry.id}
              // 28px rows, 13/18: logo, name, then status.
              className="flex min-h-7 items-center gap-2 px-1.5 py-1 text-xs leading-4.5"
            >
              <McpChatLogo name={base.split(" · ")[0]!} url={serverUrls?.get(entry.id)} custom={serverLogos?.get(entry.id)} places={logoPlaces} />
              <Tooltip label={name}>
                <div className="text-fg1 min-w-0 flex-1 truncate">{base}{scope && <span className="text-fg2"> ({scope})</span>}</div>
              </Tooltip>
              <Tooltip label={why ?? text} disabled={!why}>
                <span data-tool-status="" className="text-fg3 flex shrink-0 items-center gap-1.5">
                  <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", DOT[status.tone])} />
                  <span data-tool-count={entry.status === "connected" && entry.toolCount !== undefined ? "" : undefined}>{text}</span>
                </span>
              </Tooltip>
              {opening ? (
                <Button
                  type="button"
                  variant="ghost"
                  disabled
                  className="text-accent-text h-auto shrink-0 bg-transparent p-0 hover:bg-transparent hover:text-(--composer-tool-action-hover)"
                  aria-label={`Sign in to ${name}`}
                >
                  Opening…
                </Button>
              ) : status.signIn ? (
                <Button
                  type="button"
                  variant="ghost"
                  className="text-accent-text h-auto shrink-0 bg-transparent p-0 hover:bg-transparent hover:text-(--composer-tool-action-hover)"
                  disabled={authBusy !== null}
                  aria-label={`Sign in to ${name}`}
                  onClick={() => onAuthenticate(entry.id)}
                >
                  Sign in
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {partial ? (
        <p className="text-fg3 px-1.5 py-1 text-xs">This agent may not report every server</p>
      ) : null}
    </>
  );
}

/** A plugin's or app's rows; only MCP servers sign in. */
function ToolRows({
  label,
  entries,
}: {
  label: string;
  entries: readonly SessionToolInventoryEntry[];
}) {
  return (
    <ul aria-label={label}>
      {entries.map((entry) => {
        const name = entry.label ?? entry.name;
        return (
        <li
          key={entry.id}
          data-tool-id={entry.id}
          // 28px rows, 13/18, names on the group label's 24px column.
          className="flex min-h-7 items-center gap-2 py-1 pr-1.5 pl-6 text-xs leading-4.5"
        >
          <Tooltip label={name}>
            <div className="text-fg1 min-w-0 flex-1 truncate">{name}</div>
          </Tooltip>
          <ToolStatus entry={entry} />
        </li>
      );})}
    </ul>
  );
}

function ToolStatus({ entry }: { entry: SessionToolInventoryEntry }) {
  const label = STATUS_LABELS[entry.status];
  if (
    entry.status === "connected" ||
    entry.status === "available" ||
    entry.status === "enabled" ||
    entry.status === "loaded"
  ) {
    return (
      <Tooltip label={label}>
        <span role="img" aria-label={label} className="shrink-0">
          <Check className="text-green-text size-3.5" />
        </span>
      </Tooltip>
    );
  }
  if (entry.status === "deferred" || entry.status === "connecting" || entry.status === "excluded")
    return <span className="text-fg2 shrink-0">{label}</span>;
  if (entry.status === "unverified")
    return (
      <Tooltip label={entry.detail ?? label}>
        <span role="img" aria-label={entry.detail ? `${label}: ${entry.detail}` : label} className="shrink-0">
          <CircleDashed className="text-fg3 size-3.5" />
        </span>
      </Tooltip>
    );
  return (
    <Tooltip label={entry.detail ?? label}>
      <span role="img" aria-label={entry.detail ? `${label}: ${entry.detail}` : label} className="shrink-0">
        <X className="text-red-text size-3.5" />
      </span>
    </Tooltip>
  );
}
