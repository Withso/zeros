import React, { useMemo } from "react";
import { LocalLinkHtml } from "@/renderer/features/agent/local-links/text";
import { renderMarkdown } from "@/renderer/features/agent/markdown";

export function ReviewDescriptionMarkdown({
  body,
  baseRepositoryPrivate,
}: {
  body: string;
  baseRepositoryPrivate?: boolean;
}) {
  const html = useMemo(
    () => renderMarkdown(body, { githubVideos: baseRepositoryPrivate === false }),
    [body, baseRepositoryPrivate],
  );
  return (
    <div
      onErrorCapture={({ target }) => {
        if (target instanceof HTMLVideoElement && target.nextElementSibling instanceof HTMLAnchorElement)
          target.nextElementSibling.hidden = false;
      }}
    >
      <LocalLinkHtml className="zeros-md-prose text-sm" html={html} />
    </div>
  );
}
