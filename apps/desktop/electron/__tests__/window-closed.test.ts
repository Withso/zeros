import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OWNER_WARNING_THRESHOLD, onWindowClosed } from "../window-closed";

afterEach(() => vi.restoreAllMocks());

describe("onWindowClosed", () => {
  it("fans every owner out from one native listener, in order, once", () => {
    const win = new EventEmitter();
    const calls: number[] = [];
    for (let owner = 0; owner < 12; owner += 1) onWindowClosed(win, () => calls.push(owner));
    expect(win.listenerCount("closed")).toBe(1);
    win.emit("closed");
    win.emit("closed");
    expect(calls).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it("keeps windows apart and forgets an unsubscribed owner", () => {
    const first = new EventEmitter();
    const second = new EventEmitter();
    const kept = vi.fn();
    const dropped = vi.fn();
    const other = vi.fn();
    onWindowClosed(first, kept);
    onWindowClosed(first, dropped)();
    onWindowClosed(second, other);
    first.emit("closed");
    expect(kept).toHaveBeenCalledTimes(1);
    expect(dropped).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
  });

  it("still runs later owners when one throws, then surfaces the error", () => {
    const win = new EventEmitter();
    const later = vi.fn();
    onWindowClosed(win, () => {
      throw new Error("owner failed");
    });
    onWindowClosed(win, later);
    expect(() => win.emit("closed")).toThrow("owner failed");
    expect(later).toHaveBeenCalledTimes(1);
  });

  it("still reports a leak through the fan-out", () => {
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const win = new EventEmitter();
    for (let owner = 0; owner <= OWNER_WARNING_THRESHOLD + 5; owner += 1) onWindowClosed(win, () => undefined);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0]?.[1]).toBe("MaxListenersExceededWarning");
  });
});

// Every main-window owner adds its own `closed` listener, and eleven of them tripped Node's
// MaxListenersExceededWarning at every launch. They share onWindowClosed; only a window's own creator may listen
// natively (a preview window, the computer-use panel).
it("main-process window owners subscribe through onWindowClosed", () => {
  const root = path.resolve(__dirname, "..");
  const native = /\.(?:on|once|addListener|prependListener)\(\s*["']closed["']/;
  const allowed = new Map([
    ["window-closed.ts", 1],
    ["browser-preview-window.ts", 1],
    [path.join("computer-use", "control-panel.ts"), 1],
  ]);
  const found = new Map<string, number>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = entry.name;
      const file = path.join(dir, name);
      if (name === "__tests__" || name === "node_modules") continue;
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && /\.tsx?$/.test(name)) {
        const count = readFileSync(file, "utf8").split("\n").filter((line) => native.test(line)).length;
        if (count > 0) found.set(path.relative(root, file), count);
      }
    }
  };
  walk(root);
  expect(Object.fromEntries(found)).toEqual(Object.fromEntries(allowed));
});
