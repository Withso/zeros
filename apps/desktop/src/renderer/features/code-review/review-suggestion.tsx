import { memo, useMemo } from "react";
import { LocalLinkHtml } from "@/renderer/features/agent/local-links/text";
import { renderMarkdown } from "@/renderer/features/agent/markdown";
import { cn } from "@/renderer/shared/ui/cn";

export type ReviewBodySegment =
  | { kind: "markdown"; text: string }
  | { kind: "suggestion"; lines: string[] };

const OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*suggestion[ \t]*$/;

/** Splits GitHub's ```suggestion fences out of a comment body; an unclosed fence stays Markdown. */
export function splitReviewSuggestions(body: string): ReviewBodySegment[] {
  const lines = body.split("\n");
  const segments: ReviewBodySegment[] = [];
  let text: string[] = [];
  const flush = () => {
    if (text.some((line) => line.trim() !== "")) segments.push({ kind: "markdown", text: text.join("\n") });
    text = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const fence = OPEN.exec(lines[index]!.replace(/\r$/, ""))?.[1];
    if (!fence) {
      text.push(lines[index]!);
      continue;
    }
    const close = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*$`);
    const end = lines.findIndex((line, at) => at > index && close.test(line.replace(/\r$/, "")));
    if (end < 0) {
      text.push(lines[index]!);
      continue;
    }
    flush();
    segments.push({ kind: "suggestion", lines: lines.slice(index + 1, end).map((line) => line.replace(/\r$/, "")) });
    index = end;
  }
  flush();
  return segments;
}

/** A suggested change as a tiny diff: the lines it replaces, then the suggestion. */
function SuggestionDiff({ replaces, lines }: { replaces: string; lines: readonly string[] }) {
  return (
    <div role="group" aria-label="Suggested change" data-review-suggestion="" className="border-border1 my-2 min-w-0 overflow-hidden rounded-md border">
      <div aria-hidden className="text-fg3 border-border1 border-b px-2.5 py-1 text-3xxs leading-4">Suggested change</div>
      <div className="overflow-x-auto font-mono text-3xxs leading-5">
        {replaces.split("\n").map((line, index) => (
          <div key={`-${index}`} data-suggestion-line="removed" className="bg-red-bg text-red-on-bg flex min-w-max">
            <span aria-hidden className="w-6 shrink-0 text-center select-none">−</span>
            <span className="pr-3 whitespace-pre">{line}</span>
          </div>
        ))}
        {lines.map((line, index) => (
          <div key={`+${index}`} data-suggestion-line="added" className="bg-green-bg text-green-on-bg flex min-w-max">
            <span aria-hidden className="w-6 shrink-0 text-center select-none">+</span>
            <span className="pr-3 whitespace-pre">{line}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** A review comment's Markdown. With the thread's anchored source, a GitHub suggestion shows what it replaces;
 *  without it the suggestion stays an ordinary code block. */
export const ReviewMarkdown = memo(function ReviewMarkdown({
  body,
  replaces,
  proseClassName,
}: {
  body: string;
  replaces?: string | undefined;
  proseClassName?: string;
}) {
  const parts = useMemo(() => {
    const segments = replaces !== undefined ? splitReviewSuggestions(body) : [];
    if (!segments.some((segment) => segment.kind === "suggestion")) return [{ kind: "html" as const, html: renderMarkdown(body) }];
    return segments.map((segment) =>
      segment.kind === "markdown" ? { kind: "html" as const, html: renderMarkdown(segment.text) } : segment);
  }, [body, replaces]);
  return (
    <>
      {parts.map((part, index) =>
        part.kind === "html" ? (
          <LocalLinkHtml key={index} className={cn("zeros-md-prose", proseClassName)} html={part.html} />
        ) : (
          <SuggestionDiff key={index} replaces={replaces!} lines={part.lines} />
        ),
      )}
    </>
  );
});
