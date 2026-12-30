// ──────────────────────────────────────────────────────────
// PermissionCard — the ONE permission surface (2026-07-02 redesign)
// ──────────────────────────────────────────────────────────
//
// Replaces BOTH the inline permission cluster and the global
// PermissionBar. There is now exactly one permission surface, and it
// renders IN PLACE OF the composer while a decision is pending — no
// inline card, no fallback. Design per the mockup:
//
//   ┌─────────────────────────────────────────────────────────┐
//   │ Do you want to run this command?                        │
//   │ >_  <label>            <the actual command, monospace>  │
//   │ ┌─────────────────────────────────────────────────┐ ↵  │
//   │ │ Yes                                              │    │
//   │ ├─────────────────────────────────────────────────┤ ⌘↵ │
//   │ │ Yes, and don't ask again for: <command>          │    │
//   │ ├─────────────────────────────────────────────────┤ ⌫  │
//   │ │ No                                               │    │
//   │ └─────────────────────────────────────────────────┘    │
//   └─────────────────────────────────────────────────────────┘
//
// Card chrome matches the composer's frame (bg2 + border1 + rounded-lg)
// since it docks directly above the composer. Buttons are full-width stacked
// rows with a keyboard-shortcut hint. Shortcuts: Enter = Yes,
// ⌘/Ctrl+Enter = don't-ask-again (no key while ⌘/Ctrl+Enter sends messages),
// Backspace/Delete = No.
//
// The wire response is unchanged — every button routes through the same
// `onRespond` the old surfaces used, so approve/reject semantics (incl.
// Claude "Deny keeps the turn") are preserved. Ordinary gates collapse
// PermissionOptionKinds to the familiar compact rows. Provider-authored gates
// (`useOptionNames`) preserve every ordered option because Codex can offer
// multiple distinct exec/network policy amendments with the same broad kind.
//
// ONE exception, Claude only: when the always-allow can be persisted to
// project settings the adapter also sends `allow_always_project`, and we show
// a FOURTH button — "Allow for this chat" (Zeros chat-scoped) vs "Allow for
// this project" (writes `.claude/settings.local.json`). Absent that kind the
// layout is unchanged, so Codex/Cursor are untouched.
// Explicit native gates use the same card with only Yes (or Approve once)/No,
// initially focused on No. They have no global approval shortcut or
// saved-policy action.
// ──────────────────────────────────────────────────────────

import { Kbd } from "../../shared/ui/primitives/kbd";
import { cn } from "../../shared/ui/cn";
import { createCardArming } from "./card-arming";
import { DOCK_CARD_CLS } from "./composer-shell";
import { memo, useEffect, useRef, useState, type Ref } from "react";
import { FilePen, FileText, Terminal, Wrench } from "lucide-react";

import type {
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "../../platform/bridge/agent-events";
import { useSendKey } from "../settings/send-key";
import { isInFocusedPane } from "./pane-focus";
import { newPolicyId, type PolicyRule } from "./policies";
import { isShortcut } from "../../state/shortcuts";
import { Inline } from "@/renderer/shared/ui/layout/inline";
import { Button } from "../../shared/ui/primitives/button";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { McpChatLogo } from "./mcp-chat-logo";

interface PermissionCardProps {
  request: RequestPermissionRequest;
  onRespond: (response: RequestPermissionResponse) => void;
  /** Record a sticky chat policy when the user picks "don't ask again"
   *  so future matching requests auto-approve without re-prompting. */
  onRecordPolicy?: (rule: PolicyRule) => void;
  chatId?: string | null;
  /** The chat's working dir — used to show file paths workspace-relative
   *  (Claude's read/edit file_path is absolute). */
  cwd?: string | null;
  /** Why no answer can be given now. */
  disabledReason?: string;
}

interface Described {
  title: string;
  Icon: React.ComponentType<{ className?: string }>;
  /** Short human label for the action (agent-supplied description/reason). */
  label: string | null;
  /** The concrete thing being run/changed — a command, or a file path. */
  detail: string | null;
  /** The raw command, when present — used in the "don't ask again for: …" label. */
  command: string | null;
  /** Adapter-selected, display-only scope for a Codex filesystem escalation. */
  writeAccessPath?: string;
  /** The change as a diff (a new file's contents), when the provider sends it. */
  diff?: string;
}

/** Show a tool's file path workspace-relative. Claude's read/edit tools pass
 *  an ABSOLUTE `file_path`; rendered raw it truncates to a useless home-dir
 *  prefix (`/Users/…/wo…`), hiding the file. Stripping the chat's cwd reveals
 *  the meaningful in-repo path (`apps/desktop/src/engine/…/adapter.ts`) — the same way the
 *  rest of the app shows file refs. Paths outside cwd are shown unchanged. */
export function relativizePath(
  path: string,
  cwd: string | null | undefined,
): string {
  if (!cwd) return path;
  const root = cwd.replace(/\/+$/, "");
  if (path === root) return path;
  return path.startsWith(root + "/") ? path.slice(root.length + 1) : path;
}

/** Pull a title + icon + label + command out of the canonical request.
 *  Lenient about field names — Codex uses `command`/`reason`, Claude Bash
 *  uses `command`/`description`, reads/edits use `file_path`/`path`.
 *  Exported for unit tests (also avoids shadowing vitest's `describe`). */
export function describePermission(
  request: RequestPermissionRequest,
  cwd: string | null | undefined,
): Described {
  const tc = request.toolCall;
  const raw = (tc.rawInput ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string | null =>
    typeof v === "string" && v.trim().length > 0 ? v : null;
  const titleOverride = str(request.title);
  // A tool set to Ask: the title and meta line name the server and tool, and the
  // arguments get their own well, so the generic tool row would repeat them.
  if (request.mcpTool) {
    return { title: titleOverride ?? `${request.mcpTool.server} wants to use ${request.mcpTool.tool}`, Icon: Wrench, label: null, detail: null, command: null };
  }
  if (request.text) return { title: titleOverride ?? "Do you want to allow this action?", Icon: FileText, label: null, detail: null, command: null };
  const writeAccessPath = tc.kind === "execute" ? str(raw.codexWriteAccessPath) : null;
  if (writeAccessPath) {
    return {
      title: titleOverride ?? "Do you want to allow write access outside the workspace?",
      Icon: FilePen,
      label: null,
      detail: null,
      command: null,
      writeAccessPath: relativizePath(writeAccessPath, cwd),
    };
  }

  const command = str(raw.command);
  const label = str(raw.description) ?? str(raw.reason);
  // The file the tool names (the "file ref"), made workspace-relative for a
  // readable, right-truncatable detail. Shared by the edit + generic branches.
  // Field varies by tool: file_path (Read/Write/Edit), notebook_path
  // (NotebookEdit), path (LS / a Glob/Grep search dir).
  const rawPath = str(raw.file_path) ?? str(raw.notebook_path) ?? str(raw.path);
  const path = rawPath ? relativizePath(rawPath, cwd) : null;
  // A single approval can name MULTIPLE files — Codex applies one patch that
  // spans several files in a single gate (Claude & Codex-exec stay one file
  // per call). `filePaths` is the engine-supplied list; relativize each so a
  // count row reads cleanly and a lone entry can stand in for `path`.
  const filePaths = Array.isArray(raw.filePaths)
    ? (raw.filePaths as unknown[])
        .filter(
          (p): p is string => typeof p === "string" && p.trim().length > 0,
        )
        .map((p) => relativizePath(p, cwd))
    : [];
  const fileCount = filePaths.length;
  // The one file to show when the approval names exactly one (either a single
  // `file_path` tool, or a one-file patch).
  const singleFilePath = path ?? (fileCount === 1 ? filePaths[0] : null);
  const kind = tc.kind;

  if (kind === "execute" || command) {
    return {
      title: titleOverride ?? "Do you want to run this command?",
      Icon: Terminal,
      label: label ?? str(tc.title),
      detail: command,
      command,
    };
  }
  if (kind === "edit") {
    // Multi-file patch: a single path would misrepresent the blast radius, so
    // summarize by count ("Apply changes to 3 files?" · "Edit 3 files") and
    // drop the path detail. One file keeps the familiar path row.
    if (fileCount > 1) {
      return {
        title: titleOverride ?? `Apply changes to ${fileCount} files?`,
        Icon: FilePen,
        label: `Edit ${fileCount} files`,
        detail: null,
        command: null,
      };
    }
    const diff = str(raw.diff);
    return {
      title: titleOverride ?? "Do you want to apply this change?",
      Icon: FilePen,
      label: label ?? "Edit",
      detail: singleFilePath,
      command: null,
      ...(diff ? { diff } : {}),
    };
  }
  // Everything else — including Claude's Read and any tool that names a file.
  // When we have a path, surface it (the file ref) next to a file icon so the
  // user sees WHICH file is touched, not just the tool name; otherwise the
  // neutral wrench + title (MCP calls / tools with no file target).
  // A multi-file variant (e.g. a batched read/grep) collapses to a count with
  // the tool's verb — "Read 3 files" — rather than one arbitrary path.
  if (fileCount > 1) {
    return {
      title: titleOverride ?? "Do you want to allow this action?",
      Icon: FileText,
      label: `${str(tc.title) ?? label ?? "Access"} ${fileCount} files`,
      detail: null,
      command: null,
    };
  }
  return {
    title: titleOverride ?? "Do you want to allow this action?",
    Icon: singleFilePath ? FileText : Wrench,
    label: label ?? str(tc.title) ?? "Tool call",
    detail: singleFilePath,
    command: null,
  };
}

const MAX_ARGUMENT_LINES = 8;
const MAX_ARGUMENT_CHARS = 200;

const SHORT_ARGUMENT_CHARS = 24;
/** A value short enough to share a line: a number, true/false, null, or one word. */
const shortArgument = (value: unknown): value is string | number | boolean | null =>
  value === null || typeof value === "number" || typeof value === "boolean"
  || (typeof value === "string" && value.length > 0 && value.length <= SHORT_ARGUMENT_CHARS && !/\s/.test(value));

/** An Ask call's arguments as the frame shows them (Cust-MCP-Chat #1): text,
 * lists and objects each on a line as `name: value`; short values side by
 * side, `team: ZER · priority: 2`. At most eight lines of at most 200
 * characters, then a count of the arguments left. */
export function mcpArgumentLines(args: unknown): string[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const entries = Object.entries(args as Record<string, unknown>);
  const clip = (line: string) => line.length > MAX_ARGUMENT_CHARS ? `${line.slice(0, MAX_ARGUMENT_CHARS - 1)}…` : line;
  const lines: string[] = [];
  let group: string[] = [];
  let shown = 0;
  const flush = () => { if (group.length) { lines.push(clip(group.join(" · "))); group = []; } };
  for (const [name, value] of entries) {
    const short = shortArgument(value);
    let text = `${name}: ${String(value)}`;
    if (!short) {
      try { text = `${name}: ${JSON.stringify(value) ?? String(value)}`; } catch { /* keep String(value) */ }
    }
    // A short value joins the open line while the whole line still fits.
    if (short && group.length && [...group, text].join(" · ").length <= MAX_ARGUMENT_CHARS) {
      group.push(text);
      shown++;
      continue;
    }
    flush();
    if (lines.length >= MAX_ARGUMENT_LINES) break;
    if (short) group.push(text);
    else lines.push(clip(text));
    shown++;
  }
  flush();
  if (entries.length > shown) lines.push(`… ${entries.length - shown} more`);
  return lines;
}

export const PermissionCard = memo(function PermissionCard({
  request,
  onRespond,
  onRecordPolicy,
  chatId,
  cwd,
  disabledReason,
}: PermissionCardProps) {
  const { title, Icon, label, detail, command, writeAccessPath, diff } = describePermission(
    request,
    cwd,
  );

  const requiresExplicitApproval = request.requiresExplicitApproval === true;
  // Codex workers that predate `approveOnce` mark only the raw command.
  const approveOnce = requiresExplicitApproval && (request.approveOnce === true ||
    (request.toolCall.rawInput as { approvalKind?: string } | null)?.approvalKind === "humanCommand");
  const ownAnswers = requiresExplicitApproval && request.ownAnswers === true;
  const opts = requiresExplicitApproval
    ? request.options.filter((option) => option.kind === "allow_once" || option.kind === "reject_once" || (request.offersAlways === true && option.kind === "allow_always"))
    : request.options;
  const allowOnce = opts.find((o) => o.kind === "allow_once");
  const allowAlways = opts.find((o) => o.kind === "allow_always");
  // Claude-only: a project-scoped always-allow (persists to settings). Its
  // presence flips the always-allow copy to the scoped "Allow for this chat /
  // project" pair; without it we keep the legacy "don't ask again" wording so
  // Codex/Cursor are unchanged.
  const allowProject = opts.find((o) => o.kind === "allow_always_project");
  const useOptionNames = !requiresExplicitApproval && request.useOptionNames === true;
  const reject = providerRejectOption(opts, useOptionNames);
  const allowAlwaysLabel = requiresExplicitApproval && allowAlways ? allowAlways.name : allowProject || writeAccessPath
    ? "Allow for this chat"
    : command
      ? `Yes, and don't ask again for: ${command}`
      : "Yes, and don't ask again";
  const contextItems = writeAccessPath ? [`Write · ${writeAccessPath}`] : (request.contextItems ?? []).filter(
    (item) => typeof item === "string" && item.trim().length > 0,
  );
  // A download's question ends with its site, so nothing of it is cut.
  const question = request.nativeRequestId !== undefined && (request.toolCall.rawInput as { category?: string } | null)?.category === "download";
  const argumentLines = request.mcpTool ? mcpArgumentLines(request.toolCall.rawInput) : [];

  const respondWith = (opt: PermissionOption | undefined) => {
    if (!opt || disabledReason) return;
    // Sticky "don't ask again": write a chat policy BEFORE responding so the
    // next matching request auto-resolves and never blinks this card.
    if (
      !requiresExplicitApproval && request.allowLocalPolicies !== false &&
      onRecordPolicy &&
      chatId &&
      opt.kind === "allow_always"
    ) {
      onRecordPolicy({
        id: newPolicyId(),
        chatId,
        toolKind: request.toolCall.kind ?? undefined,
        toolTitle: request.toolCall.title,
        decision: "allow",
        createdAt: Date.now(),
      });
    }
    onRespond({ outcome: { outcome: "selected", optionId: opt.optionId } });
  };

  // Keyboard: Enter = Yes · ⌘/Ctrl+Enter = don't-ask-again · Backspace/Del = No.
  // Bind once and read the latest handlers via a ref so the listener never
  // goes stale across re-renders. Guards — this card REPLACES the composer,
  // often mid-keystroke, and a gate must never be answered by accident:
  //   • keys aimed at another control (an input, an open menu/dialog, any
  //     focused element outside this card) belong to that control, not the
  //     gate — only body-level keys (or keys inside the card) answer it;
  //   • auto-repeats are ignored (holding Backspace in the composer at the
  //     moment the card lands would insta-deny);
  //   • a short arming delay absorbs the keystroke already in flight when
  //     the card mounts / a new request swaps in.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const rejectRef = useRef<HTMLButtonElement | null>(null);
  const [arming] = useState(createCardArming);
  useEffect(() => arming.arm(), [arming, request]);
  useEffect(() => {
    const root = rootRef.current;
    if (!requiresExplicitApproval || !root || !isInFocusedPane(root)) return;
    const active = document.activeElement;
    // A new gate may replace a focused Yes button from the preceding gate.
    // Reset to No, but never steal focus from another pane, editor or overlay.
    if (!active || active === document.body || active === document.documentElement || root.contains(active)) {
      rejectRef.current?.focus({ preventScroll: true });
    }
  }, [requiresExplicitApproval, request.sessionId, request.nativeRequestId, request.toolCall.toolCallId]);
  // The card can take the keyboard in the middle of a message. If ⌘/Ctrl+↵ is
  // what sends it, the same press must not grant something that lasts.
  const alwaysHint = useSendKey() === "enter" ? "⌘↵" : "";
  const actionsRef = useRef({
    requiresExplicitApproval,
    allowOnce,
    alwaysHint,
    allowAlways,
    allowProject,
    reject,
    respondWith,
  });
  actionsRef.current = {
    requiresExplicitApproval,
    allowOnce,
    alwaysHint,
    allowAlways,
    allowProject,
    reject,
    respondWith,
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const insideCard = !!t && !!rootRef.current?.contains(t);
      // Split panes: only the focused pane's card owns these window-level
      // keys — two visible cards must not both resolve on one Enter.
      if (!isInFocusedPane(rootRef.current)) {
        // Retained panes may briefly keep a focused button. Stop its native
        // activation as well as our global shortcut until it owns focus again.
        if (insideCard && (e.key === "Enter" || e.key === " ")) e.preventDefault();
        return;
      }
      const aimedElsewhere =
        !!t &&
        t !== document.body &&
        t !== document.documentElement &&
        !insideCard;
      if (aimedElsewhere) return;
      const a = actionsRef.current, ignored = arming.tooEarly(e) || e.repeat;
      if (
        a.requiresExplicitApproval && (e.key === "Enter" || e.key === " ") &&
        (ignored || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey)
      ) {
        // Returning alone still lets a focused button's native key activation
        // approve. Suppress that default too, including stale broad shortcuts.
        e.preventDefault();
        return;
      }
      if (ignored) return;
      // If one of the card's own buttons is focused (keyboard Tab), let ITS
      // native Enter/Space activation fire. Applying the global mapping here
      // would resolve "Allow once" regardless of which button is focused — so a
      // user who Tabbed to "No" and pressed Enter would APPROVE instead of deny.
      if (insideCard && t?.closest("button")) return;
      if (e.key === "Enter") {
        e.preventDefault();
        if (a.requiresExplicitApproval) {
          a.respondWith(a.reject);
          return;
        }
        // ⇧⌘/Ctrl+↵ → project (falls back to chat if not offered) ·
        // ⌘/Ctrl+↵ → chat · plain ↵ → once.
        if ((e.metaKey || e.ctrlKey) && e.shiftKey) {
          a.respondWith(a.allowProject ?? a.allowAlways);
        } else if (e.metaKey || e.ctrlKey) {
          if (a.alwaysHint) a.respondWith(a.allowAlways);
        } else {
          a.respondWith(a.allowOnce);
        }
      } else if ((e.key === "Backspace" || e.key === "Delete") && !isShortcut(e, "stop-agent")) {
        // ⇧⌘⌫ stops the whole turn (stop-turn-shortcut.ts), not just this gate.
        e.preventDefault();
        a.respondWith(a.reject);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [arming]);

  if (request.mcpTool) {
    // A tool set to Ask (Cust-MCP-Chat #1): the server's logo, the action,
    // one meta line, the call's arguments, then Deny … Always allow / Allow
    // once. The keys stay: ↵ allows once, ⌘↵ always allows, ⌫ denies.
    const { server, tool, readOnly, origin, account } = request.mcpTool;
    return (
      <div
        ref={rootRef}
        data-permission-card=""
        data-permission-mcp=""
        className={cn(DOCK_CARD_CLS, "flex w-full min-w-0 flex-col")}
      >
        <div className="flex min-w-0 items-start gap-2.5 px-3.5 pt-3">
          <span className="mt-px flex shrink-0">
            <McpChatLogo name={server} url={origin} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-fg1 text-xs leading-4.5 font-medium">{title}</div>
            <div data-permission-meta="" className="text-fg3 truncate text-xs leading-4.5">
              {`${tool} · ${readOnly ? "read-only" : "can make changes"}${account ? ` · as ${account}` : ""}`}
            </div>
          </div>
        </div>
        {argumentLines.length > 0 ? (
          <pre
            data-permission-arguments=""
            className="text-fg2 max-h-32 min-w-0 overflow-auto px-3.5 pt-2.5 font-code text-3xxs leading-4 break-words whitespace-pre-wrap select-text"
          >
            {argumentLines.join("\n")}
          </pre>
        ) : null}
        <div className="border-border1 mt-3 flex items-center gap-1.5 border-t px-2.5 py-2">
          {reject ? (
            <Tooltip label="Deny" shortcut={requiresExplicitApproval ? "↵" : "⌫"}>
              <Button ref={rejectRef} type="button" variant="ghost" onClick={() => respondWith(reject)}>
                {reject.name}
              </Button>
            </Tooltip>
          ) : null}
          <span className="flex-1" />
          {allowAlways ? (
            <Tooltip label="Always allow" shortcut={alwaysHint || undefined}>
              <Button type="button" variant="secondary" onClick={() => respondWith(allowAlways)}>
                {allowAlways.name}
              </Button>
            </Tooltip>
          ) : null}
          {allowOnce ? (
            <Tooltip label="Allow once" shortcut={requiresExplicitApproval ? undefined : "↵"}>
              <Button type="button" variant="primary" onClick={() => respondWith(allowOnce)}>
                {approveOnce ? "Approve once" : allowOnce.name}
              </Button>
            </Tooltip>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      data-permission-card=""
      className={cn(DOCK_CARD_CLS, "flex w-full min-w-0 flex-col gap-2.5 px-3.5 py-3")}
    >
      <div className="text-fg1 text-xs leading-4.5 font-medium">{title}</div>

      {contextItems.length > 0 ? (
        <div className="flex min-w-0 flex-wrap gap-1.5">
          {contextItems.map((item, index) => (
            <span
              key={`${index}:${item}`}
              data-permission-context-item=""
              className="border-border1 bg-bg1 text-fg2 max-w-full select-text truncate rounded-md border px-2 py-1 text-xs"
            >
              {item}
            </span>
          ))}
        </div>
      ) : null}

      {/* The command sits in a bg1 well with a border1 edge. */}
      {!ownAnswers && (label || detail) ? (
        <Inline gap={2} align="center" className="border-border1 bg-bg1 min-h-9 min-w-0 rounded-lg border px-2.5 py-2">
          <Icon className="text-fg2 size-3.5 shrink-0" aria-hidden="true" />
          {label && (
            <span
              className={cn(
                "text-fg1 select-text text-xs leading-4.5",
                question ? "min-w-0 flex-1 wrap-anywhere" : "max-w-[45%] shrink-0 truncate",
              )}
            >
              {label}
            </span>
          )}
          {detail && (
            <span className="text-fg2 min-w-0 flex-1 select-text truncate font-code text-3xxs leading-4">
              {detail}
            </span>
          )}
        </Inline>
      ) : null}

      {diff ? (
        <pre
          data-permission-diff=""
          className="border-border1 bg-bg1 text-fg2 max-h-40 min-w-0 overflow-auto rounded-lg border px-2.5 py-2 font-code text-3xxs leading-4 whitespace-pre select-text"
        >
          {diff}
        </pre>
      ) : null}

      {request.text ? (
        <pre
          data-permission-text=""
          className="border-border1 bg-bg1 text-fg2 max-h-40 min-w-0 overflow-auto rounded-lg border px-2.5 py-2 font-code text-3xxs leading-4 break-words whitespace-pre-wrap select-text"
        >
          {request.text}
        </pre>
      ) : null}

      <div className="-mx-2 -mb-1.5 flex flex-col gap-0.5">
        {useOptionNames ? (
          opts.map((option, index) => (
            <PermRow
              key={option.optionId}
              label={option.name}
              hint={providerOptionHint(opts, option, index, alwaysHint)}
              onClick={() => respondWith(option)}
            />
          ))
        ) : allowOnce ? (
          <PermRow
            label={ownAnswers ? allowOnce.name : approveOnce ? "Approve once" : "Yes"}
            hint={requiresExplicitApproval ? "" : "↵"}
            disabledReason={disabledReason}
            onClick={() => respondWith(allowOnce)}
          />
        ) : null}
        {!useOptionNames && allowAlways && (
          <PermRow
            label={allowAlwaysLabel}
            hint={requiresExplicitApproval ? "" : alwaysHint}
            disabledReason={disabledReason}
            onClick={() => respondWith(allowAlways)}
          />
        )}
        {!useOptionNames && allowProject && (
          <PermRow
            // Engine-supplied: "Allow for this project" (a scoped rule, e.g. a
            // Bash command) or "Allow all edits in this project" (edit tools).
            label={allowProject.name}
            hint="⇧⌘↵"
            onClick={() => respondWith(allowProject)}
          />
        )}
        {!useOptionNames && reject && (
          <PermRow
            label={ownAnswers ? reject.name : "No"}
            hint={requiresExplicitApproval ? "↵" : "⌫"}
            buttonRef={rejectRef}
            explicitFocus={requiresExplicitApproval}
            disabledReason={disabledReason}
            onClick={() => respondWith(reject)}
          />
        )}
      </div>
    </div>
  );
});

/** Provider-authored decisions are ordered and may contain both decline and
 * cancel. The global reject shortcut must select the same first row that owns
 * its visible hint. Compact legacy cards retain their safer reject-once
 * preference because reject-always is intentionally collapsed there. */
export function providerRejectOption(
  options: PermissionOption[],
  useOptionNames: boolean,
): PermissionOption | undefined {
  if (useOptionNames) {
    return options.find(
      (option) =>
        option.kind === "reject_once" || option.kind === "reject_always",
    );
  }
  return (
    options.find((option) => option.kind === "reject_once") ??
    options.find((option) => option.kind === "reject_always")
  );
}

/** Give only the first option owned by a global shortcut its hint. Repeated
 * provider decisions remain mouse/Tab accessible without falsely advertising
 * one shortcut as selecting several different policy amendments. */
function providerOptionHint(
  options: PermissionOption[],
  option: PermissionOption,
  index: number,
  alwaysHint: string,
): string {
  const shortcutGroup = (candidate: PermissionOption): string => {
    switch (candidate.kind) {
      case "reject_once":
      case "reject_always":
        return "reject";
      default:
        return candidate.kind;
    }
  };
  const firstForShortcut = options.findIndex(
    (candidate) => shortcutGroup(candidate) === shortcutGroup(option),
  );
  if (firstForShortcut !== index) return "";
  switch (option.kind) {
    case "allow_once":
      return "↵";
    case "allow_always":
      return alwaysHint;
    case "allow_always_project":
      return "⇧⌘↵";
    case "reject_once":
    case "reject_always":
      return "⌫";
  }
}

/** One decision row of an approval card. Shared by agent permissions and
 * local command approvals so both read and behave as one control. */
export function PermRow({
  label,
  hint,
  onClick,
  buttonRef,
  explicitFocus,
  disabled,
  disabledReason,
}: {
  label: string;
  hint: string;
  onClick: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
  explicitFocus?: boolean;
  disabled?: boolean;
  /** Keeps the row focusable, so its tooltip can say why. */
  disabledReason?: string;
}) {
  const row = (
    <button
      type="button"
      ref={buttonRef}
      onClick={onClick}
      disabled={disabled}
      aria-disabled={!!disabledReason || undefined}
      // A 32px option row on the card's surface: no border, the surface hover
      // for pointer and focus, and the Enter default highlighted at rest.
      // Label left, its shortcut as an 18px keycap right.
      className={cn(
        "hover:bg-bg1-raised-hover focus-visible:bg-bg1-raised-hover disabled:pointer-events-none disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 flex min-h-8 w-full items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-left transition-colors duration-fast ease-out focus-visible:outline-none",
        hint === "↵" && "bg-bg1-raised-hover",
        explicitFocus && "focus:bg-bg1-raised-hover",
      )}
    >
      <span className="text-fg1 min-w-0 truncate text-xs leading-4.5">{label}</span>
      {hint ? <Kbd>{hint}</Kbd> : null}
    </button>
  );
  return disabledReason ? <Tooltip label={disabledReason}>{row}</Tooltip> : row;
}
