// @vitest-environment jsdom
import { act, createElement as h, type SyntheticEvent } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "../../../shared/ui/primitives/elements/toast";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalLinkHtml, LocalLinkText } from "../local-links/text";
import { formatReply } from "../chat-selection";
import { renderMarkdown, renderMarkdownSegments } from "../markdown";
import { handleMarkdownActivate, TextMessage } from "../renderers/text-message";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { useOpenChatPreviewInWorkbench } from "../../../shell/workbench/use-open-browser";
import type { RendererContext } from "../renderers/types";

const controls = vi.hoisted(() => ({
  getLocalHomeDirectory: vi.fn(async () => "/Users/fixture"),
  revealInFinder: vi.fn(async () => {}),
  shellOpenUrl: vi.fn(async () => {}),
}));
vi.mock("@/renderer/platform/files", async (original) => ({
  ...await original<typeof import("@/renderer/platform/files")>(),
  readWorkspaceFile: vi.fn(async () => null),
}));
vi.mock("@/renderer/platform/app", async (original) => ({
  ...await original<typeof import("@/renderer/platform/app")>(),
  canOpenPathLocally: (cwd: string) => cwd?.startsWith("/") === true,
  ...controls,
}));

const local = "/Users/fixture/project";
const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

afterEach(() => {
  vi.clearAllMocks();
  document.body.replaceChildren();
});

describe("sanitized chat prose", () => {
  it.each(["http://[::1]:5173/", "http://[::1]", "https://[::1]:80/path?q=1&b=2"])(
    "keeps the IPv6 host in bare and labeled Markdown links to %s", (url) => {
      const prose = `Try ${url}. [Preview](${url}) or \`${url}\``;
      for (const html of [
        renderMarkdown(prose),
        renderMarkdownSegments(prose).map(part => part.type === "html" ? part.html : "").join(""),
      ]) {
        const node = document.createElement("div");
        node.innerHTML = html;
        expect([...node.querySelectorAll("a")].map(a => [a.textContent, a.getAttribute("href")]))
          .toEqual([[url, url], ["Preview", url]]);
        expect(node.querySelector("code")?.textContent).toBe(url);
      }
    },
  );

  it.each([local, cloud])("scopes image sources and anchors in %s", (cwd) => {
    const html = renderMarkdown(`<details open><summary><img src="./nested.png" alt="nested" onerror="bad()"></summary>
<img src="file://${local}/sample.png" alt="local-file">
<img src="zeros-media://file/token" alt="stream">
<img src="%2e%2e/no.png" alt="parent">
<img src="~/Desktop/no.png" alt="home">
<img src="/outside/sample.png" alt="outside">
<img data-workspace-image="fake.png" alt="forged">
<a href="https://example.test" target="_self" rel="opener" onclick="bad()">Link</a>
</details>`, { workspaceImages: true });
    expect(html).toContain('data-workspace-image="nested.png"');
    expect(html).not.toContain("fake.png");
    const output = renderToStaticMarkup(h(LocalLinkHtml, { html, workspaceCwd: cwd }));
    expect(output).toContain('<summary><img alt="nested" decoding="async"/></summary>');
    expect(output.includes('alt="local-file"')).toBe(cwd === local);
    expect(output).not.toMatch(/\s(?:on\w+|src)=|zeros-media:|file:\/|data-workspace-image|alt="outside"/);
    expect(output).toContain('<a href="https://example.test" target="_blank" rel="noopener noreferrer">Link</a>');
    expect(renderToStaticMarkup(h(LocalLinkHtml, { html, workspaceCwd: cwd, workspaceActive: false })))
      .not.toContain('alt="nested"');
  });

  it("omits unresolved workspace image markers from HTML-only surfaces", () => {
    const markdown = "![nested](./nested.png) ![remote](https://example.test/image.png)";
    for (const html of [
      renderMarkdown(markdown),
      renderMarkdownSegments(markdown, { fileLink: () => null })
        .map(segment => segment.type === "html" ? segment.html : "").join(""),
    ]) {
      expect(html).not.toContain("data-workspace-image");
      expect(html).not.toContain('src="./nested.png"');
      expect(html).toContain('src="https://example.test/image.png"');
    }
  });

  it("accepts ~/ Markdown chips only for chat and removes the Cloud activation target", () => {
    const html = renderMarkdownSegments("[Home](~/Desktop/out.png)")
      .map(segment => segment.type === "html" ? segment.html : "").join("");
    expect(renderToStaticMarkup(h(LocalLinkHtml, { html, workspaceCwd: local })))
      .toContain('data-file-path="~/Desktop/out.png"');
    expect(renderToStaticMarkup(h(LocalLinkHtml, { html, workspaceCwd: cloud })))
      .not.toContain("data-file-path");
  });
});

function activate(path: string, cwd: string, active = true) {
  const target = document.createElement("a");
  target.setAttribute("href", path);
  document.body.append(target);
  const preventDefault = vi.fn();
  const openFile = vi.fn();
  const openPreviewUrl = vi.fn((url: string) => url.includes("localhost"));
  const event = { target, preventDefault } as unknown as SyntheticEvent;
  const ctx = { attachmentCwd: cwd, attachmentImagesActive: active, openFile, openPreviewUrl } as unknown as RendererContext;
  return handleMarkdownActivate(event, ctx).then(() => ({ preventDefault, openFile, openPreviewUrl }));
}

describe("Markdown link activation", () => {
  it("opens workspace paths and expands Local home before classifying the path", async () => {
    expect((await activate("docs/readme.md", local)).openFile).toHaveBeenCalledWith("docs/readme.md");
    expect((await activate("~/project/docs/readme.md", local)).openFile).toHaveBeenCalledWith("docs/readme.md");
    await activate("~/Desktop/out.png", local);
    expect(controls.revealInFinder).toHaveBeenCalledExactlyOnceWith("/Users/fixture/Desktop/out.png");
  });

  it.each([local, cloud])("keeps a cited line and column on chips and links in %s", async (cwd) => {
    const html = renderMarkdownSegments("See `src/app.tsx:42:7` and [the handler](src/server.ts:9).")
      .map(segment => segment.type === "html" ? segment.html : "").join("");
    expect(html).toContain('data-file-path="src/app.tsx" data-file-line="42" data-file-column="7"');
    expect(html).toContain('data-file-path="src/server.ts" data-file-line="9"');
    const host = document.createElement("div");
    host.innerHTML = html;
    document.body.append(host);
    for (const [selector, path, location] of [
      ['[data-file-path="src/app.tsx"]', "src/app.tsx", { line: 42, column: 7 }],
      ['[data-file-path="src/server.ts"]', "src/server.ts", { line: 9 }],
    ] as const) {
      const openFile = vi.fn();
      const event = { target: host.querySelector(selector), preventDefault: vi.fn() } as unknown as SyntheticEvent;
      await handleMarkdownActivate(event, { attachmentCwd: cwd, openFile } as unknown as RendererContext);
      expect(openFile).toHaveBeenCalledExactlyOnceWith(path, location);
    }
    expect((await activate("docs/readme.md:12", cwd)).openFile).toHaveBeenCalledWith("docs/readme.md", { line: 12 });
  });

  it("keeps Cloud host paths and inactive Local surfaces inert", async () => {
    for (const [cwd, path, active] of [[cloud, "/outside/file.png", true], [cloud, "~/Desktop/out.png", true],
      [local, "docs/readme.md", false], [local, "~/Desktop/out.png", false]] as const) {
      const result = await activate(path, cwd, active);
      expect(result.preventDefault).toHaveBeenCalledOnce();
      expect(result.openFile).not.toHaveBeenCalled();
    }
    expect(controls.revealInFinder).not.toHaveBeenCalled();
    expect(controls.getLocalHomeDirectory).not.toHaveBeenCalled();
    expect((await activate("http://localhost:3000/demo", local, false)).openPreviewUrl).not.toHaveBeenCalled();
  });

  it("uses the same localhost preview handler for sent and reply links", async () => {
    const url = "http://localhost:3000/demo";
    expect((await activate(url, local)).preventDefault).toHaveBeenCalledOnce();
    const onOpenPreview = vi.fn(() => true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    try {
      await act(() => root.render(h(LocalLinkText, { text: url, webLinks: true, onOpenPreview })));
      const link = container.querySelector("a")!;
      expect(link.hasAttribute("data-local-preview")).toBe(true);
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      link.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
      expect(onOpenPreview).toHaveBeenCalledExactlyOnceWith(url);
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it.each([local, cloud, cloud.replace("cloud:", "remote:")])("consumes localhost links in a quoted reply without attachments in %s", async (cwd) => {
    const url = "http://localhost:3000/demo";
    const info = vi.spyOn(toast, "info").mockImplementation(() => "notice");
    const previewRequested = vi.fn();
    function QuotedReply() {
      const openChatPreview = useOpenChatPreviewInWorkbench();
      const ctx = {
        isStreaming: false,
        attachmentCwd: cwd,
        openPreviewUrl: (href: string) => {
          previewRequested(href);
          return cwd === local || openChatPreview(cwd, href);
        },
      } as unknown as RendererContext;
      return h(TextMessage, {
        message: { id: "reply", kind: "text", role: "user", createdAt: 1, text: formatReply("Quote", url) },
        ctx,
      });
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    try {
      await act(() => root.render(h(TooltipProvider, null, h(QuotedReply))));
      const link = container.querySelector<HTMLAnchorElement>("[data-reply-message] a")!;
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      link.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
      expect(previewRequested).toHaveBeenCalledExactlyOnceWith(url);
      expect(info).toHaveBeenCalledTimes(cwd === local ? 0 : 1);
    } finally {
      info.mockRestore();
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});

describe("reply image activation", () => {
  async function renderReply(cwd: string, markdown: string, active = true) {
    const openFile = vi.fn();
    const warmFile = vi.fn();
    const openPreviewUrl = vi.fn(() => false);
    const ctx = { isStreaming: false, attachmentCwd: cwd, attachmentImagesActive: active, openFile, warmFile, openPreviewUrl } as unknown as RendererContext;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const open = vi.fn();
    vi.stubGlobal("open", open);
    await act(() => root.render(h(TooltipProvider, null, h(TextMessage, {
      message: { id: "reply", kind: "text", role: "agent", createdAt: 1, text: markdown },
      ctx,
    }))));
    const click = (image: Element) => {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true });
      image.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const unmount = async () => {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    };
    return { container, click, open, openFile, warmFile, openPreviewUrl, unmount };
  }

  it.each([local, cloud])("opens a workspace image through the file-link route in %s", async (cwd) => {
    const reply = await renderReply(cwd, "Here it is:\n\n![Screenshot](shots/home.png)");
    try {
      const image = reply.container.querySelector("img[alt=Screenshot]")!;
      expect(image.getAttribute("data-file-path")).toBe("shots/home.png");
      expect(image.getAttribute("role")).toBe("link");
      expect(image.getAttribute("tabindex")).toBe("0");
      image.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
      expect(reply.warmFile).toHaveBeenCalledExactlyOnceWith("shots/home.png");
      expect(reply.click(image)).toBe(true);
      await act(async () => {});
      expect(reply.openFile).toHaveBeenCalledExactlyOnceWith("shots/home.png");
    } finally {
      await reply.unmount();
    }
  });

  it("opens a bare remote image in the browser but leaves linked images to their anchor", async () => {
    const reply = await renderReply(local,
      "![Remote](https://example.test/shot.png) [![Linked](https://example.test/thumb.png)](https://example.test/page)");
    try {
      expect(reply.click(reply.container.querySelector("img[alt=Remote]")!)).toBe(true);
      await act(async () => {});
      expect(reply.openPreviewUrl).toHaveBeenCalledWith("https://example.test/shot.png");
      // Through the validated shell command: the main window's open handler never opens the browser.
      expect(controls.shellOpenUrl).toHaveBeenCalledExactlyOnceWith("https://example.test/shot.png");
      expect(reply.open).not.toHaveBeenCalled();
      controls.shellOpenUrl.mockClear();
      reply.click(reply.container.querySelector("img[alt=Linked]")!);
      await act(async () => {});
      expect(controls.shellOpenUrl).not.toHaveBeenCalled();
    } finally {
      await reply.unmount();
    }
  });

  it("keeps HTML-only surfaces and inactive replies inert", async () => {
    const html = renderMarkdown("![Screenshot](shots/home.png)", { workspaceImages: true });
    expect(renderToStaticMarkup(h(LocalLinkHtml, { html, workspaceCwd: local }))).not.toContain("data-file-path");
    const reply = await renderReply(local, "![Remote](https://example.test/shot.png)", false);
    try {
      reply.click(reply.container.querySelector("img[alt=Remote]")!);
      await act(async () => {});
      expect(reply.open).not.toHaveBeenCalled();
      expect(controls.shellOpenUrl).not.toHaveBeenCalled();
    } finally {
      await reply.unmount();
    }
  });
});
