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
    expect(text).toContain("#a");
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
    expect(text).toContain("2. <button>\n       selector: #card > button\n       note: inside shadow-DOM");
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
