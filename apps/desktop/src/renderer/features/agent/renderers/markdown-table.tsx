import { useRef, type HTMLAttributes } from "react";

import { CodeBlockCopyButton } from "@/renderer/shared/ui/primitives/elements/code-block";
import { Toolbar } from "@/renderer/shared/ui/primitives/toolbar";
import { renderedMarkdown } from "../chat-selection-markdown";

/** A rendered table in its sideways scroller, with a copy button on its top
 *  edge: above the heading's text, and outside the scroller so it stays put. */
export function MarkdownTable({
  source,
  growing,
  ...content
}: {
  /** The table's own Markdown; empty when only the rendered table is at hand. */
  source: string;
  growing: boolean;
} & Pick<HTMLAttributes<HTMLDivElement>, "children" | "dangerouslySetInnerHTML">) {
  const table = useRef<HTMLDivElement>(null);
  return (
    <div className="zeros-md-table group/md-table">
      <div className="relative">
        {!growing && (
          <Toolbar
            size="inline"
            aria-label="Table actions"
            className="pointer-events-none absolute -top-4 right-2 z-1 opacity-0 transition-opacity duration-base select-none group-hover/md-table:pointer-events-auto group-hover/md-table:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100"
          >
            <CodeBlockCopyButton
              label="Copy table"
              text={() => source || renderedMarkdown(table.current!)}
              className="size-5 rounded-sm"
            />
          </Toolbar>
        )}
        <div ref={table} className="zeros-md-table-wrap" {...content} />
      </div>
    </div>
  );
}
