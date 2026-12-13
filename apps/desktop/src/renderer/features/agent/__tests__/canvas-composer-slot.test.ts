import { describe, expect, it } from "vitest";

import { closeCanvasComposer, openCanvasComposer, readCanvasComposer } from "../canvas-composer-slot";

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
});
