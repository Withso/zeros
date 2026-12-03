import React, { useMemo } from "react";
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
      className="zeros-md-prose text-sm"
      onErrorCapture={({ target }) => {
        if (target instanceof HTMLVideoElement && target.nextElementSibling instanceof HTMLAnchorElement)
          target.nextElementSibling.hidden = false;
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
