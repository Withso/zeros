import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { LocalLinkSnapshot } from "../../../platform/local-link-snapshot";
import type { Workspace } from "../../../platform/git";
import type { ChatRowWire } from "../agent-history-client";
import {
  localLinkIndex,
  localLinkSourceEnabled,
  localLinkSpans,
} from "../local-links/model";
import {
  LocalLinksContext,
  type LocalLinksContextValue,
} from "../local-links/context";
import { LocalNoteRow } from "../local-links/note-row";
import { LocalLinkPill } from "../local-links/pill";
import { LocalLinkHtml, LocalLinkText } from "../local-links/text";
import { TextMessage } from "../renderers/text-message";
import { TurnPromptHeader } from "../turn-container";
import type { RendererContext } from "../renderers/types";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import type { ChatThread } from "../../../state/store";

vi.mock("../markdown", () => ({
  renderMarkdownSegments: (text: string) => [{ type: "html", html: text }],
  fileRefPath: () => null,
}));

const workspace = (
  id = "ws_child",
  extra: Partial<Workspace> = {},
): Workspace =>
  ({
    id,
    repoRoot: "/repo",
    path: "/worktrees/child",
    repoSlug: "repo",
    branch: "child",
    organizationId: null,
    placement: "local",
    archivedAt: null,
    ...extra,
  }) as Workspace;
const chat = (
  id: string,
  agentId = "codex",
  extra: Partial<ChatRowWire> = {},
): ChatRowWire =>
  ({
    id,
    agentId,
    title: `${agentId} review`,
    folder: "/repo",
    archived: false,
    kind: "chat",
    ...extra,
  }) as ChatRowWire;
const snapshot: LocalLinkSnapshot = {
  projects: [
    {
      id: "canonical",
      name: "Project",
      repoRoot: "/repo",
      repoSlug: "repo",
      originUrl: null,
      addedAt: 1,
    },
  ],
  workspaces: [
    workspace(),
    workspace("ws_org", { path: "/repo/org", organizationId: "organization" }),
    workspace("ws_archived", { path: "/repo/archived", archivedAt: 1 }),
    workspace("ws_cloud", { path: "/repo/cloud-placed", placement: "cloud" }),
  ],
  chats: [
    chat("codex"),
    chat("claude", "claude"),
    chat("cursor", "cursor"),
    chat("org", "claude", { folder: "/repo/org" }),
    chat("cloud", "claude", { folder: "cloud://org/foreign" }),
    chat("archived", "codex", { archived: true }),
  ],
};
const index = localLinkIndex(snapshot, []);
const context: LocalLinksContextValue = {
  enabled: true,
  scheme: "zeros-dev",
  index,
  navigate: vi.fn(),
};
const render = (element: ReturnType<typeof h>, value = context) =>
  renderToStaticMarkup(
    h(TooltipProvider, null, h(LocalLinksContext.Provider, { value }, element)),
  );

describe("Local link identity and presentation", () => {
  it("indexes canonical folder ids, live titles and exact folder ownership once", () => {
    const live = [chat("codex", "codex", { title: "Renamed" }) as ChatThread];
    const first = localLinkIndex(snapshot, live);
    expect(localLinkIndex(snapshot, live)).toBe(first);
    expect(first.chats.get("codex")?.label).toBe("Renamed");
    expect(first.workspaces.get("folder:canonical")).toMatchObject({
      available: true,
      label: "Project",
    });
    expect(first.workspaces.has("local-main")).toBe(false);
    expect(first.allowsFolder("/repo/subdir")).toBe(true);
    expect(first.allowsFolder("/repo/org/nested")).toBe(false);
    expect(first.allowsFolder("/repo/archived")).toBe(false);
    expect(
      localLinkIndex(snapshot, [
        chat("codex", "codex", { folder: "/elsewhere" }) as ChatThread,
      ]).chats.get("codex")?.available,
    ).toBe(false);
  });

  it.each(["/repo", "/repo/subdir", "/worktrees/child"])(
    "resolves a pristine live chat in %s before the engine saves it",
    (folder) => {
      const live = [
        chat("pristine", "cursor", { title: "Untitled", folder }) as ChatThread,
      ];
      const first = localLinkIndex(snapshot, live);
      expect(snapshot.chats.some((row) => row.id === "pristine")).toBe(false);
      expect(localLinkIndex(snapshot, live)).toBe(first);
      expect(first.chats.get("pristine")).toEqual({
        available: true,
        label: "Untitled",
        agentId: "cursor",
      });
      const html = render(h(LocalLinkPill, { href: "zeros-dev://chat/pristine" }), {
        ...context,
        index: first,
      });
      expect(html).toContain('data-local-link-available="true"');
      expect(html).toContain('data-local-link-agent="cursor"');
      expect(html).toContain("Open chat: Untitled");

      // The originator's store updates before persistence or DB_CHANGED.
      const renamed = localLinkIndex(snapshot, [{ ...live[0], title: "Review" }]);
      expect(renamed.chats.get("pristine")?.label).toBe("Review");
      expect(first.chats.get("pristine")?.label).toBe("Untitled");
    },
  );

  it.each([
    { archived: true },
    { kind: "terminal" as const },
    { folder: "/repo/org/nested" },
    { folder: "/repo/archived" },
    { folder: "/repo/cloud-placed" },
    { folder: "cloud://org/foreign" },
    { folder: "/unknown" },
  ])("keeps an ineligible live-only chat muted: %j", (overrides) => {
    const live = [chat("pristine", "cursor", overrides) as ChatThread];
    const current = localLinkIndex(snapshot, live);
    const html = render(h(LocalLinkPill, { href: "zeros-dev://chat/pristine" }), {
      ...context,
      index: current,
    });
    expect(html).toContain('data-local-link-available="false"');
    expect(html).not.toContain('data-local-link-agent="cursor"');
    expect(html).toContain("Open chat: Chat");
  });

  it.each([
    { workspaces: [] },
    { workspaces: [workspace("local-main", { path: "/repo" })] },
  ])(
    "resolves live tabs in plain folders and the synthetic main checkout",
    ({ workspaces }) => {
      const current = localLinkIndex({ ...snapshot, workspaces, chats: [] }, [
        chat("pristine", "cursor", { title: "Untitled" }) as ChatThread,
      ]);
      expect(current.chats.get("pristine")).toMatchObject({
        available: true,
        label: "Untitled",
        agentId: "cursor",
      });
      expect(current.workspaces.get("folder:canonical")?.available).toBe(true);
    },
  );

  it.each([
    { folder: "/repo/subdir" },
    { folder: "/repo/org" },
    { archived: true },
    { kind: "terminal" as const },
  ])("does not let a saved row bypass its live ownership guard: %j", (overrides) => {
    const current = localLinkIndex(snapshot, [
      chat("cursor", "cursor", overrides) as ChatThread,
    ]);
    expect(current.chats.get("cursor")).toEqual({
      available: false,
      label: "Chat",
      agentId: null,
    });
  });

  it.each(["claude", "codex", "cursor"])(
    "uses %s's real logo on the attachment shell with unchanged metrics",
    (agent) => {
      const html = render(
        h(LocalLinkPill, { href: `zeros-dev://chat/${agent}` }),
      );
      expect(html).toContain(`${agent} review`);
      expect(html).toContain(`data-local-link-agent="${agent}"`);
      expect(html).toContain("<svg");
      // The neutral inline pill on its ground's fill and edge (--pill-*), 20px,
      // 4px gap, 6px padding.
      expect(html).toContain("bg-(--pill-bg)");
      expect(html).toContain("border-(--pill-border)");
      expect(html).toContain("text-fg1");
      // It hovers like every reference pill: the ground's hover on border3.
      expect(html).toContain("hover:bg-(--pill-hover-bg)");
      expect(html).toContain("hover:border-(--pill-hover-border)");
      expect(html).not.toContain("bg-agent-");
      expect(html).not.toContain("border-0");
      expect(html).toContain("h-5");
      expect(html).toContain("gap-1");
      expect(html).toContain("px-1.5");
    },
  );

  it("draws a sender line as the chat's name, then its 16px logo, with no pill", () => {
    const classesOf = (html: string, marker: string) =>
      new Set(
        (html.split("<").find((tag) => tag.slice(0, tag.indexOf(">")).includes(marker))?.match(/class="([^"]*)"/)?.[1] ?? "")
          .replaceAll("&amp;", "&")
          .split(/\s+/),
      );
    const html = render(h(LocalLinkPill, { href: "zeros-dev://chat/codex", appearance: "sender" }));
    expect(html).toContain('data-local-link-appearance="sender"');
    expect(html).toContain('aria-label="Open chat: codex review"');
    // The name comes first; the logo follows it at 16px.
    expect(html.indexOf("data-local-link-label")).toBeLessThan(html.indexOf("<svg"));
    const button = classesOf(html, 'data-local-link-pill="chat"');
    for (const cls of ["border-0", "bg-transparent", "hover:bg-transparent", "p-0", "gap-0.5", "items-center", "text-fg1", "hover:text-fg1", "[&_svg]:size-4"]) {
      expect(button, cls).toContain(cls);
    }
    for (const cls of ["bg-(--pill-bg)", "border-(--pill-border)", "h-5", "hover:bg-(--pill-hover-bg)", "hover:border-(--pill-hover-border)", "text-fg3"]) {
      expect(button, cls).not.toContain(cls);
    }
    // Hovered, only the name takes a fill; its text stays fg1.
    const name = classesOf(html, "data-local-link-label");
    for (const cls of ["rounded-sm", "px-1", "py-px", "group-hover/sender:bg-bg1-hover", "truncate"]) {
      expect(name, cls).toContain(cls);
    }
    expect([...name].some((cls) => cls.includes("text-"))).toBe(false);
    // A chat that is gone reads muted, still without a pill.
    const missing = classesOf(
      render(h(LocalLinkPill, { href: "zeros-dev://chat/missing", fallback: { title: "Saved", agentId: "codex" }, appearance: "sender" })),
      'data-local-link-pill="chat"',
    );
    expect(missing).toContain("text-fg3");
    expect(missing).toContain("border-0");
    expect(missing).not.toContain("border-dashed");
  });

  it("renders workspace labels and the existing workspace glyph", () => {
    expect(
      render(h(LocalLinkPill, { href: "zeros-dev://workspace/ws_child" })),
    ).toContain("child");
    const folder = render(
      h(LocalLinkPill, { href: "zeros-dev://workspace/folder%3Acanonical" }),
    );
    expect(folder).toContain("Project");
    expect(folder).toContain("lucide-folder");
    expect(folder).toContain("bg-(--pill-link-bg)");
    expect(folder).toContain("border-0");
    // A tighter icon-to-name gap than the attachment-shaped chat pill.
    for (const html of [folder, render(h(LocalLinkPill, { href: "zeros-dev://workspace/ws_child" }))]) {
      expect(html).toMatch(/\bgap-1\b/);
      expect(html).not.toMatch(/\bgap-2\b/);
      expect(html).toContain("px-1.5");
    }
  });

  it.each(["missing", "org", "cloud", "archived"])(
    "keeps a refused %s target as a muted passive pill",
    (id) => {
      const html = render(h(LocalLinkPill, { href: `zeros-dev://chat/${id}` }));
      expect(html).toContain('data-local-link-available="false"');
      // Gone: no fill on any ground, a dashed border3 edge and fg3.
      expect(html).toContain("border-dashed");
      expect(html).toContain("bg-transparent");
      expect(html).toContain("Open chat: Chat");
      expect(html).not.toContain("disabled=");
    },
  );

  it("uses engine provenance only as the missing-target fallback", () => {
    expect(
      render(
        h(LocalLinkPill, {
          href: "zeros-dev://chat/missing",
          fallback: { title: "Saved title", agentId: "claude" },
        }),
      ),
    ).toContain("Saved title");
    expect(
      render(
        h(LocalLinkPill, {
          href: "zeros-dev://chat/codex",
          fallback: { title: "Old title", agentId: "claude" },
        }),
      ),
    ).not.toContain("Old title");
  });

  it.each([
    { rollout: false },
    { organizationId: "organization" },
    { runtimeKind: "cloud" },
    { cwd: "cloud://org/workspace" },
    { cwd: "/repo/org" },
    { cwd: "/unknown" },
  ])("keeps raw text when source admission fails: %j", (override) => {
    const enabled = localLinkSourceEnabled({
      rollout: true,
      organizationId: null,
      runtimeKind: "local",
      cwd: "/repo",
      index,
      ...override,
    });
    expect(enabled).toBe(false);
    expect(
      render(h(LocalLinkText, { text: "See zeros-dev://chat/codex" }), {
        ...context,
        enabled,
      }),
    ).toBe("See zeros-dev://chat/codex");
  });

  it("keeps all occurrences, punctuation and foreign/malformed URLs intact", () => {
    const text =
      "See (zeros-dev://chat/codex), zeros-dev://chat/codex. zeros-alpha://chat/other zeros-dev://chat/codex?run=true zeros-dev://chat/codex/path";
    const spans = localLinkSpans(text, "zeros-dev");
    expect(spans.map((span) => text.slice(span.start, span.end))).toEqual([
      "zeros-dev://chat/codex",
      "zeros-dev://chat/codex",
    ]);
    const html = render(h(LocalLinkText, { text }));
    expect(html.match(/data-local-link-pill=/g)).toHaveLength(2);
    expect(html).toContain("zeros-alpha://chat/other");
    expect(html).toContain("zeros-dev://chat/codex?run=true");
    expect(render(h(LocalLinkText, { text: "No links here" }))).toBe(
      "No links here",
    );
  });

  it("recognizes numbered workspace and chat links whole and labels them", () => {
    const text =
      "Open zeros-dev://local/w/7, zeros-dev://local/w/7?session=codex. zeros-dev://local/w/7?session=codex&x=1 zeros-dev://local/w/7/files";
    const spans = localLinkSpans(text, "zeros-dev");
    expect(spans.map((span) => text.slice(span.start, span.end))).toEqual([
      "zeros-dev://local/w/7",
      "zeros-dev://local/w/7?session=codex",
    ]);
    const numbered = localLinkIndex(
      { ...snapshot, workspaces: [workspace("ws_child", { number: 7, title: "Fix login" })] },
      [],
    );
    expect(numbered.workspaces.get("local/w/7")).toMatchObject({ available: true, label: "Fix login" });
    expect(numbered.workspaces.get("ws_child")).toBe(numbered.workspaces.get("local/w/7"));
  });

  it("linkifies sanitized markdown text/anchors while keeping pre and foreign anchors verbatim", () => {
    const html = render(
      h(LocalLinkHtml, {
        html: '<p>zeros-dev://chat/codex <a data-local-link="zeros-dev://chat/claude">reference</a></p><pre><code>zeros-dev://chat/codex</code></pre><a href="https://example.com">zeros-dev://chat/codex</a>',
      }),
    );
    expect(html.match(/data-local-link-pill=/g)).toHaveLength(2);
    expect(html).toContain("<pre><code>zeros-dev://chat/codex</code></pre>");
    expect(html).toContain(
      '<a href="https://example.com">zeros-dev://chat/codex</a>',
    );
  });

  it("does not insert an interactive pill inside sanitized HTML controls", () => {
    const html = render(
      h(LocalLinkHtml, {
        html: "<button>zeros-dev://chat/codex</button><details><summary>zeros-dev://chat/codex</summary><p>zeros-dev://chat/codex</p></details>",
      }),
    );
    expect(html.match(/data-local-link-pill=/g)).toHaveLength(1);
    expect(html).toContain("<button>zeros-dev://chat/codex</button>");
    expect(html).toContain("<summary>zeros-dev://chat/codex</summary>");
  });

  it("renders provenance above a label-free body and notes only as activity", () => {
    const ref = {
      chatId: "codex",
      title: "Saved",
      agentId: "codex",
      link: "zeros-dev://chat/codex",
    };
    const message = {
      id: "message",
      kind: "text" as const,
      role: "user" as const,
      createdAt: 1,
      text: "The actual body",
    };
    const ctx = {
      isStreaming: false,
      attachmentImagesActive: false,
    } as RendererContext;
    const body = h(TextMessage, { message: { ...message, localFrom: ref }, ctx });
    const from = render(h(TurnPromptHeader, { originalText: message.text, localFrom: ref, children: body }));
    expect(from).toContain("The actual body");
    expect(from).not.toContain("[Zeros]");
    expect(render(body)).not.toContain("Sent from");
    // A sender line, as in a chat app: 8px above the bubble, both at the
    // lane's right edge, the chat's name and logo with no pill. "Sent from"
    // is for screen readers only.
    expect(from).toContain('<span class="sr-only">Sent from</span>');
    expect(from).toContain('data-local-link-appearance="sender"');
    expect(from).toMatch(/data-local-from=""[^>]*class="[^"]*\bself-end\b/);
    expect(from).not.toMatch(/data-local-from=""[^>]*class="[^"]*\bself-start\b/);
    expect(from).not.toMatch(/data-local-from=""[^>]*class="[^"]*\btext-fg3\b/);
    expect(from).toMatch(/data-local-from=""[^>]*class="[^"]*\bmb-2\b/);
    expect(from).toMatch(/data-local-from-group=""[^>]*class="[^"]*\bw-full\b/);
    expect(from).toMatch(/data-local-from-group=""[^>]*class="[^"]*\bitems-end\b/);
    expect(from).toMatch(/data-user-bubble=""[^>]*class="[^"]*\bw-fit\b/);
    expect(from).not.toMatch(/data-user-bubble=""[^>]*class="[^"]*\bw-full\b/);
    expect(from.indexOf("data-local-from")).toBeLessThan(from.indexOf('data-user-bubble=""'));
    expect(from).not.toContain('aria-label="Edit message"');
    const note = render(
      h(TextMessage, {
        message: {
          ...message,
          localNote: { ...ref, event: "permission", cardTitle: "Run: tests" },
        },
        ctx,
      }),
    );
    expect(note).toContain("Permission requested");
    expect(note).toContain("lucide-terminal");
    expect(note).toContain("Run: tests");
    expect(note).not.toContain("The actual body");
    expect(note).not.toContain("data-role=");

    for (const [status, label] of [["failed", "Chat failed"], ["start_failed", "Chat couldn’t start"], ["cancelled", "Chat stopped"]]) {
      const html = render(h(TextMessage, { message: { ...message, localNote: { ...ref, event: "done", status,
        link: "", reason: "Failed in zeros-dev://chat/claude" } }, ctx }));
      expect(html).toContain(label);
      expect(html).toContain(ref.title);
      expect(html).toContain("Failed in zeros-dev://chat/claude");
      expect(html).not.toContain("data-local-link-pill");
    }

    const batch = render(h(TextMessage, {
      message: { ...message, localNote: { ...ref, event: "done", status: "failed", reason: "Usage limit",
        alsoStopped: [{ ...ref, chatId: "other", status: "completed" }] } }, ctx,
    }));
    expect(batch).toContain("Chat finished");
    expect(batch.match(/Usage limit/g)).toHaveLength(1);

    const linkedNote = render(h(TextMessage, {
      message: { ...message, localNote: { ...ref, event: "permission", cardTitle: "Run: zeros local chat status zeros-dev://chat/claude" } }, ctx,
    }));
    expect(linkedNote.match(/data-local-link-pill=/g)).toHaveLength(2);
    expect(linkedNote.slice(linkedNote.indexOf(">Run:"))).not.toContain("data-local-link-pill");
    expect(linkedNote).toContain("Run: zeros local chat status zeros-dev://chat/claude</span>");
  });

  const own = { kind: "chat" as const, hostScope: "local" as const, organizationId: null, workspaceId: "workspace", chatId: "chat", title: "Auto-fix", agentId: "claude", link: "zeros-dev://chat/chat" };
  it("shows a failed check as one quiet row, and never makes a link of what GitHub sent", () => {
    const message = { id: "message", kind: "text" as const, role: "user" as const, createdAt: 1, text: "The actual body" };
    const ctx = { isStreaming: false, attachmentImagesActive: false } as RendererContext;
    const row = render(h(TextMessage, {
      message: { ...message, localNote: { ...own, event: "check", cardTitle: "zeros-dev://chat/claude [x](https://evil.example) on #42" } }, ctx,
    }));
    expect(row).toContain("Check failed");
    expect(row).toContain("lucide-git-pull-request");
    expect(row).toContain("zeros-dev://chat/claude [x](https://evil.example)</span>");
    expect(row).not.toContain("data-local-link-pill");
    expect(row).not.toContain("href=");
    expect(row).not.toContain("The actual body");
  });

  it.each([
    ["integration / on #7 / a very long name on #42", "integration / on #7 / a very long name", "on #42"],
    ["integration / a very long name and 2 more on #42", "integration / a very long name", "and 2 more on #42"],
    ["a name without a number", "a name without a number", null],
  ])("shortens only the name in %s", (cardTitle, name, rest) => {
    const row = render(h(LocalNoteRow, { note: { ...own, event: "check", cardTitle } }));
    expect(row).toMatch(new RegExp(`<span[^>]*truncate[^>]*>${name}</span>`));
    if (rest) expect(row).toMatch(new RegExp(`<span[^>]*shrink-0[^>]*>${rest}</span>`));
    expect(row).toMatch(/^<div[^>]*whitespace-nowrap[^>]*>.*>Check failed<\/span>/);
    expect(row).not.toContain("flex-wrap");
  });
});
