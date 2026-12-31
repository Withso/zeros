import { EventEmitter } from "node:events";
import type { BrowserWindow, WebContents } from "electron";
import { beforeEach, expect, it, vi } from "vitest";

const { showMessageBox } = vi.hoisted(() => ({ showMessageBox: vi.fn() }));
vi.mock("electron", () => ({ dialog: { showMessageBox } }));
import { askInWindow } from "../page-questions";

interface Box { message: string; buttons: string[]; checkboxLabel?: string; signal: AbortSignal }
/** The boxes that wait for the person, and how they answer. */
let boxes: Array<{ box: Box; press: (response: number, checked?: boolean) => void }> = [];
beforeEach(() => {
  boxes = [];
  showMessageBox.mockReset().mockImplementation((parent: unknown, box: Box) => new Promise((done, fail) => {
    expect(parent).toBe(window);
    box.signal.addEventListener("abort", () => fail(new Error("aborted")));
    boxes.push({ box, press: (response, checkboxChecked = false) => done({ response, checkboxChecked }) });
  }));
});
const window = {} as BrowserWindow;
function page(electrons = true) {
  const contents = new EventEmitter(), own = vi.fn();
  if (electrons) contents.on("-run-dialog", own);
  let sees = true;
  const questions = askInWindow(contents as unknown as WebContents, () => window, () => sees);
  const asks = (dialogType: string, messageText = "Delete?") => { const answer = vi.fn(); contents.emit("-run-dialog", { dialogType, messageText }, answer); return answer; };
  return { contents, own, questions, asks, sight: (now: boolean) => { sees = now; if (!now) questions.outOfSight(); } };
}
const flush = () => new Promise(done => setImmediate(done));

it("asks in the app's window as a page of Local does, and says what the person pressed", async () => {
  const { asks, own } = page(), yes = asks("confirm");
  expect([boxes[0]!.box, yes.mock.calls]).toEqual([expect.objectContaining({ message: "Delete?", buttons: ["OK", "Cancel"], defaultId: 0, cancelId: 1, checkboxLabel: "" }), []]);
  boxes[0]!.press(0);
  await flush();
  expect(yes).toHaveBeenCalledExactlyOnceWith(true, "");
  const no = asks("confirm");
  boxes[1]!.press(1);
  await flush();
  expect(no).toHaveBeenCalledExactlyOnceWith(false, "");
  asks("alert", "Saved");
  expect(boxes[2]!.box).toMatchObject({ message: "Saved", buttons: ["OK"] });
  // Local has no `prompt`, and Electron itself is not asked beside this.
  expect(asks("prompt")).toHaveBeenCalledExactlyOnceWith(false, "");
  expect([boxes.length, own.mock.calls.length]).toEqual([3, 0]);
});

it("never asks from a page that nobody sees, and takes a question back when its page goes out of sight", async () => {
  const { asks, sight } = page();
  sight(false);
  expect(asks("alert")).toHaveBeenCalledExactlyOnceWith(false, "");
  expect(boxes).toHaveLength(0);
  sight(true);
  const open = asks("confirm");
  sight(false);
  await flush();
  expect([boxes[0]!.box.signal.aborted, open.mock.calls]).toEqual([true, [[false, ""]]]);
});

it("can be silenced from its second question on, whichever of its frames asks", async () => {
  const { asks } = page();
  asks("alert");
  boxes[0]!.press(0);
  await flush();
  const second = asks("alert");
  expect(boxes[1]!.box.checkboxLabel).toBe("Prevent this app from creating additional dialogs");
  boxes[1]!.press(0, true);
  await flush();
  expect(second).toHaveBeenCalledOnce();
  expect(asks("confirm")).toHaveBeenCalledExactlyOnceWith(false, "");
  expect(boxes).toHaveLength(2);
});

it("closes the question of a page that is gone, and answers nothing any more", async () => {
  const { contents, asks } = page(), open = asks("confirm");
  contents.emit("-cancel-dialogs");
  await flush();
  expect([boxes[0]!.box.signal.aborted, open.mock.calls]).toEqual([true, []]);
});

it("leaves everything to Electron if that asks in another way one day", () => {
  const { contents } = page(false);
  expect(contents.listenerCount("-run-dialog")).toBe(0);
});
