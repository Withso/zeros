import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ pointer: { x: 0, y: 0 }, owners: new Map<unknown, unknown>() }));
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: (contents: unknown) => fixture.owners.get(contents) ?? null },
  screen: { getCursorScreenPoint: () => fixture.pointer },
}));

import { installFirstPress } from "../first-press";

/** The main window at 100,50 with its page at 150% zoom and a Browser tab on it, and a second window of Zeros. */
function zeros() {
  const app = new EventEmitter(), told: unknown[] = [];
  const contents = () => Object.assign(new EventEmitter(), { getZoomFactor: () => 1.5 });
  const page = contents(), tab = contents(), other = contents();
  const win = { focused: false, isFocused: () => win.focused, webContents: page, getContentBounds: () => ({ x: 100, y: 50, width: 900, height: 600 }) };
  const second = { isFocused: () => false, webContents: other };
  fixture.owners = new Map<unknown, unknown>([[page, win], [tab, win], [other, second]]);
  installFirstPress(app as never, () => win as never, press => told.push(press));
  for (const each of [page, tab, other]) app.emit("web-contents-created", {}, each);
  const front = () => { win.focused = true; app.emit("browser-window-focus", {}, win); };
  const back = () => { win.focused = false; app.emit("browser-window-blur", {}, win); };
  /** What of a press with the mouse gets through to where it lands. */
  const press = (on: EventEmitter, { to = AT, button = "left", pointer = true } = {}) =>
    ([["mouseDown", AT], ["mouseMove", to], ["mouseUp", to]] as const).filter(([type, { x, y }]) => {
      if (pointer) fixture.pointer = { x, y };
      const event = { preventDefault: vi.fn() };
      on.emit("before-mouse-event", event, { type, button, x: 1, y: 1, globalX: x, globalY: y });
      return event.preventDefault.mock.calls.length === 0;
    }).map(([type]) => type);
  return { page, tab, other, told, win, front, back, press };
}
const AT = { x: 400, y: 200 }, all = ["mouseDown", "mouseMove", "mouseUp"];

describe("the click that brings Zeros to the front", () => {
  beforeEach(() => { vi.useFakeTimers(); fixture.pointer = { x: 0, y: 0 }; });

  it("only tells the page where it was, and the next one works as usual", () => {
    const { page, told, front, press } = zeros();
    front();
    expect(press(page, { to: { x: 403, y: 200 } })).toEqual([]);
    expect(told).toEqual([{ down: { x: 200, y: 100 }, up: { x: 202, y: 100 } }]);
    expect(press(page)).toEqual(all);
    expect(told).toHaveLength(1);
  });

  it("is held back in the order macOS sends it, before the word that the window is in front", () => {
    const { page, told, win, front, press } = zeros();
    win.focused = true;
    expect(press(page)).toEqual([]);
    expect(press(page)).toEqual(all);
    front();
    expect(press(page)).toEqual(all);
    expect(told).toHaveLength(1);
  });

  it("does nothing on a Browser tab, and says nothing of it to the page", () => {
    const { tab, told, front, press } = zeros();
    front();
    expect(press(tab)).toEqual([]);
    expect(press(tab)).toEqual(all);
    expect(told).toEqual([]);
  });

  it("is a usual click once Zeros has been in front for a moment", () => {
    const { page, told, front, back, press } = zeros();
    for (let round = 0; round < 2; round++) {
      front();
      vi.advanceTimersByTime(300);
      expect(press(page)).toEqual(all);
      back();
    }
    expect(told).toEqual([]);
  });

  it("is never an agent's press, a right click or a press in another window", () => {
    const { page, tab, other, told, press } = zeros();
    expect(press(tab, { pointer: false })).toEqual(all);
    expect(press(page, { button: "right" })).toEqual(all);
    expect(press(other)).toEqual(all);
    expect(told).toEqual([]);
  });
});
