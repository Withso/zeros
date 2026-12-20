import { memo, useMemo } from "react";

import { cn } from "@/renderer/shared/ui/cn";
import { renderMarkdown } from "./markdown";
import { LocalLinkHtml } from "./local-links/text";

/** An agent's question as chat Markdown at card size: inline formatting,
 *  lists, code and line breaks; no headings or images. */
export const QuestionMarkdown = memo(function QuestionMarkdown({
  text,
  className,
  workspaceCwd,
}: {
  text: string;
  className?: string;
  workspaceCwd?: string | null;
}) {
  const html = useMemo(
    () => renderMarkdown(text, { breaks: true, headings: false, images: false }),
    [text],
  );
  return (
    <LocalLinkHtml
      className={cn("zeros-agent-md zeros-agent-md--compact", className)}
      html={html}
      workspaceCwd={workspaceCwd}
    />
  );
});
