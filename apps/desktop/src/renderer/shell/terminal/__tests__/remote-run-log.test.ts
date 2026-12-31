// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const screen = vi.hoisted(() => ({ text: "", resets: 0, writes: [] as string[], convertEol: undefined as boolean | undefined }));
const readRunLog = vi.hoisted(() => vi.fn());
vi.mock("@xterm/xterm", () => ({ Terminal: class {
  options = {}; rows = 24; cols = 80;
  constructor(options: { convertEol?: boolean }) { screen.convertEol = options.convertEol; }
  loadAddon() {} open() {} refresh() {} dispose() {}
  parser = { registerOscHandler: () => ({ dispose() {} }) }; element = undefined;
  hasSelection() { return false; } onSelectionChange() { return { dispose() {} }; }
  reset() { screen.resets++; screen.text = ""; }
  write(chunk: string) { screen.writes.push(chunk); screen.text += chunk; }
} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { proposeDimensions() { return undefined; } fit() {} } }));
vi.mock("../../../platform/git", async original => ({
  ...await original<typeof import("../../../platform/git")>(), workspaceRunLog: readRunLog,
}));

import { toast } from "../../../shared/ui/primitives/elements";
import { RemoteRunLog } from "../remote-run-log";
import { runPreviewCache } from "../run-preview-cache";
import { runSessionId } from "../../../platform/workspace-run-identity";

let root: Root, error: ReturnType<typeof vi.spyOn>;
const render = (props: Partial<Parameters<typeof RemoteRunLog>[0]> = {}) => act(async () => root.render(h(RemoteRunLog, {
  workspaceId: "/fixture/run", actionId: "check", operationId: "first", running: true, ...props,
})));
const later = (ms = 1500) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const reply = (log: string, truncated = false) => ({ log, truncated });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.assign(screen, { text: "", resets: 0, writes: [] });
  readRunLog.mockReset();
  error = vi.spyOn(toast, "error").mockReturnValue(1);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("writes only what is new, and starts afresh for a different log", async () => {
  readRunLog.mockResolvedValueOnce(reply("one\r\n")).mockResolvedValueOnce(reply("one\r\ntwo\r\n")).mockResolvedValueOnce(reply("two\r\nthree\r\n", true));
  await render();
  await later();
  expect(screen.writes).toEqual(["one\r\n", "two\r\n"]);
  await later();
  expect(screen).toMatchObject({ text: "…\r\ntwo\r\nthree\r\n", resets: 1 });
});

it("tells the Open button which address the run printed, once it did", async () => {
  readRunLog.mockResolvedValueOnce(reply("> vite\n")).mockResolvedValueOnce(reply("> vite\nLocal: http://localhost:5173/\n"));
  const address = () => runPreviewCache.peek({ folderKey: "/fixture/run", workspaceId: "/fixture/run", sessionId: runSessionId("/fixture/run", "check"), startedAt: null, run: "first" });
  await render();
  expect(address()).toBeNull();
  await later();
  expect(address()).toBe("http://localhost:5173/");
});

it("starts each line at the left, though a script on another computer ends it with a bare LF", async () => {
  readRunLog.mockResolvedValueOnce(reply("one\ntwo\n"));
  await render();
  expect(screen).toMatchObject({ convertEol: true, text: "one\ntwo\n" });
});

it("adds only the new lines to a long log that lost its oldest ones, so a reader keeps their place", async () => {
  const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `line ${from + i}\n`).join("");
  readRunLog.mockResolvedValueOnce(reply(lines(0, 100))).mockResolvedValueOnce(reply(lines(20, 120), true)).mockResolvedValueOnce(reply(lines(30, 130), true))
    .mockResolvedValueOnce(reply(lines(400, 500), true));
  await render();
  await later();
  await later();
  expect(screen).toMatchObject({ writes: [lines(0, 100), lines(100, 120), lines(120, 130)], resets: 0 });
  await later();
  expect(screen).toMatchObject({ text: `…\r\n${lines(400, 500)}`, resets: 1 });
});

it("keeps the log and keeps reading when a read fails, and says so once", async () => {
  readRunLog.mockResolvedValueOnce(reply("one\r\n"))
    .mockRejectedValueOnce(new Error("Too late")).mockRejectedValueOnce(new Error("Too late")).mockResolvedValueOnce(reply("one\r\ntwo\r\n"))
    .mockRejectedValueOnce(new Error("Again"));
  await render();
  await later();
  await later();
  expect(screen.text).toBe("one\r\n");
  expect(document.body.textContent).toBe("");
  expect(error.mock.calls).toEqual([["Too late"]]);
  await later();
  expect(screen.text).toBe("one\r\ntwo\r\n");
  await later();
  expect(error.mock.calls).toEqual([["Too late"], ["Again"]]);
});

it("reads the end of a finished run again when that read fails, but not for ever", async () => {
  readRunLog.mockResolvedValueOnce(reply("one\r\n")).mockRejectedValueOnce(new Error("Gone")).mockResolvedValueOnce(reply("one\r\nend\r\n"));
  await render();
  await render({ running: false });
  await later();
  expect(screen.text).toBe("one\r\nend\r\n");
  readRunLog.mockReset().mockRejectedValue(new Error("Gone"));
  await render({ running: false, operationId: "second" });
  await later(60_000);
  expect(readRunLog).toHaveBeenCalledTimes(4);
});

it("drops the answer for a run that is no longer shown", async () => {
  let answer!: (value: object) => void;
  readRunLog.mockReturnValueOnce(new Promise(resolve => { answer = resolve; })).mockResolvedValue(reply("second\r\n"));
  await render();
  await render({ operationId: "second" });
  await act(async () => answer(reply("first\r\n")));
  expect(screen.text).toBe("second\r\n");
});
