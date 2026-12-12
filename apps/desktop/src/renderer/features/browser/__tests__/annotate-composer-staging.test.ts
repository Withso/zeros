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
import type { AnnotateElementItem } from "../annotate-model";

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
});
