// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import {
  clearPendingFileDeliveriesForTesting,
  hasPendingFileDelivery,
} from "../../agent/composer-file-attachment-delivery";
import {
  ANNOTATE_NOTES_FILE,
  buildAnnotateComposerFiles,
  stageAnnotateNotesInComposer,
} from "../annotate-composer-staging";
import { HTML_PAGES, htmlPageUrl } from "../annotate-html-page";
import type { AnnotateElementItem, AnnotateRegionItem } from "../annotate-model";

const read = (file: File) =>
  new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(file);
  });
const PNG = "data:image/png;base64,iVBORw0KGgo=";
const item = (id: string, tag: string): AnnotateElementItem => ({
  kind: "element",
  id,
  colorIndex: 0,
  selector: `#${id}`,
  tag,
  componentName: null,
  text: "",
  around: "|li Only the picker reads this",
  hasShadowRoot: false,
  href: "http://localhost:3000/login",
  rect: { x: 0, y: 0, width: 10, height: 10 },
});
const note = (n: number, ids: string[]) => ({
  pageUrl: "http://localhost:3000/login",
  number: n,
  segments: [{ type: "text" as const, text: `Note ${n} on ` }, ...ids.map((id) => ({ type: "item" as const, itemId: id }))],
  items: ids.map((id) => item(id, "h2")),
});

const region = (id: string, elements = true): AnnotateRegionItem => ({
  kind: "region",
  id,
  colorIndex: 1,
  rect: { x: 12.4, y: 840, width: 320, height: 180 },
  href: "http://localhost:3000/login",
  ...(elements
    ? {
        elements: [
          { selector: "#card", tag: "div", componentName: "Card", text: "Plan", hasShadowRoot: false },
          { selector: "#card > button", tag: "button", componentName: null, text: "Buy", hasShadowRoot: true },
        ],
      }
    : {}),
});

afterEach(() => clearPendingFileDeliveriesForTesting());

describe("annotate notes in the chat composer", () => {
  it("keeps the established single-element shape for one note", async () => {
    const files = buildAnnotateComposerFiles([note(1, ["a"])], () => PNG);
    expect(files.map((file) => file.name)).toEqual(["h2-1.png", "h2-details.txt"]);
    const text = await read(files[1]);
    expect(text).toContain("Note 1 on [1: h2]");
    expect(text).toContain("Selected element: <h2>");
    expect(text).not.toContain("Only the picker");
    expect(text).toContain("#a");
  });

  it("names no place for an element that is gone, and keeps its words and its picture", async () => {
    const [made] = [note(1, ["a", "b"])];
    const items = [{ ...made.items[0], text: "Croissant", missing: true }, made.items[1]];
    const files = buildAnnotateComposerFiles([{ ...made, items }], () => PNG);
    expect(files).toHaveLength(3);
    const text = await read(files[2]);
    expect(text).toContain("1. <h2>\n  url: http://localhost:3000/login\n  text: Croissant\n  note: no longer on the page");
    expect(text).not.toContain("#a");
    expect(text).toContain("  selector: #b");
  });

  it("puts several notes in one file with screenshots in pill order", async () => {
    const files = buildAnnotateComposerFiles([note(1, ["a"]), note(2, ["b", "c"])], (id) => (id === "c" ? undefined : PNG));
    expect(files.map((file) => file.name)).toEqual([
      "h2-1.png",
      "h2-2.png",
      ANNOTATE_NOTES_FILE,
    ]);
    const text = await read(files[2]);
    expect(text.startsWith("2 notes from the Browser")).toBe(true);
    expect(text).toContain("Note 1 · http://localhost:3000/login");
    expect(text).toContain("Note 2 · http://localhost:3000/login");
  });

  it("needs a chat and at least one note", () => {
    expect(stageAnnotateNotesInComposer({ notes: [note(1, ["a"])], activeChatId: null, screenshotOf: () => undefined })).toEqual({ ok: false, reason: "no-active-chat" });
    expect(stageAnnotateNotesInComposer({ notes: [], activeChatId: "chat-1", screenshotOf: () => undefined })).toEqual({ ok: false, reason: "no-notes" });
  });

  it("queues the files for the chat when its composer is not open", () => {
    const result = stageAnnotateNotesInComposer({ notes: [note(1, ["a"])], activeChatId: "chat-1", screenshotOf: () => undefined });
    expect(result.ok).toBe(true);
    expect(hasPendingFileDelivery("chat-1")).toBe(true);
  });

  it("sends a region's drawn picture in pill order, with the elements under it", async () => {
    const files = buildAnnotateComposerFiles(
      [
        {
          pageUrl: "http://localhost:3000/login",
          segments: [
            { type: "text", text: "Fix " },
            { type: "item", itemId: "a" },
            { type: "text", text: " and " },
            { type: "item", itemId: "r1" },
          ],
          items: [item("a", "h2"), region("r1")],
        },
      ],
      () => PNG,
      (id) => (id === "r1" ? { dataUrl: "data:image/jpeg;base64,/9j/4AAQ", drawn: true } : undefined),
    );
    expect(files.map((file) => file.name)).toEqual(["h2-1.png", "region-2.jpg", ANNOTATE_NOTES_FILE]);
    const text = await read(files[2]);
    expect(text).toContain("Region 320 × 180 at 12, 840 (page px)");
    expect(text).toContain("picture: region-2.jpg (red marks are the user’s drawings)");
    expect(text).toContain("elements under it:\n    1. Card (<div>)\n       selector: #card");
    expect(text).toContain("2. <button>\n       selector: #card > button\n       text: Buy\n       note: inside shadow-DOM");
  });

  it("says a region's picture is not available after a restart", async () => {
    const files = buildAnnotateComposerFiles(
      [
        {
          pageUrl: "http://localhost:3000/login",
          segments: [{ type: "text", text: "Here " }, { type: "item", itemId: "r1" }],
          items: [region("r1", false)],
        },
      ],
      () => undefined,
    );
    expect(files.map((file) => file.name)).toEqual([ANNOTATE_NOTES_FILE]);
    const text = await read(files[0]);
    expect(text).toContain("picture: not available");
    expect(text).not.toContain("elements under it");
  });
});

describe("notes for a chat on another computer", () => {
  const CHAT = "remote:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:33333333-3333-4333-8333-333333333333";
  const stage = (activeChatId: string, notes: Parameters<typeof stageAnnotateNotesInComposer>[0]["notes"]) => {
    const staged = stageAnnotateNotesInComposer({ notes, activeChatId, screenshotOf: () => PNG, regionPictureOf: () => ({ dataUrl: PNG, drawn: false }) });
    if (!staged.ok) throw new Error(staged.reason);
    return staged.files;
  };

  it("take as many pictures as fit beside their words, which always go", async () => {
    const ids = Array.from({ length: 50 }, (_, index) => `i${index + 1}`);
    for (const notes of [ids.map((id, index) => note(index + 1, [id])), [note(1, ids)]]) {
      const files = stage(CHAT, notes), names = files.map((file) => file.name);
      expect([files.length, names[48], names[49].endsWith(".txt")]).toEqual([50, "h2-49.png", true]);
      const text = await read(files[49]);
      expect([text.includes("Note 1 on"), text.includes("#i50")]).toEqual([true, true]);
      // This Mac's own chats take them all.
      expect(stage("chat-1", notes)).toHaveLength(51);
    }
  });

  it("say of an area that its picture isn't there", async () => {
    const areas = Array.from({ length: 50 }, (_, index) => ({ ...region(`r${index + 1}`), rect: { x: index, y: 0, width: 10, height: 10 } }));
    const files = stage(CHAT, [{ pageUrl: "http://localhost:3000/login", segments: areas.map(({ id }) => ({ type: "item" as const, itemId: id })), items: areas }]);
    const text = await read(files.at(-1)!);
    expect([files.length, text.includes("picture: region-49.png"), text.split("picture: not available").length - 1]).toEqual([50, true, 1]);
  });
});

describe("notes on HTML pages in the chat composer", () => {
  const file = htmlPageUrl({ kind: "file", path: "site/index.html" });
  const artifact = htmlPageUrl({ kind: "artifact", id: "m1", title: "Quarter plan" });
  const onPage = (n: number, pageUrl: string, text: string) => {
    const made = note(n, [`i${n}`]);
    return { ...made, pageUrl, items: made.items.map((each) => ({ ...each, href: "", text })) };
  };

  it("say the file, or the artifact, and the element's words instead of an address", async () => {
    const [text] = buildAnnotateComposerFiles([onPage(1, file, "Our plans")], () => undefined);
    expect(await read(text)).toBe(
      "Note 1 on [1: h2]\n\nSelected element: <h2>\n  selector: #i1\n  file: site/index.html\n  text: Our plans",
    );
    const [card] = buildAnnotateComposerFiles([onPage(1, artifact, "")], () => undefined);
    expect(await read(card)).toBe("Note 1 on [1: h2]\n\nSelected element: <h2>\n  selector: #i1\n  artifact: Quarter plan");
  });

  it("begin a list of several, each under its page", async () => {
    const files = buildAnnotateComposerFiles([onPage(1, file, "A"), onPage(3, artifact, "B")], () => undefined, undefined, HTML_PAGES.from);
    expect(files.at(-1)!.name).toBe(ANNOTATE_NOTES_FILE);
    const text = await read(files.at(-1)!);
    expect(text.startsWith("2 notes from HTML pages\n\nNote 1 · site/index.html\nNote 1 on")).toBe(true);
    expect(text).toContain("\n\nNote 3 · Quarter plan\nNote 3 on");
    expect(text).not.toContain("url:");
    expect(text).not.toContain("zeros-html");
  });

  it("describe an area the same way", async () => {
    const area = { ...region("r1"), href: "" };
    const files = buildAnnotateComposerFiles(
      [{ pageUrl: file, segments: [{ type: "text", text: "Here " }, { type: "item", itemId: "r1" }], items: [area] }], () => undefined);
    const text = await read(files.at(-1)!);
    expect(text).toContain("(page px)\n  file: site/index.html\n  picture: not available");
    expect(text).toContain("       selector: #card\n       text: Plan");
    expect(text).not.toContain("url:");
  });

  it("bring the element's words for a web page as well", async () => {
    const web = note(1, ["i1"]);
    const files = buildAnnotateComposerFiles(
      [{ ...web, segments: [...web.segments, { type: "item", itemId: "r1" }], items: [...web.items.map((each) => ({ ...each, text: "Our plans" })), region("r1")] }],
      () => undefined);
    const text = await read(files.at(-1)!);
    expect(text).toContain("  selector: #i1\n  url: http://localhost:3000/login\n  text: Our plans");
    expect(text).toContain("       selector: #card\n       text: Plan");
  });
});
