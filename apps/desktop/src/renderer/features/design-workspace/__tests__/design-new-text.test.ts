// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), frame: vi.fn() }));
vi.mock("../state/design-workspace-cache", () => ({ refreshDesignWorkspaceSnapshot: mocks.refresh }));
vi.mock("../../../platform/git", () => ({ designFrame: mocks.frame }));

import { readDesignNewText } from "../state/design-new-text";

const text = { nodeId: "text-1", frame: "home.html", canvasX: 40, canvasY: 60 };
const page = (inside: string, sourceVersion = "b") => ({ source: `<!doctype html><html><body>${inside}</body></html>`, sourceVersion });

describe("readDesignNewText", () => {
  beforeEach(() => {
    mocks.refresh.mockReset().mockResolvedValue({ frames: [
      { file: "home.html", kind: "frame", x: 0, y: 0, sourceVersion: "a" },
      { file: "loose.html", kind: "text", x: 40, y: 60, sourceVersion: "a" },
      { file: "far.html", kind: "text", x: 400, y: 60, sourceVersion: "a" },
    ] });
    mocks.frame.mockReset();
  });

  it("finds the words of a save whose answer was lost, in the version that has them", async () => {
    mocks.frame.mockResolvedValue(page('<main data-oid="main"><div data-oid="text-1">A &amp; b\nc</div></main>'));
    expect(await readDesignNewText("ws", text)).toMatchObject({ frame: { file: "home.html", sourceVersion: "b" }, words: "A & b\nc" });
  });

  it("says that they aren't there, and which version the frame has now", async () => {
    mocks.frame.mockResolvedValue(page('<main data-oid="main"></main>'));
    expect(await readDesignNewText("ws", text)).toMatchObject({ frame: { file: "home.html", sourceVersion: "a" }, words: null });
    expect(await readDesignNewText("ws", { ...text, frame: "gone.html" })).toEqual({ frame: null, words: null });
  });

  it("looks for a text beside the frames only where it was put", async () => {
    mocks.frame.mockResolvedValue(page('<div data-oid="text-1">Loose</div>'));
    expect(await readDesignNewText("ws", { ...text, frame: null })).toMatchObject({ frame: { file: "loose.html" }, words: "Loose" });
    expect(mocks.frame.mock.calls).toEqual([["ws", "loose.html"]]);
    mocks.frame.mockResolvedValue(page('<div data-oid="other">Loose</div>'));
    expect(await readDesignNewText("ws", { ...text, frame: null })).toEqual({ frame: null, words: null });
  });
});
