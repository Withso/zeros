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
import { RunStream } from "@/renderer/shared/ui/loading/run-stream";

const LABELS = { plugins: "Plugins", apps: "Apps", mcp: "MCPs" } as const;
/** MCP servers declared in the agent's own settings files on this machine. */
const LOCAL_FOLDER = "mcp/local";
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

export const ComposerToolGroups = memo(function ComposerToolGroups({
  snapshot,
  authBusy,
  authFailed = null,
  onAuthenticate,
  displayNames,
}: {
  snapshot: SessionToolsInventorySnapshot;
  authBusy: string | null;
  authFailed?: string | null;
  onAuthenticate: (id: string) => void;
  /** MCP rows named by owner, "Linear · Acme" (composer-tool-owners.ts). */
  displayNames?: ReadonlyMap<string, string>;
}) {
  const groups = useMemo(
    () =>
      sessionToolGroups(snapshot).filter((group) => group.entries.length > 0),
    [snapshot],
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
  if (groups.length === 0)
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
      {groups.map((group) => {
        const open = expanded.has(group.kind);
        const label = LABELS[group.kind];
        // A server off for this repository is listed, not counted: the chat has none of its tools.
        const counted = group.entries.filter((entry) => entry.status !== "excluded").length;
        const count =
          group.state === "unsupported" ||
          (group.state === "partial" && !counted)
            ? "—"
            : `${counted}${group.state === "partial" ? "*" : ""}`;
        const local =
          group.kind === "mcp"
            ? group.entries.filter((entry) => entry.source === "local")
            : [];
        const rows = local.length
          ? group.entries.filter((entry) => entry.source !== "local")
          : group.entries;
        const localOpen = expanded.has(LOCAL_FOLDER);
        return (
          <Collapsible
            key={group.kind}
            open={open}
            data-tool-group={group.kind}
            onOpenChange={toggle(group.kind)}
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
              {rows.length > 0 && (
                <ToolRows
                  label={label}
                  entries={rows}
                  displayNames={group.kind === "mcp" ? displayNames : undefined}
                  canAuthenticate={group.kind === "mcp"}
                  authBusy={authBusy}
                  authFailed={authFailed}
                  onAuthenticate={onAuthenticate}
                />
              )}
              {local.length > 0 && (
                <Collapsible
                  open={localOpen}
                  data-tool-folder="local"
                  onOpenChange={toggle(LOCAL_FOLDER)}
                  className="pl-4"
                >
                  <Tooltip label="Declared in this agent's own settings on this machine">
                  <CollapsibleTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      className="w-full justify-start gap-1.5"
                      aria-label={`Local, ${local.length}`}
                    >
                      {localOpen ? (
                        <ChevronDown className="text-fg2 size-3" />
                      ) : (
                        <ChevronRight className="text-fg2 size-3" />
                      )}
                      <span className="min-w-0 flex-1 text-left">Local</span>
                      <span className="text-fg2 text-xs tabular-nums">
                        {local.length}
                      </span>
                    </Button>
                  </CollapsibleTrigger>
                  </Tooltip>
                  <CollapsibleContent>
                    <ToolRows
                      label="Local MCPs"
                      entries={local}
                      canAuthenticate
                      authBusy={authBusy}
                      authFailed={authFailed}
                      onAuthenticate={onAuthenticate}
                    />
                  </CollapsibleContent>
                </Collapsible>
              )}
            </CollapsibleContent>
          </Collapsible>
        );
      })}
    </div>
  );
});

function ToolRows({
  label,
  entries,
  displayNames,
  canAuthenticate,
  authBusy,
  authFailed,
  onAuthenticate,
}: {
  label: string;
  entries: readonly SessionToolInventoryEntry[];
  displayNames?: ReadonlyMap<string, string>;
  /** Only MCP connections offer an Authenticate action. */
  canAuthenticate: boolean;
  authBusy: string | null;
  authFailed: string | null;
  onAuthenticate: (id: string) => void;
}) {
  const shown = (entry: SessionToolInventoryEntry) => displayNames?.get(entry.id) ?? entry.label ?? entry.name;
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(shown(entry), (counts.get(shown(entry)) ?? 0) + 1);
  return (
    <ul aria-label={label}>
      {entries.map((entry) => {
        const base = shown(entry);
        const scope = counts.get(base)! > 1 ? entry.environmentId ?? "Thread" : null;
        const name = scope ? `${base} (${scope})` : base;
        return (
        <li
          key={entry.id}
          data-tool-id={entry.id}
          // 28px rows, 13/18, names on the group label's 24px column.
          className="flex min-h-7 items-center gap-2 py-1 pr-1.5 pl-6 text-xs leading-4.5"
        >
          <Tooltip label={name}>
            <div className="text-fg1 min-w-0 flex-1 truncate">{base}{scope && <span className="text-fg2"> ({scope})</span>}</div>
          </Tooltip>
          {entry.status === "connected" && entry.toolCount !== undefined && (
            <span className="text-fg2 shrink-0 tabular-nums" data-tool-count="">
              {entry.toolCount}<span className="sr-only">{entry.toolCount === 1 ? " tool" : " tools"}</span>
            </span>
          )}
          <ToolStatus
            entry={entry}
            name={name}
            canAuthenticate={canAuthenticate && entry.canAuthenticate === true}
            authBusy={authBusy}
            authFailed={authFailed}
            onAuthenticate={onAuthenticate}
          />
        </li>
      );})}
    </ul>
  );
}

function ToolStatus({
  entry,
  name,
  canAuthenticate,
  authBusy,
  authFailed,
  onAuthenticate,
}: {
  entry: SessionToolInventoryEntry;
  name: string;
  canAuthenticate: boolean;
  authBusy: string | null;
  authFailed: string | null;
  onAuthenticate: (id: string) => void;
}) {
  const label = STATUS_LABELS[entry.status];
  // RPC/browser launch and native OAuth completion share the same row. A
  // native opening state survives the URL response until its matched result.
  if (
    canAuthenticate &&
    (authBusy === entry.id ||
      (entry.status === "connecting" && authFailed !== entry.id))
  )
    return (
      <Button
        type="button"
        variant="ghost"
        disabled
        className="text-accent-text h-auto shrink-0 bg-transparent p-0 hover:bg-transparent hover:text-(--composer-tool-action-hover)"
        aria-label={`Authenticate ${name}`}
      >
        Opening…
      </Button>
    );
  if (
    canAuthenticate &&
    (entry.status === "error" || authFailed === entry.id)
  )
    return (
      <Tooltip label="Sign-in failed. Authenticate again to retry.">
        <Button
          type="button"
          variant="ghost"
          disabled={authBusy !== null}
          className="h-auto shrink-0 bg-transparent p-0 hover:bg-transparent"
          aria-label={`Authenticate ${name}`}
          onClick={() => onAuthenticate(entry.id)}
        >
          <span role="img" aria-label="Sign-in failed">
            <X className="text-red-text size-3.5" />
          </span>
        </Button>
      </Tooltip>
    );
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
  if (entry.status === "deferred" || entry.status === "excluded") return <span className="text-fg2 shrink-0">{label}</span>;
  if (entry.status === "connecting")
    return (
      <span role="status" aria-label="Connecting" className="shrink-0">
        <RunStream size={14} className="text-(--loader-active)" />
      </span>
    );
  if (canAuthenticate)
    return (
      <Button
        type="button"
        variant="ghost"
        className="text-accent-text h-auto shrink-0 bg-transparent p-0 hover:bg-transparent hover:text-(--composer-tool-action-hover)"
        disabled={authBusy !== null}
        aria-label={`Authenticate ${name}`}
        onClick={() => onAuthenticate(entry.id)}
      >
        Authenticate
      </Button>
    );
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
