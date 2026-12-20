// A GitHub Actions job's log under its check row: the last lines, Show all for the rest that was read, and Copy.

import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Copy } from "lucide-react";

import { Button, IconButton, Tooltip } from "@/renderer/shared/ui/primitives";
import { SkeletonLine } from "@/renderer/shared/ui/primitives/skeleton";
import { cn } from "@/renderer/shared/ui/cn";
import type { CheckLogState } from "./review-check-annotations";
import { copyWithToast } from "../../pr/copy-with-toast";

/** Lines shown before Show all. */
export const CHECK_LOG_PREVIEW_LINES = 300;

export interface CheckLogLine {
  text: string;
  tone?: "error" | "warning";
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;
const MARKER = /^(?:##\[(group|endgroup|error|warning|notice|debug|command|section)\]|\[(command)\])/;
const MARKER_LABEL: Record<string, string> = { error: "Error: ", warning: "Warning: ", notice: "Notice: ", debug: "Debug: ", command: "$ " };

/** A raw GitHub Actions log as readable lines: no timestamps or terminal colour codes, its workflow markers as words,
 * and its errors and warnings marked. */
export function checkLogLines(raw: string): CheckLogLine[] {
  const lines: CheckLogLine[] = [];
  for (const source of raw.replace(/^\uFEFF/, "").split("\n")) {
    let text = source.replace(/\r$/, "").replace(TIMESTAMP, "").replace(ANSI, "");
    const match = MARKER.exec(text);
    const marker = match?.[1] ?? match?.[2];
    if (marker === "endgroup") continue;
    if (marker) text = (MARKER_LABEL[marker] ?? "") + text.replace(MARKER, "");
    lines.push(marker === "error" || marker === "warning" ? { text, tone: marker } : { text });
  }
  while (lines.length && !lines[lines.length - 1]!.text.trim()) lines.pop();
  return lines;
}

const NOTE = "text-fg3 m-0 flex min-h-6 items-center gap-2 text-xs";

/** What an open check's log read shows: a quiet placeholder while it loads, then the log or why there is none. */
export function CheckLogPanel({
  id,
  state,
  onRetry,
}: {
  id?: string;
  state: CheckLogState | undefined;
  onRetry: () => void;
}) {
  if (!state || state.status === "loading")
    return (
      <div id={id} data-review-check-log="loading" aria-busy="true" aria-label="Log" className="bg-bg2 flex flex-col gap-2.5 rounded-lg px-3 py-3">
        <SkeletonLine className="h-3 w-3/4" />
        <SkeletonLine className="h-3 w-1/2" />
        <SkeletonLine className="h-3 w-2/3" />
      </div>
    );
  if (state.status === "error")
    return (
      <p id={id} data-review-check-log="error" role="status" className={NOTE}>
        Couldn’t load the log.
        <Button variant="ghost" size="compact" className="text-fg2" onClick={onRetry}>
          Try again
        </Button>
      </p>
    );
  if (state.value.log === null)
    return (
      <p id={id} data-review-check-log="too-large" role="status" className={NOTE}>
        This log is too large to show here.
      </p>
    );
  return <LoadedCheckLog id={id} log={state.value.log} truncated={state.value.truncated} />;
}

function LoadedCheckLog({ id, log, truncated }: { id?: string; log: string; truncated: boolean }) {
  const lines = useMemo(() => checkLogLines(log), [log]);
  const [all, setAll] = useState(false);
  const shown = all ? lines : lines.slice(-CHECK_LOG_PREVIEW_LINES);
  const scroller = useRef<HTMLDivElement>(null);
  // A log reads from its end, where a failure is.
  useLayoutEffect(() => {
    const node = scroller.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [lines, all]);
  if (lines.length === 0)
    return (
      <p id={id} data-review-check-log="empty" role="status" className={NOTE}>
        No output.
      </p>
    );
  const partial = truncated || shown.length < lines.length;
  const count = shown.length.toLocaleString();
  return (
    <div id={id} data-review-check-log="loaded" className="bg-bg2 flex min-w-0 flex-col rounded-lg">
      <div className="text-fg3 text-3xxs flex h-8 min-w-0 shrink-0 items-center gap-1.5 pr-1 pl-3 leading-4">
        <span data-review-check-log-count="" className="min-w-0 truncate tabular-nums">
          {partial ? `Last ${count} ${shown.length === 1 ? "line" : "lines"}` : `${count} ${shown.length === 1 ? "line" : "lines"}`}
        </span>
        {shown.length < lines.length && (
          <Button variant="ghost" size="compact" className="text-fg2" onClick={() => setAll(true)}>
            Show all
          </Button>
        )}
        <span className="flex-1" />
        <Tooltip label="Copy log">
          <IconButton
            size="compact"
            label="Copy log"
            className="text-fg3"
            onClick={() => copyWithToast(lines.map((line) => line.text).join("\n"), "log")}
          >
            <Copy aria-hidden />
          </IconButton>
        </Tooltip>
      </div>
      <div
        ref={scroller}
        tabIndex={0}
        aria-label="Log"
        className="focus-visible:outline-accent max-h-80 min-w-0 overflow-auto rounded-b-lg px-3 pb-2.5 focus-visible:outline-1 focus-visible:-outline-offset-1"
      >
        <pre className="text-fg2 text-3xxs m-0 font-mono leading-4.5 break-words whitespace-pre-wrap">
          {shown.map((line, index) => (
            <span
              key={lines.length - shown.length + index}
              className={cn(
                "block min-h-4.5",
                line.tone === "error" && "text-red-text",
                line.tone === "warning" && "text-yellow-text",
              )}
            >
              {line.text}
            </span>
          ))}
        </pre>
      </div>
    </div>
  );
}
