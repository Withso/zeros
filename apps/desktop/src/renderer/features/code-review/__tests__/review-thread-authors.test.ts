// @vitest-environment jsdom
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrInlineReview } from "@zeros/protocol/github-review";
import { githubReviewItems, githubReviewThreadItem } from "../github-review-model";
import { InlineReviewThread } from "../inline-review-thread";
import { ReviewDraftStore } from "../review-draft-store";
import type {
  CodeReviewOperations,
  CodeReviewThreadItem,
} from "../review-thread-model";

const anchor = {
  path: "src/auth.ts",
  side: "new" as const,
  startLine: 4,
  endLine: 6,
  revision: "rev-1",
};
const operations = {
  create: vi.fn(),
  reply: vi.fn(),
  setResolved: vi.fn(),
  deleteComment: vi.fn().mockResolvedValue(undefined),
} as unknown as CodeReviewOperations;
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function render(
  thread: CodeReviewThreadItem,
  viewerActorId?: string,
  localViewerActorId?: string,
  settings?: { operations?: CodeReviewOperations; drafts?: ReviewDraftStore },
) {
  await act(async () =>
    root.render(
      createElement(InlineReviewThread, {
        thread,
        operations: settings?.operations ?? operations,
        drafts: settings?.drafts ?? new ReviewDraftStore(),
        active: true,
        viewerActorId,
        localViewerActorId,
      }),
    ),
  );
  return host.querySelector("[data-review-thread]") as HTMLElement;
}

const deleteButton = (scope: ParentNode) =>
  scope.querySelector<HTMLButtonElement>('button[aria-label="Delete comment"]');
const dialogButton = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
  .find(button => button.textContent === label)!;

function thread(
  source: CodeReviewThreadItem["source"],
  author: CodeReviewThreadItem["comments"][number]["author"],
  extra: Partial<CodeReviewThreadItem> = {},
): CodeReviewThreadItem {
  return {
    id: `${source}-thread`,
    source,
    anchor,
    comments: [{ id: "c1", author, body: "Check the role.", createdAt: 10 }],
    resolved: false,
    version: 1,
    canReply: source !== "check",
    ...extra,
  };
}

describe("closing a thread composer with Escape", () => {
  const author = { id: "human:viewer", name: "Viewer", kind: "human" as const };
  const item = thread("workspace", author, { canResolve: true });

  it.each([
    ["Reply", "A reply"],
    ["Edit comment", "Changed wording"],
    ["Edit comment", null],
  ] as const)("restores %s only with unsent changes (%s)", async (action, body) => {
    const drafts = new ReviewDraftStore();
    const show = () => render(item, author.id, undefined, {
      drafts, operations: { ...operations, editComment: vi.fn() },
    });
    const section = await show();
    const open = () => act(async () => section.querySelector<HTMLButtonElement>(`button[aria-label="${action}"]`)!.click());
    const input = () => host.querySelector("textarea");
    await open();
    const textarea = input()!;
    expect(textarea.value).toBe(action === "Reply" ? "" : "Check the role.");
    if (body) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, body);
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(input()).toBeNull();
    expect(section.textContent).toContain("Check the role.");
    if (body) {
      await open();
      expect(input()?.value).toBe(body);
    }
    await act(async () => root.render(null));
    await show();
    expect(input()?.value ?? null).toBe(body);
  });
});

describe("comment authors", () => {
  it("shows You with the original initials for this Mac's signed-out author only", async () => {
    const localAuthor = { id: "human:local:device", name: "Local reviewer 1A2B3C4D", kind: "human" as const };
    const item = thread("workspace", localAuthor);
    const foreign = { ...item.comments[0]!, id: "foreign", author: { ...localAuthor, id: "human:local:another-device" } };
    const section = await render({ ...item, comments: [...item.comments, foreign] }, "human:signed-in", localAuthor.id);
    const [mine, other] = section.querySelectorAll("article");
    expect(mine!.textContent).toContain("You");
    expect(mine!.textContent).not.toContain(localAuthor.name);
    expect(mine!.querySelector("[data-slot=avatar]")?.textContent).toBe("LR");
    expect(mine!.querySelector('[title="Local reviewer 1A2B3C4D"]')?.textContent).toBe("You");
    expect(other!.textContent).toContain(localAuthor.name);
  });

  it("places Delete comment immediately after Resolve for the viewer's workspace comment", async () => {
    const author = { id: "human:viewer", name: "Viewer", kind: "human" as const };
    const item = thread("workspace", author, { canResolve: true, commentCount: 2 });
    const section = await render(item, author.id);
    const button = deleteButton(section);
    expect(button?.previousElementSibling?.textContent).toBe("Resolve");
    button!.focus();
    await act(async () => button!.click());
    expect(operations.deleteComment).not.toHaveBeenCalled();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Delete comment?");
    expect(dialog.textContent).toContain("This removes it for everyone.");
    expect(dialog.textContent).toContain("Replies stay.");
    expect(document.activeElement).toBe(dialogButton("Cancel"));
    await act(async () => dialogButton("Cancel").click());
    await vi.waitFor(() => expect(document.activeElement).toBe(button));
    await act(async () => button!.click());
    await act(async () => dialogButton("Delete").click());
    expect(operations.deleteComment).toHaveBeenCalledWith(item, item.comments[0]!.id);
    await vi.waitFor(() => expect(document.activeElement).toBe(section));
  });

  it("uses the inline action to delete your own reply written while signed out", async () => {
    const author = { id: "human:other", name: "Other reviewer", kind: "human" as const };
    const item = thread("workspace", author, { canResolve: true });
    const offline = { ...item.comments[0]!, id: "offline", author: { ...author, id: "human:offline", name: "Local reviewer ABC12345" } };
    item.comments = [...item.comments, offline];
    const section = await render(item, "human:signed-in", offline.author.id);
    const replyDelete = deleteButton(section.querySelectorAll("article")[1]!);
    expect(section.querySelectorAll('button[aria-label="Delete comment"]')).toHaveLength(1);
    expect(replyDelete?.classList.contains("size-5")).toBe(true);
    await act(async () => replyDelete!.click());
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Replies stay.");
    await act(async () => dialogButton("Delete").click());
    expect(operations.deleteComment).toHaveBeenCalledWith(item, offline.id);
  });

  it("moves focus back to the surrounding code when the sole comment is deleted", async () => {
    const author = { id: "human:viewer", name: "Viewer", kind: "human" as const };
    const item = thread("workspace", author, { canResolve: true });
    const surface = (discussion?: ReturnType<typeof createElement>) =>
      createElement("div", { tabIndex: 0 }, discussion);
    const remove = vi.fn(async () => {
      flushSync(() => root.render(surface()));
    });
    await act(async () => root.render(surface(createElement(InlineReviewThread, {
      thread: item, operations: { ...operations, deleteComment: remove },
      drafts: new ReviewDraftStore(), active: true, viewerActorId: author.id,
    }))));
    const code = host.firstElementChild!;
    await act(async () => deleteButton(code)!.click());
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Replies stay.");
    await act(async () => dialogButton("Delete").click());
    expect(remove).toHaveBeenCalledWith(item, item.comments[0]!.id);
    expect(code.querySelector("[data-review-thread]")).toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(code));
  });

  it("hides delete without the capability and on every GitHub discussion", async () => {
    const author = { id: "human:viewer", name: "Viewer", kind: "human" as const };
    expect(deleteButton(await render(
      thread("workspace", author, { canResolve: true }), author.id, undefined,
      { operations: { ...operations, deleteComment: undefined } },
    ))).toBeNull();
    expect(deleteButton(await render(thread("github", author, { canResolve: true }), author.id))).toBeNull();
  });

  it("keeps a peer draft selectable in the deleted discussion and clears it on Cancel", async () => {
    const drafts = new ReviewDraftStore();
    drafts.setBody("reply:workspace:workspace-thread", "Keep this text");
    const section = await render(thread("workspace", { id: "human:other", name: "Other", kind: "human" }, {
      deleted: true, canReply: false, comments: [],
    }), "human:viewer", undefined, { drafts });
    expect(section.textContent).toContain("Discussion deleted");
    expect(section.querySelector("textarea")?.value).toBe("Keep this text");
    expect(section.querySelector("button[type=submit]")).toBeNull();
    const cancel = [...section.querySelectorAll("button")].find(button => button.textContent === "Cancel")!;
    await act(async () => cancel.click());
    expect(drafts.getSnapshot("reply:workspace:workspace-thread").body).toBe("");
  });

  it.each(["human", "agent", "integration"] as const)("keeps Resolve alone for a different %s author", async (kind) => {
    const section = await render(thread("workspace", { id: "foreign", name: "Other", kind }, { canResolve: true }), "human:viewer");
    expect(section.querySelector("button")?.textContent).toBe("Resolve");
    expect(section.querySelector('button[aria-label="Delete comment"]')).toBeNull();
  });
  it("keeps a GitHub author's sanitised avatar on the thread comment", () => {
    const comment = {
      id: "comment-1",
      databaseId: 21,
      body: "Check role.",
      url: "https://github.com/org/repo/pull/7#discussion_r21",
      createdAt: 10,
      updatedAt: 20,
      commitSha: "b".repeat(40),
    };
    const review = {
      threads: [
        {
          id: "thread-1",
          path: "src/auth.ts",
          side: "RIGHT",
          startLine: 4,
          line: 6,
          originalStartLine: 4,
          originalLine: 6,
          isOutdated: false,
          isResolved: false,
          canResolve: true,
          canUnresolve: false,
          commentsTruncated: false,
          comments: [
            {
              ...comment,
              author: {
                login: "priya",
                kind: "human",
                avatarUrl: "https://avatars.githubusercontent.com/u/1",
              },
            },
            {
              ...comment,
              id: "comment-2",
              author: { login: "coderabbitai", kind: "bot", avatarUrl: null },
            },
          ],
        },
      ],
    } as unknown as PrInlineReview;
    const item = githubReviewThreadItem(review.threads[0]!, "rev-1");
    expect(item.comments[0]!.author).toMatchObject({
      name: "priya",
      kind: "human",
      avatarUrl: "https://avatars.githubusercontent.com/u/1",
    });
    expect(item.comments[1]!.author).not.toHaveProperty("avatarUrl");
    // A new photo alone gives the thread a new version, so it re-renders.
    const [first, ...rest] = review.threads[0]!.comments;
    const changed = githubReviewThreadItem(
      {
        ...review.threads[0]!,
        comments: [
          { ...first!, author: { ...first!.author, avatarUrl: "https://avatars.githubusercontent.com/u/2" } },
          ...rest,
        ],
      },
      "rev-1",
    );
    expect(changed.version).not.toBe(item.version);
  });

  it("drops the date of a comment whose stored time is out of range instead of throwing", async () => {
    const section = await render(
      thread("workspace", { id: "u1", name: "Priya", kind: "human" }, {
        comments: [{ id: "c1", author: { id: "u1", name: "Priya", kind: "human" }, body: "Check the role.", createdAt: 8.65e15 }],
      }),
    );
    expect(section.textContent).toContain("Check the role.");
    expect(section.querySelector("time")).toBeNull();
  });

  it("gives an agent its mark on a rounded square and an Agent badge, without the provider", async () => {
    const section = await render(
      thread("workspace", {
        id: "agent:claude:1",
        name: "Claude",
        kind: "agent",
        provider: "claude",
      }),
    );
    const article = section.querySelector("article")!;
    const avatar = article.firstElementChild as HTMLElement;
    expect(avatar.className).toContain("rounded-md");
    expect(avatar.querySelector("svg, span[data-agent-icon], img")).not.toBeNull();
    expect(article.textContent).toContain("Agent");
    expect(article.textContent).not.toContain("claude");
    expect(article.textContent).not.toContain("Human");
  });

  it("draws people in a circle and review apps on a rounded square with a Bot badge", async () => {
    const person = await render(
      thread("github", { id: "github:priya", name: "Priya Shah", kind: "human" }),
    );
    const personAvatar = person.querySelector("article [data-slot=avatar]")!;
    expect(personAvatar.className).toContain("rounded-full");
    expect(personAvatar.textContent).toBe("PS");
    expect(person.querySelector("article")!.textContent).not.toContain("Bot");

    const bot = await render(
      thread("github", {
        id: "github:coderabbitai",
        name: "coderabbitai",
        kind: "integration",
      }),
    );
    expect(bot.querySelector("article [data-slot=avatar]")!.className).toContain(
      "rounded-md",
    );
    expect(bot.querySelector("article")!.textContent).toContain("Bot");
  });

  it("puts a check's severity icon in the avatar slot and its pill in the comment row", async () => {
    const section = await render(
      thread(
        "check",
        { id: "check:typecheck", name: "Typecheck", kind: "integration" },
        { severity: "failure" },
      ),
    );
    expect(section.getAttribute("aria-label")).toBe(
      "Check annotation on New lines 4–6",
    );
    const slot = section.querySelector("article")!.firstElementChild!;
    expect(slot.className).toContain("text-red-text");
    expect(slot.querySelector("svg")).not.toBeNull();
    expect(section.querySelector("[data-slot=avatar]")).toBeNull();
    expect(section.textContent).toContain("failure");
    expect(section.textContent).not.toContain("Check annotation");
  });

  it("offers the reply as a field beside the viewer's avatar", async () => {
    const section = await render(
      thread("workspace", { id: "human:1", name: "Alex Morgan", kind: "human" }),
    );
    const reply = section.querySelector<HTMLButtonElement>(
      'button[aria-label="Reply"]',
    )!;
    expect(reply.textContent).toBe("Reply…");
    expect(reply.previousElementSibling!.querySelector("[data-slot=avatar]")).not.toBeNull();
    await act(async () => reply.click());
    const textarea = section.querySelector("textarea");
    expect(textarea).not.toBeNull();
    expect(document.activeElement).toBe(textarea);
  });

  it("shows the GitHub account a GitHub reply posts as beside Reply", async () => {
    const review = {
      headSha: "b".repeat(40),
      baseSha: "a".repeat(40),
      threads: [
        {
          id: "thread-viewer",
          path: "src/auth.ts",
          side: "RIGHT",
          startLine: 4,
          line: 6,
          originalStartLine: 4,
          originalLine: 6,
          isOutdated: false,
          isResolved: false,
          canResolve: true,
          canUnresolve: false,
          commentsTruncated: false,
          comments: [
            {
              id: "comment-viewer",
              databaseId: 31,
              body: "Check role.",
              url: null,
              createdAt: 10,
              updatedAt: 20,
              commitSha: "b".repeat(40),
              author: { login: "sam", kind: "human", avatarUrl: null },
            },
          ],
        },
      ],
      annotations: [],
      threadsTruncated: false,
      annotationsTruncated: false,
      annotationError: null,
      viewer: { login: "priya-gh", avatarUrl: "https://avatars.githubusercontent.com/u/9" },
    } as unknown as PrInlineReview;
    const target = { workspaceId: "ws", prNumber: 7 };
    const [item] = githubReviewItems(review, target);
    expect(item!.replyAs).toEqual({
      name: "priya-gh",
      avatarUrl: "https://avatars.githubusercontent.com/u/9",
    });
    const section = await render(item!);
    const reply = section.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!;
    expect(reply.previousElementSibling!.textContent).toBe("PG");
    // Another account makes a new version, so the open thread re-renders.
    const [other] = githubReviewItems(
      { ...review, threads: review.threads.map((t) => ({ ...t })), viewer: { login: "sam", avatarUrl: null } },
      target,
    );
    expect(other!.version).not.toBe(item!.version);
  });

  it("shows no avatar beside a GitHub reply when the posting account is unknown", async () => {
    const section = await render(
      thread(
        "github",
        { id: "github:sam", name: "sam", kind: "human" },
        { replyAs: null },
      ),
    );
    const reply = section.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!;
    expect(reply.previousElementSibling?.querySelector("[data-slot=avatar]") ?? null).toBeNull();
  });

  it("shows a person's photo once it has loaded", async () => {
    // jsdom never loads images; Radix shows one when it reports complete.
    const spies = [
      vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true),
      vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(20),
    ];
    try {
      const avatarUrl = "https://avatars.githubusercontent.com/u/1";
      const section = await render(
        thread("github", { id: "github:priya", name: "priya", kind: "human", avatarUrl }),
      );
      expect(section.querySelector("[data-slot=avatar-image]")?.getAttribute("src")).toBe(avatarUrl);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
