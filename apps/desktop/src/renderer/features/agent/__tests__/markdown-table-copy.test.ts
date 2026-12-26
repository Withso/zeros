// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewCommentPreviewDialog } from "@/renderer/features/code-review/review-comment-preview";
import { ReviewMarkdown } from "@/renderer/features/code-review/review-suggestion";
import type { ReviewCommentReference } from "@/renderer/features/code-review/review-comment-reference";
import { MarkdownPreview } from "@/renderer/shell/workbench/tabs/markdown-preview";
import { ReviewDescriptionMarkdown } from "@/renderer/shell/workbench/tabs/review-description-markdown";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { readChatSelection } from "../chat-selection";
import { LocalLinksContext } from "../local-links/context";
import { LocalLinkHtml } from "../local-links/text";
import { renderMarkdown } from "../markdown";
import { QuestionMarkdown } from "../question-markdown";
import { TextMessage } from "../renderers/text-message";
import type { RendererContext } from "../renderers/types";

const local = "/Users/fixture/project";
const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const computer = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const TABLE = [
  "| Name | **State** | Link |",
  "| :--- | :-: | ---: |",
  "| `a\\|b` | ~~old~~ new<br>line | [site](https://example.test/x) |",
  "| | \\*literal\\* | |",
].join("\n");

let host: HTMLElement;
let root: Root;
const writeText = vi.fn(async (_text: string) => {});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  writeText.mockClear();
  vi.unstubAllGlobals();
});

const show = (node: ReactNode) => act(() => root.render(h(TooltipProvider, null, node)));
const buttons = () => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Table actions"] button')];
async function copy(index = 0): Promise<string> {
  await act(async () => buttons()[index].click());
  return writeText.mock.lastCall![0];
}
const reply = (text: string, { cwd = local, live = false }: { cwd?: string; live?: boolean } = {}) =>
  show(h(TextMessage, {
    message: { id: "reply", kind: "text", role: "agent", createdAt: 1, text },
    ctx: { isStreaming: live, lastMessageId: "reply", attachmentCwd: cwd, attachmentImagesActive: true } as unknown as RendererContext,
  }));

describe("copying a table from a reply", () => {
  it.each([local, cloud, computer])("copies one table's own Markdown and shows the tick in %s", async (cwd) => {
    await reply(`Before\n\n${TABLE}\n\nBetween\n\n| Other |\n| --- |\n| 2 |\n\nAfter`, { cwd });
    expect(buttons()).toHaveLength(2);
    expect(buttons().map((button) => button.getAttribute("aria-label"))).toEqual(["Copy table", "Copy table"]);
    expect(await copy()).toBe(TABLE);
    expect(buttons().map((button) => button.getAttribute("aria-label"))).toEqual(["Copied", "Copy table"]);
    expect(await copy(1)).toBe("| Other |\n| --- |\n| 2 |");
  });

  it("keeps the button outside the box that scrolls sideways", async () => {
    await reply(TABLE);
    const [button] = buttons();
    expect(button.closest(".zeros-md-table-wrap")).toBeNull();
    expect(button.closest(".zeros-md-table")!.querySelectorAll(".zeros-md-table-wrap > table")).toHaveLength(1);
  });

  it("copies tables inside lists and quotes without their indent or marker", async () => {
    const lines = TABLE.split("\n");
    await reply(`1. Item\n\n${lines.map((line) => `   ${line}`).join("\n")}\n\n> Quote\n>\n${lines.map((line) => `> ${line}`).join("\n")}`);
    expect(buttons()).toHaveLength(2);
    expect([await copy(0), await copy(1)]).toEqual([TABLE, TABLE]);
  });

  it.each([["a tab", "\t"], ["more spaces than its item", "     "]])("drops the whole indent of a list's table set in by %s", async (_name, indent) => {
    await reply(`- Item\n\n${TABLE.replace(/^/gm, indent)}\n`);
    expect(await copy()).toBe(TABLE);
  });

  it("keeps the links and images around a table working", async () => {
    await reply(`See [the file](src/app.ts) and ![shot](shots/home.png).\n\n<details open><summary>More</summary>\n\n${TABLE}\n\n</details>`);
    expect(host.querySelector('[data-file-path="src/app.ts"]')?.getAttribute("role")).toBe("link");
    expect(host.querySelector("details")!.open).toBe(true);
    expect(await copy()).toBe(TABLE);
  });

  it("waits for the table to be complete while the reply is being written", async () => {
    await reply(`Before\n\n${TABLE}`, { live: true });
    expect(host.querySelector("table")).not.toBeNull();
    expect(buttons()).toHaveLength(0);
    await reply(`Before\n\n${TABLE}\n| more | `, { live: true });
    expect(buttons()).toHaveLength(0);
    await reply(`Before\n\n${TABLE}\n\n`, { live: true });
    expect(buttons()).toHaveLength(1);
    const [button] = buttons();
    await reply(`Before\n\n${TABLE}\n\nAfter\n\n| Next |\n| --- |\n| 1`, { live: true });
    expect(buttons()).toEqual([button]);
    await reply(`Before\n\n${TABLE}\n\nAfter\n\n| Next |\n| --- |\n| 1 |`);
    expect(buttons()).toHaveLength(2);
  });

  it("converts a table whose links are defined elsewhere, or that was written as HTML", async () => {
    await reply("| A |\n| :-: |\n| [site][1] |\n\n[1]: https://example.test/x");
    expect(await copy()).toBe("| A |\n| :-: |\n| [site](https://example.test/x) |");
    await reply("<table title=\"| forged |\"><tr><th align=\"right\">A</th><th>B</th></tr><tr><td>1<br>2 | 3</td><td></td></tr></table>");
    expect(await copy()).toBe("| A | B |\n| ---: | --- |\n| 1<br>2 \\| 3 |  |");
  });

  it("leaves the button out of a selection", async () => {
    await reply(`Before\n\n${TABLE}\n\nAfter`);
    const selection = document.getSelection()!;
    selection.selectAllChildren(host.querySelector(".zeros-agent-md")!);
    const picked = readChatSelection(host)!;
    expect(`${picked.text}\n${picked.markdown}`).not.toMatch(/copy/i);
    expect(picked.markdown).toContain("Before\n\n| Name | **State** | Link |\n| :--- | :-: | ---: |");
  });
});

describe("copying a table elsewhere", () => {
  it.each([
    ["a Markdown file", () => h(MarkdownPreview, { markdown: TABLE, path: "README.md" })],
    ["a public pull request description", () => h(ReviewDescriptionMarkdown, { body: TABLE, baseRepositoryPrivate: false })],
    ["a private pull request description", () => h(ReviewDescriptionMarkdown, { body: TABLE })],
    ["a review comment", () => h(ReviewMarkdown, { body: TABLE })],
    ["a question", () => h(QuestionMarkdown, { text: TABLE })],
    ["a plan or an agent's result", () => h(LocalLinkHtml, { html: renderMarkdown(TABLE, { workspaceImages: true }) })],
  ])("copies the source in %s", async (_name, surface) => {
    await show(surface());
    expect(await copy()).toBe(TABLE);
  });

  it("keeps workspace links in someone's comment as text when it opens from a chat", async () => {
    const reference = { body: `See zeros://chat/abc\n\n${TABLE}`, author: { name: "Ada" }, createdAt: 1 } as unknown as ReviewCommentReference;
    await show(h(LocalLinksContext.Provider, { value: { enabled: true, scheme: "zeros", index: null, navigate: () => {} } },
      h(ReviewCommentPreviewDialog, { reference, open: true, onOpenChange: () => {} })));
    const dialog = document.querySelector("[data-review-comment-preview]")!;
    expect(dialog.textContent).toContain("See zeros://chat/abc");
    expect(dialog.querySelector("[data-local-link-pill]")).toBeNull();
    expect(dialog.querySelectorAll('[aria-label="Table actions"] button')).toHaveLength(1);
  });

  it("keeps a pull request's inline video playable beside a table", async () => {
    const attachment = "https://github.com/user-attachments/assets/74d80d17-50ba-44c6-88e1-a77931c9c259";
    await show(h(ReviewDescriptionMarkdown, { body: `${attachment}\n\n${TABLE}`, baseRepositoryPrivate: false }));
    expect(host.querySelector("video")!.controls).toBe(true);
    expect(host.querySelector<HTMLAnchorElement>("video + a")!.hidden).toBe(true);
    expect(buttons()).toHaveLength(1);
  });
});
