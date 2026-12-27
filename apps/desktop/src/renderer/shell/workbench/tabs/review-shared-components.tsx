// ──────────────────────────────────────────────────────────
// review-shared-components — reusable Review tab presentation
// ──────────────────────────────────────────────────────────
//
// State badge, check glyphs, author avatars, collapsible group headers,
// empty/error states — one place so the four sections (changes /
// commits / checks / reviews) stay visually identical. Recipes follow
// the shared renderer primitives and tokens.

import React, { useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleSlash,
  CircleX,
  ArrowUpRight,
  Clock,
} from "lucide-react";

import type { PR, PrCheck, PrCommitChecks } from "../../../platform/git";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  Button,
  TruncateStart,
} from "@/renderer/shared/ui/primitives";
import { cn } from "@/renderer/shared/ui/cn";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { checkOutcome, type CheckOutcome } from "./review-model";

// ── PR state badge ───────────────────────────────────────────

/** Filled status chip for the PR lifecycle — status colors come from the
 *  semantic families (§2.4): open→green, merged→violet, closed→red. Draft is
 *  a neutral chip (not a status). */
export function PrStateBadge({ state }: { state: PR["state"] }) {
  const map: Record<PR["state"], { label: string; cls: string }> = {
    draft: { label: "Draft", cls: "bg-bg2-hover text-fg2" },
    ready: { label: "Open", cls: "bg-green-bg text-green-on-bg" },
    merged: { label: "Merged", cls: "bg-violet-bg text-violet-on-bg" },
    closed: { label: "Closed", cls: "bg-red-bg text-red-on-bg" },
  };
  const m = map[state];
  return (
    <span
      className={cn(
        "text-2xxs inline-flex shrink-0 items-center rounded-sm px-1.5 py-0.5 font-medium",
        m.cls,
      )}
    >
      {m.label}
    </span>
  );
}

// ── check glyphs ─────────────────────────────────────────────

/** Status icon for one check row. Skipped/cancelled get their own glyphs so a
 *  "passed" group with skips reads honestly. */
export function CheckGlyph({ check }: { check: PrCheck }) {
  if (check.conclusion === "skipped")
    return <CircleSlash className="text-fg3 size-3.5 shrink-0" />;
  const outcome = checkOutcome(check);
  return <OutcomeGlyph outcome={outcome} />;
}

export function OutcomeGlyph({ outcome }: { outcome: CheckOutcome }) {
  if (outcome === "passed")
    return <CircleCheck className="text-green-text size-3.5 shrink-0" />;
  if (outcome === "failed")
    return <CircleX className="text-red-text size-3.5 shrink-0" />;
  if (outcome === "waiting")
    return <Clock aria-label="Waiting for approval" className="text-fg2 size-3.5 shrink-0" />;
  return (
    <ZerosSpinner
      size={14}
      tone="inherit"
      label="Running"
      className="text-yellow-text shrink-0"
    />
  );
}

// ── avatars ──────────────────────────────────────────────────

/** Small author avatar with an initial fallback. */
export function AuthorAvatar({
  login,
  avatarUrl,
  className,
}: {
  login: string;
  avatarUrl: string | null;
  className?: string;
}) {
  return (
    <Avatar size="sm" className={cn("size-5", className)}>
      {avatarUrl ? <AvatarImage src={avatarUrl} alt={login} /> : null}
      <AvatarFallback className="text-2xxs uppercase">
        {login.slice(0, 1) || "?"}
      </AvatarFallback>
    </Avatar>
  );
}

// ── collapsible group header ─────────────────────────────────

/** A collapsible group's header: chevron, neutral label and count. */
export function GroupHeader({
  label,
  count,
  open,
  onToggle,
}: {
  label: string;
  count: number;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="text-fg2 hover:text-fg1 flex h-8 w-full items-center gap-1.5 rounded-md px-2.5 text-left text-xs transition-colors duration-fast ease-out"
    >
      <ChevronDown
        aria-hidden
        className={cn(
          "text-fg3 size-3.5 shrink-0 transition-transform duration-fast ease-out",
          !open && "-rotate-90",
        )}
      />
      <span>{label}</span>
      <span className="text-fg3 tabular-nums">{count}</span>
    </button>
  );
}

// ── empty / error ────────────────────────────────────────────

export function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="text-fg3 px-3 py-6 text-center text-xs">
      {children}
    </div>
  );
}

/** Filled error callout (§4.8) with an optional retry. */
export function ErrorCallout({
  text,
  onRetry,
}: {
  text: string;
  onRetry?: () => void;
}) {
  return (
    <div className="bg-red-bg text-red-on-bg flex items-start gap-2 rounded-md px-3 py-2 text-xs">
      <span className="min-w-0 flex-1 break-words">{text}</span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="shrink-0 rounded-sm px-1.5 py-0.5 font-medium underline-offset-2 transition-colors duration-fast ease-out hover:underline"
        >
          Retry
        </button>
      )}
    </div>
  );
}

// ── viewed toggle (Changes) ──────────────────────────────────

/** Round "mark viewed" check chip on each file card header. */
export function ViewedToggle({
  viewed,
  onToggle,
}: {
  viewed: boolean;
  onToggle: () => void;
}) {
  const [hover, setHover] = useState(false);
  return (
    <button
      type="button"
      aria-pressed={viewed}
      aria-label={viewed ? "Mark as not viewed" : "Mark as viewed"}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      className={cn(
        "flex size-4.5 shrink-0 items-center justify-center rounded-sm border transition-colors duration-fast ease-out",
        viewed
          ? "bg-green-bg text-green-on-bg border-transparent"
          : "border-border3 text-fg2 hover:border-border4",
      )}
    >
      {(viewed || hover) && <Check className="size-3" />}
    </button>
  );
}

// ── misc ─────────────────────────────────────────────────────

const splitPath = (path: string) => {
  const nameStart = path.lastIndexOf("/") + 1;
  return { folder: path.slice(0, nameStart), name: path.slice(nameStart) };
};

const MOVED_TO = <span className="shrink-0 px-1.5">→</span>;

/** `from` is the folder a moved file came from; both folders give way alike. */
function FilePath({ path, from }: { path: string; from?: string }) {
  const { folder, name } = splitPath(path);
  return (
    <span className="flex min-w-0 overflow-hidden">
      {from && <TruncateStart>{from}</TruncateStart>}
      {from && MOVED_TO}
      {folder && <TruncateStart>{folder}</TruncateStart>}
      <span data-file-name="" className="text-fg1 max-w-full shrink-0 truncate">{name}</span>
    </span>
  );
}

/** A file's path, its folder in the row's color and its name in fg1. The folder gives way first, from its start. A moved file shows where it was, too; its name only once unless that changed. */
export function FilePathLabel({ path, oldPath }: { path: string; oldPath?: string | null }) {
  if (!oldPath || oldPath === path) return <FilePath path={path} />;
  const old = splitPath(oldPath);
  if (old.folder && old.name === splitPath(path).name) return <FilePath path={path} from={old.folder} />;
  return (
    <span className="flex min-w-0">
      <FilePath path={oldPath} />
      {MOVED_TO}
      <FilePath path={path} />
    </span>
  );
}

/** "+12 −4" plus/minus pair, tabular. */
export function DiffStat({
  additions,
  deletions,
  className,
}: {
  additions: number;
  deletions: number;
  className?: string;
}) {
  if (additions === 0 && deletions === 0) return null;
  return (
    <span className={cn("shrink-0 text-xs tabular-nums", className)}>
      {additions > 0 && (
        <span className="text-green-text">+{additions}</span>
      )}
      {additions > 0 && deletions > 0 && <span> </span>}
      {deletions > 0 && <span className="text-red-text">−{deletions}</span>}
    </span>
  );
}

/** Chevron for expandable rows. */
export function RowChevron({ open }: { open: boolean }) {
  return open ? (
    <ChevronDown className="text-fg2 size-3.5 shrink-0" />
  ) : (
    <ChevronRight className="text-fg2 size-3.5 shrink-0" />
  );
}

// ── text link and commit check glyph ─────────────────────────

/** An in-app link inside a meta line: fg2 text that brightens on hover. */
export function ReviewTextLink({
  children,
  onClick,
  label,
  arrow = true,
}: {
  children: React.ReactNode;
  onClick: () => void;
  /** Accessible name when the visible text is ambiguous out of context. */
  label?: string;
  /** The trailing arrow marks a link that leaves this tab for another surface. */
  arrow?: boolean;
}) {
  return (
    <Button variant="ghost" size="compact" className="text-fg2 min-w-0 font-normal" onClick={onClick} aria-label={label}>
      <span className="truncate">{children}</span>
      {arrow && <ArrowUpRight aria-hidden className="size-3" />}
    </Button>
  );
}

const COMMIT_CHECKS = {
  passed: { outcome: "passed", label: "Checks passed" },
  failed: { outcome: "failed", label: "A check failed" },
  pending: { outcome: "pending", label: "Checks running" },
} as const;

/** A commit's combined check result; nothing when no check reported on it. */
export function CommitChecksGlyph({ checks }: { checks: PrCommitChecks | null | undefined }) {
  if (!checks) return null;
  const { outcome, label } = COMMIT_CHECKS[checks];
  return (
    <span role="img" aria-label={label} title={label} data-review-commit-checks={checks} className="inline-flex shrink-0">
      <OutcomeGlyph outcome={outcome} />
    </span>
  );
}
