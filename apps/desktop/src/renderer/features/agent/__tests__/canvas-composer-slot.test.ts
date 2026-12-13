import { describe, expect, it } from "vitest";

import {
  closeCanvasComposer,
  hasCanvasComposerHost,
  openCanvasComposer,
  readCanvasComposer,
  registerCanvasComposerHost,
} from "../canvas-composer-slot";

const element = {} as HTMLElement;

describe("canvas composer slot", () => {
  it("holds one slot, closed only by its owner or by anyone", () => {
    openCanvasComposer({ owner: "ws_a", chatId: "chat_1", element });
    closeCanvasComposer("ws_b");
    expect(readCanvasComposer()).toMatchObject({ owner: "ws_a", chatId: "chat_1" });
    openCanvasComposer({ owner: "ws_b", chatId: "chat_2", element });
    closeCanvasComposer("ws_a");
    expect(readCanvasComposer()?.owner).toBe("ws_b");
    closeCanvasComposer();
    expect(readCanvasComposer()).toBeNull();
  });

  it("keeps the same slot object when the same slot is opened again", () => {
    openCanvasComposer({ owner: "ws_a", chatId: "chat_1", element });
    const first = readCanvasComposer();
    openCanvasComposer({ owner: "ws_a", chatId: "chat_1", element });
    expect(readCanvasComposer()).toBe(first);
    closeCanvasComposer();
  });

  it("keeps a chat's host until every surface lending it is released", () => {
    expect(hasCanvasComposerHost("chat_1")).toBe(false);
    const first = registerCanvasComposerHost("chat_1");
    const second = registerCanvasComposerHost("chat_1");
    first();
    first();
    expect(hasCanvasComposerHost("chat_1")).toBe(true);
    expect(hasCanvasComposerHost("chat_2")).toBe(false);
    second();
    expect(hasCanvasComposerHost("chat_1")).toBe(false);
    expect(hasCanvasComposerHost(null)).toBe(false);
  });
});
