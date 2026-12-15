// ──────────────────────────────────────────────────────────
// ReviewChecksSection — the Review tab's Checks sub-tab
// ──────────────────────────────────────────────────────────
//
// A summary card counts the run (failed, waiting, running, expected, passed)
// over one bar and offers Re-run failed and Add failures to chat. CI checks
// follow in Failed → Waiting → Expected → Running → Passed groups (failures
// first — they're why you're here); a run waiting for someone's approval on
// GitHub says so in place of its duration; a check the base branch requires carries Required, and a
// required check that hasn't reported waits in Expected. A failed row's Add to
// chat drops a fix-it brief (buildFixCheckPrompt) into the active composer. A
// failed check run opens to show why: its run output's reason, or else its
// annotations, read from GitHub only when it first opens.
// Durations come from the check-run timing the engine forwards, and the
// section re-renders live off the store's fast checks lane, so runs complete
// in place. Deployments close the tab as cards with their state and Open.

import React, { useEffect, useId, useState } from "react";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Globe,
  RotateCw,
} from "lucide-react";

import type {
  PrChecksResult,
  PrCheck,
  PrDeployment,
} from "../../../platform/git";
import {
  Badge,
  Button,
  LIST_ROW_GROUP_FOCUS,
  LIST_ROW_IN_GROUP,
  ListRow,
  Tooltip,
} from "@/renderer/shared/ui/primitives";
import { cn } from "@/renderer/shared/ui/cn";
import { buildFixCheckPrompt } from "../../pr/pr-action-prompts";
import { GIT_SHORTCUTS, useGitShortcutRequests, type SurfaceGitShortcut } from "../../pr/git-shortcuts";
import { bucketChecks, checkOutcome, deploymentState, formatDuration } from "./review-model";
import { toast } from "../../../shared/ui/primitives/elements";
import {
  CheckGlyph,
  ErrorCallout,
  GroupHeader,
  OutcomeGlyph,
} from "./review-shared-components";
import { REVIEW_CARD, ReviewSection } from "./review-overview";
import type { CheckAnnotationsReader } from "./review-check-annotations";
import { checkRunExplained } from "../../../../../shared/check-run-reason";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";

const FIX_CHECKS_SHORTCUT: readonly SurfaceGitShortcut[] = ["fix-checks"];

function checkDuration(c: PrCheck, now = Date.now()): string {
  if (checkOutcome(c) === "waiting") return "Waiting for approval";
  if (!c.startedAt) return "";
  const end = c.completedAt ?? now;
  return formatDuration(end - c.startedAt);
}

export function ReviewChecksSection({
  data,
  loading,
  error,
  prNumber,
  branch,
  onAddToChat,
  onRetry,
  onRerunFailed,
  checkAnnotations,
  fixInstructions,
  active = false,
}: {
  data: PrChecksResult | null;
  loading: boolean;
  error: string | null;
  prNumber: number;
  branch: string;
  onAddToChat: (text: string) => void;
  onRetry: () => void;
  /** The repository's Fix errors prompt, appended to each fix brief. */
  fixInstructions?: string;
  /** Present when the provider can start failed runs again. Reports its own
   *  failure and resolves once the write settles. */
  onRerunFailed?: () => Promise<void>;
  /** Reads a failed check run's annotations when it opens without a reason. */
  checkAnnotations?: CheckAnnotationsReader;
  /** Visible: ⇧⌘X adds the failures to the chat, as Add failures to chat does. */
  active?: boolean;
}) {
  // Groups with failures open failed+running and tuck passed away; an
  // all-green run shows everything.
  const [closedGroups, setClosedGroups] = useState<Set<string>>(
    () => new Set(),
  );
  const [openReasons, setOpenReasons] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const reasonIdBase = useId();
  const expandable = (c: PrCheck) =>
    !!c.reason ||
    (!!checkAnnotations && c.checkRunId !== undefined && checkRunExplained(c.conclusion));
  // A check that stops failing forgets it was open, so failing again starts closed.
  const explainedFailures = (data?.checks ?? [])
    .filter((c) => expandable(c) && checkOutcome(c) === "failed")
    .map((c) => c.name)
    .join("\n");
  useEffect(() => {
    const keep = new Set(explainedFailures.split("\n"));
    setOpenReasons((prev) => {
      const next = new Set([...prev].filter((name) => keep.has(name)));
      return next.size === prev.size ? prev : next;
    });
  }, [explainedFailures]);

  // An open check whose run changed (a new head or re-run) reads the new run's annotations.
  const unreadOpen = (data?.checks ?? [])
    .filter((c) => openReasons.has(c.name) && !c.reason && c.checkRunId !== undefined && expandable(c) &&
      checkOutcome(c) === "failed" && !checkAnnotations?.get(c.checkRunId))
    .map((c) => c.checkRunId)
    .join(",");
  useEffect(() => {
    if (!unreadOpen || !checkAnnotations) return;
    for (const id of unreadOpen.split(",")) checkAnnotations.load(Number(id));
  }, [unreadOpen, checkAnnotations]);

  const fixPrompt = (checks: PrCheck[]) =>
    buildFixCheckPrompt({
      checkName: checks.map((c) => c.name).join("`, `"),
      prNumber,
      branch,
      detailsUrl: checks[0]?.detailsUrl ?? null,
      instructions: fixInstructions,
    });
  // ⇧⌘X adds the failures to the chat, as Add failures to chat does.
  useGitShortcutRequests(FIX_CHECKS_SHORTCUT, active && !!data, () => {
    const failed = bucketChecks(data?.checks ?? []).failed;
    if (failed.length === 0) {
      toast.error(`${GIT_SHORTCUTS["fix-checks"].label} isn't available`, { description: "No checks are failing." });
      return;
    }
    onAddToChat(fixPrompt(failed));
  });

  if (loading && !data) return <div className="min-h-24" aria-busy="true" />;
  if (error && !data) return <ErrorCallout text={error} onRetry={onRetry} />;
  if (!data) return null;
  const expected = data.expected ?? [];
  if (data.checks.length === 0 && data.deployments.length === 0 && expected.length === 0)
    return (
      <p className="text-fg3 m-0 text-xs">
        No checks reported yet. Results appear here as the provider reports
        them.
      </p>
    );

  const buckets = bucketChecks(data.checks);
  const toggle = (id: string) =>
    setClosedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleReason = (c: PrCheck) => {
    const opening = !openReasons.has(c.name);
    setOpenReasons((prev) => {
      const next = new Set(prev);
      if (next.has(c.name)) next.delete(c.name);
      else next.add(c.name);
      return next;
    });
    if (!opening || c.reason || c.checkRunId === undefined || !checkAnnotations) return;
    const state = checkAnnotations.get(c.checkRunId);
    if (!state || state.status === "error") checkAnnotations.load(c.checkRunId);
  };
  // Passed is collapsed by default only while something else needs attention;
  // a required check that hasn't reported still blocks the merge.
  const passedDefaultClosed =
    buckets.failed.length > 0 || buckets.waiting.length > 0 || buckets.pending.length > 0 || expected.length > 0;
  const isOpen = (id: string, defaultClosed = false) =>
    defaultClosed ? closedGroups.has(id) : !closedGroups.has(id);

  const row = (c: PrCheck, i: number, failed = false) => {
    const key = `${c.name}-${i}`;
    const disclosure = failed && expandable(c);
    const reasonOpen = disclosure && openReasons.has(c.name);
    const reasonId = `${reasonIdBase}-${i}`;
    const label = (
      <>
        <span className="text-fg1 min-w-0 truncate text-xs">{c.name}</span>
        {c.required ? <Badge variant="neutral">Required</Badge> : null}
      </>
    );
    const Chevron = reasonOpen ? ChevronDown : ChevronRight;
    const line = (
      <div
        key={key}
        data-review-check={c.name}
        className={cn(
          "group hover:bg-bg1-hover flex h-9 min-w-0 items-center gap-2.5 rounded-md px-2.5 transition-colors duration-fast ease-out",
          disclosure && LIST_ROW_GROUP_FOCUS,
        )}
      >
        {disclosure ? (
          <ListRow
            data-list-row-disclosure=""
            data-review-check-disclosure=""
            aria-expanded={reasonOpen}
            aria-controls={reasonOpen ? reasonId : undefined}
            aria-description="Why it failed"
            onClick={() => toggleReason(c)}
            className={cn(LIST_ROW_IN_GROUP, "flex-1 gap-2.5 self-stretch")}
          >
            <span className="relative inline-flex size-3.5 shrink-0 items-center justify-center">
              <span className="inline-flex group-hover:invisible group-has-[[data-list-row-disclosure]:focus-visible]:invisible">
                <CheckGlyph check={c} />
              </span>
              <Chevron
                aria-hidden
                data-review-check-chevron=""
                className="text-fg2 absolute inset-0 hidden size-3.5 group-hover:block group-has-[[data-list-row-disclosure]:focus-visible]:block"
              />
            </span>
            {label}
          </ListRow>
        ) : (
          <>
            <CheckGlyph check={c} />
            {label}
            <span className="flex-1" />
          </>
        )}
        {failed && (
          <Button
            variant="ghost"
            size="compact"
            className="text-fg2 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            onClick={() => onAddToChat(fixPrompt([c]))}
          >
            Add to chat
          </Button>
        )}
        <span className="text-fg3 text-3xxs shrink-0 leading-4 tabular-nums">
          {checkDuration(c)}
        </span>
        {c.detailsUrl && (
          <Tooltip label="Open logs">
            <IconButton asChild size="compact" label="Open logs" className="text-fg3 shrink-0">
              <a href={c.detailsUrl} target="_blank" rel="noreferrer">
                <ArrowUpRight aria-hidden />
              </a>
            </IconButton>
          </Tooltip>
        )}
      </div>
    );
    if (!disclosure) return line;
    const details = reasonOpen ? checkDetails(c, checkAnnotations) : null;
    return (
      <div key={key} className="flex min-w-0 flex-col">
        {line}
        {details && (
          <div className="flex min-w-0 gap-2.5 px-2.5 pb-2">
            <span aria-hidden className="size-3.5 shrink-0" />
            <p
              id={reasonId}
              data-review-check-reason=""
              data-review-check-details={details.state}
              role="status"
              aria-live="polite"
              aria-busy={details.state === "loading" || undefined}
              className={cn(
                "m-0 min-w-0 text-xs break-words whitespace-pre-line",
                details.state === "reason" ? "text-fg2" : "text-fg3",
              )}
            >
              {details.text}
            </p>
          </div>
        )}
      </div>
    );
  };

  const rerun =
    onRerunFailed && buckets.failed.some((c) => c.rerunnable) ? onRerunFailed : undefined;
  return (
    <>
      {(data.checks.length > 0 || expected.length > 0) && (
        <ChecksSummaryCard
          failed={buckets.failed.length}
          waiting={buckets.waiting.length}
          running={buckets.pending.length}
          expected={expected.length}
          passed={buckets.passed.length}
          onAddFailures={() => onAddToChat(fixPrompt(buckets.failed))}
          onRerunFailed={rerun}
        />
      )}
      {(data.checks.length > 0 || expected.length > 0) && (
        <div className="-mx-2.5 flex min-w-0 flex-col gap-1">
          {buckets.failed.length > 0 && (
            <section aria-label="Failed checks">
              <GroupHeader
                label="Failed"
                count={buckets.failed.length}
                open={isOpen("failed")}
                onToggle={() => toggle("failed")}
              />
              {isOpen("failed") && buckets.failed.map((c, i) => row(c, i, true))}
            </section>
          )}
          {buckets.waiting.length > 0 && (
            <section aria-label="Checks waiting for approval">
              <GroupHeader
                label="Waiting for approval"
                count={buckets.waiting.length}
                open={isOpen("waiting")}
                onToggle={() => toggle("waiting")}
              />
              {isOpen("waiting") && buckets.waiting.map((c, i) => row(c, i))}
            </section>
          )}
          {expected.length > 0 && (
            <section aria-label="Expected checks">
              <GroupHeader
                label="Expected"
                count={expected.length}
                open={isOpen("expected")}
                onToggle={() => toggle("expected")}
              />
              {isOpen("expected") &&
                expected.map((check) => (
                  <div
                    key={check.name}
                    data-review-check-expected={check.name}
                    className="flex h-9 min-w-0 items-center gap-2.5 rounded-md px-2.5"
                  >
                    <CircleDashed aria-hidden className="text-fg3 size-3.5 shrink-0" />
                    <span className="text-fg1 min-w-0 truncate text-xs">{check.name}</span>
                    <Badge variant="neutral">Required</Badge>
                    <span className="flex-1" />
                    <span className="text-fg3 text-3xxs shrink-0 leading-4">Not reported yet</span>
                  </div>
                ))}
            </section>
          )}
          {buckets.pending.length > 0 && (
            <section aria-label="Running checks">
              <GroupHeader
                label="Running"
                count={buckets.pending.length}
                open={isOpen("pending")}
                onToggle={() => toggle("pending")}
              />
              {isOpen("pending") && buckets.pending.map((c, i) => row(c, i))}
            </section>
          )}
          {buckets.passed.length > 0 && (
            <section aria-label="Passed checks">
              <GroupHeader
                label="Passed"
                count={buckets.passed.length}
                open={isOpen("passed", passedDefaultClosed)}
                onToggle={() => toggle("passed")}
              />
              {isOpen("passed", passedDefaultClosed) &&
                buckets.passed.map((c, i) => row(c, i))}
            </section>
          )}
        </div>
      )}
      {data.deployments.length > 0 && (
        <ReviewSection title="Deployments" count={data.deployments.length}>
          <div className="flex min-w-0 flex-col gap-2">
            {data.deployments.map((d, i) => (
              <DeploymentCard key={`${d.environment}-${i}`} deployment={d} />
            ))}
          </div>
        </ReviewSection>
      )}
    </>
  );
}

/** What an open failed check shows: its run output's reason, else what its annotations read found. */
function checkDetails(
  c: PrCheck,
  annotations: CheckAnnotationsReader | undefined,
): { state: "reason" | "loading" | "empty" | "error"; text: string } {
  if (c.reason) return { state: "reason", text: c.reason };
  const read = c.checkRunId === undefined ? undefined : annotations?.get(c.checkRunId);
  if (!read || read.status === "loading") return { state: "loading", text: "Loading…" };
  if (read.status === "error") return { state: "error", text: "Couldn’t load details." };
  return read.reason
    ? { state: "reason", text: read.reason }
    : { state: "empty", text: "No details from GitHub." };
}

const SUMMARY_PARTS = [
  { key: "failed", label: "failed", outcome: "failed", bar: "bg-red-text" },
  { key: "waiting", label: "waiting", outcome: "waiting", bar: "bg-fg3" },
  { key: "running", label: "running", outcome: "pending", bar: "bg-yellow-text" },
  { key: "expected", label: "expected", outcome: "expected", bar: "bg-border3" },
  { key: "passed", label: "passed", outcome: "passed", bar: "bg-green-text" },
] as const;

/** Counts per state over a bar whose segments share its width by count. */
function ChecksSummaryCard({
  failed,
  waiting,
  running,
  expected,
  passed,
  onAddFailures,
  onRerunFailed,
}: {
  failed: number;
  waiting: number;
  running: number;
  expected: number;
  passed: number;
  onAddFailures: () => void;
  onRerunFailed?: () => Promise<void>;
}) {
  const [rerunning, setRerunning] = useState(false);
  const counts = { failed, waiting, running, expected, passed };
  const parts = SUMMARY_PARTS.filter((part) => counts[part.key] > 0);
  return (
    <div
      data-review-checks-summary=""
      className={cn(REVIEW_CARD, "flex flex-col gap-3 py-3 pr-2.5 pl-3.5")}
    >
      <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        {parts.map((part) => (
          <span
            key={part.key}
            data-review-checks-count={part.key}
            className="flex shrink-0 items-center gap-1.5 text-xs"
          >
            {part.outcome === "expected" ? (
              <CircleDashed aria-hidden className="text-fg3 size-3.5 shrink-0" />
            ) : (
              <OutcomeGlyph outcome={part.outcome} />
            )}
            <span className="text-fg1 font-medium tabular-nums">
              {counts[part.key]}
            </span>
            <span className="text-fg2">{part.label}</span>
          </span>
        ))}
        <span className="flex-1" />
        {failed > 0 && onRerunFailed && (
          <Button
            variant="secondary"
            size="compact"
            loading={rerunning}
            onClick={() => {
              setRerunning(true);
              void onRerunFailed().finally(() => setRerunning(false));
            }}
          >
            <RotateCw aria-hidden />
            Re-run failed
          </Button>
        )}
        {failed > 0 && (
          <Button variant="secondary" size="compact" onClick={onAddFailures}>
            Add failures to chat
          </Button>
        )}
      </div>
      <div aria-hidden className="mr-1 flex h-1 gap-0.5">
        {parts.map((part) => (
          <span
            key={part.key}
            className={cn("h-full rounded-full", part.bar)}
            style={{ flexGrow: counts[part.key] }}
          />
        ))}
      </div>
    </div>
  );
}

function DeploymentCard({ deployment: d }: { deployment: PrDeployment }) {
  const state = deploymentState(d);
  return (
    <div
      data-review-deployment={d.environment}
      className={cn(REVIEW_CARD, "flex min-h-13 items-center gap-3 py-2.5 pr-2.5 pl-3.5")}
    >
      <Globe aria-hidden className="text-fg3 size-4 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="text-fg1 min-w-0 truncate text-xs font-medium">
            {d.environment}
          </span>
          <Badge variant={state.variant}>{state.label}</Badge>
        </span>
        {d.url ? (
          <span className="text-fg3 text-3xxs truncate font-mono leading-4">
            {d.url.replace(/^https?:\/\//, "")}
          </span>
        ) : d.description ? (
          <span className="text-fg3 text-3xxs truncate leading-4">
            {d.description}
          </span>
        ) : null}
      </div>
      {d.url && (
        <Button asChild variant="ghost" size="compact" className="text-fg2 shrink-0">
          <a href={d.url} target="_blank" rel="noreferrer">
            <ArrowUpRight aria-hidden />
            Open
          </a>
        </Button>
      )}
    </div>
  );
}
