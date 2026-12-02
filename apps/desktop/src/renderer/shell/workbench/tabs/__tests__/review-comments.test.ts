// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ReviewCommentItem } from "../../../../features/code-review/review-comment-reference";
import { CommentsSection, ReviewCommentsSkeleton } from "../review-comments";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const comment = (key: string, title: string): ReviewCommentItem => ({
  reference: {
    kind: "pr-comment",
    key,
    prNumber: 1,
    author: { name: "Reviewer", avatarUrl: null, bot: false },
    createdAt: 0,
    url: null,
    title,
    body: title,
    resolved: false,
  },
  source: "conversation",
  replies: [],
  fullBody: title,
});

const render = (props: { items?: readonly ReviewCommentItem[]; loading?: boolean; incomplete?: boolean }) =>
  renderToString(
    createElement(CommentsSection, { items: [], owner: "ws", prNumber: 1, cwd: "/repo", snapshotKey: "github:ws:/repo:1", onAddToChat: () => {}, ...props }),
  );

describe("Comments read state", () => {
  it("uses dim skeletons and hides loading borders without changing their space", () => {
    const html = renderToString(createElement(ReviewCommentsSkeleton));
    const cardClass = html.match(/data-review-comments-skeleton="" aria-busy="true" class="([^"]+)"/)?.[1] ?? "";
    const rowClass = html.match(/<div aria-hidden="true" class="([^"]+)"/)?.[1] ?? "";
    expect(cardClass).toContain("border-transparent");
    expect(cardClass.split(/\s+/)).toContain("border");
    expect(cardClass).not.toContain("border-border2");
    expect(rowClass).toContain("border-t");
    expect(rowClass).toContain("border-transparent");
    expect(rowClass).not.toContain("border-border1");
    expect(html).toContain('data-slot="skeleton"');
    expect(html).toContain("bg-bg2/40");
  });

  it("never calls an unread or partly read list empty", () => {
    expect(render({ loading: true })).toContain('aria-busy="true"');
    expect(render({ incomplete: true })).toContain("may be incomplete");
    expect(render({ incomplete: true })).not.toContain("No comments yet");
    expect(render({})).toContain("No comments yet.");
  });

  it("keeps a partial cold-load list out of the Overview until its reads settle", () => {
    const html = render({ items: [comment("early", "Early partial comment")], loading: true });
    expect(html).not.toContain("Early partial comment");
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("data-review-comments-skeleton");
  });

  it.each(["personal-workspace", "organization-local-workspace", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"])(
    "retains complete comments only while an exact-key refresh is active for %s",
    (workspaceId) => {
      const container = document.createElement("div");
      const root = createRoot(container);
      const props = (items: readonly ReviewCommentItem[], loading: boolean, incomplete = false) => ({
        items,
        loading,
        incomplete,
        owner: workspaceId,
        prNumber: 1,
        cwd: "/repo",
        snapshotKey: `github:${workspaceId}:1`,
        onAddToChat: () => {},
      });
      act(() => root.render(createElement(CommentsSection, props([comment("confirmed", "Confirmed comment")], false))));
      expect(container.textContent).toContain("Confirmed comment");
      act(() => root.render(createElement(CommentsSection, props([comment("partial-error", "Incomplete error snapshot")], false, true))));
      expect(container.textContent).toContain("Incomplete error snapshot");
      expect(container.textContent).not.toContain("Confirmed comment");
      expect(container.textContent).toContain("may be incomplete");
      act(() => root.render(createElement(CommentsSection, props([comment("partial", "Partial refresh comment")], true))));
      expect(container.textContent).toContain("Confirmed comment");
      expect(container.textContent).not.toContain("Partial refresh comment");
      act(() => root.unmount());
      const remounted = createRoot(container);
      act(() => remounted.render(createElement(CommentsSection, props([comment("partial", "Partial refresh comment")], true))));
      expect(container.textContent).toContain("Confirmed comment");
      expect(container.textContent).not.toContain("Partial refresh comment");
      act(() => remounted.unmount());
    },
  );
});
