// ──────────────────────────────────────────────────────────
// MarkdownCodeBlock — a fenced code block in agent output
// ──────────────────────────────────────────────────────────
//
// Every ``` fence in the agent's reply renders through here: shiki-
// highlighted (the user's unified code theme, resolved per app variant, via
// HighlightedCode / syntax.ts) inside a bordered card (--border2) with a
// copy button that fades in on hover. Non-code "structure" fences (dir
// trees, shell transcripts, the `text` language, or no language) render
// plain but keep the same card chrome + copy affordance.
//
// The card margin + colors live in styles/global/runtime-content.css under
// `.zeros-agent-md .zeros-md-codeblock` so the chat's first/last-child
// margin resets win over them; this file owns only the layout/interaction.
// ──────────────────────────────────────────────────────────

import { memo } from "react";

import { cn } from "@/renderer/shared/ui/cn";
import { CodeBlockCopyButton } from "@/renderer/shared/ui/primitives/elements/code-block";
import { Toolbar } from "@/renderer/shared/ui/primitives/toolbar";
import { DiagramBlock, isDiagram } from "./diagram-block";
import { useBlockRun, type RunnableText } from "../../command-runs/block-run";
import { HighlightedCode } from "./highlighted-code";

export const MarkdownCodeBlock = memo(function MarkdownCodeBlock({
  code,
  lang,
  writing = false,
  open,
  index = 0,
  runs,
}: {
  code: string;
  lang: string;
  /** The agent has not finished this block. */
  writing?: boolean;
  /** Its last line isn't written yet. */
  open?: boolean;
  /** Its place among the blocks of its text. */
  index?: number;
  /** The text it stands in, where its commands can run. */
  runs?: RunnableText;
}) {
  // Drop a single trailing newline so the card never shows an empty last row.
  const body = code.endsWith("\n") ? code.slice(0, -1) : code;

  const run = useBlockRun(runs, { code: body, lang, open, index });

  const content = (
    <HighlightedCode
      code={body}
      lang={lang || "text"}
      className="text-fg1 overflow-x-auto px-4 py-3 font-code text-xs leading-5 [&_code]:!bg-transparent [&_pre]:!bg-transparent"
    />
  );

  return (<>
    <div className={cn(
      "zeros-md-codeblock group/md-code border-border2 bg-bg2 relative overflow-hidden rounded-lg border",
      /^[\w+-]+$/.test(lang) && `language-${lang}`,
    )}>
      {/* A one-button inline floating group (P12), like every group that
          floats over chat content. */}
      <Toolbar
        size="inline"
        aria-label="Code block actions"
        className={cn("absolute top-2 right-2 z-10 opacity-0 transition-opacity duration-base group-hover/md-code:opacity-100 focus-within:opacity-100 has-[[aria-expanded=true]]:opacity-100", run?.active && "opacity-100")}
      >
        {run?.button}
        <CodeBlockCopyButton text={body} className="size-5 rounded-sm" />
      </Toolbar>
      {isDiagram(lang) ? <DiagramBlock code={body} writing={writing}>{content}</DiagramBlock> : content}
    </div>
    {run?.box}
  </>);
});
