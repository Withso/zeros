// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalCommandState } from "@zeros/protocol/terminal-command";

const world = vi.hoisted(() => ({ offer: null as unknown, online: true, sent: [] as unknown[][], answer: null as null | ((state: object) => void), opened: [] as string[] }));
vi.mock("../use-run-offer", () => ({ useRunOffer: (folder: string | null) => folder && world.offer }));
vi.mock("../run-output", async original => ({ ...await original<object>(), RunOutput: ({ output }: { output: { read(): { data: string } } }) => createElement("pre", null, output.read().data) }));
vi.mock("../open-run", () => ({ openRunTerminal: (key: string) => { world.opened.push(key); } }));
vi.mock("../runs", async () => {
  const { CommandRuns } = await import("../command-runs");
  return { commandRuns: new CommandRuns({
    command: args => new Promise(resolve => { world.sent.push(["run", args.cwd, args.command]); world.answer = state => resolve({ sessionId: args.sessionId, state: state as never }); }),
    stop: sessionId => { world.sent.push(["stop", sessionId]); }, session: (_cwd, name) => name, online: () => world.online, gone: () => false, follow: () => () => {},
    wake: async () => { world.sent.push(["wake"]); return new Promise(() => {}); }, hidden: { add() {}, forget() {}, end: id => { world.sent.push(["end", id]); } }, save() {},
  }) };
});

import { TooltipProvider } from "../../../shared/ui/primitives";
import { MarkdownCodeBlock } from "../../agent/renderers/markdown-code-block";
import { commandRuns } from "../runs";

const text = { source: "chat", part: "reply", folder: "/repo", active: true }, place = { folder: "/repo", cwd: "/repo" }, CLOUD = "cloud://a/b";
const cloud = { label: "Run in cloud", place: { folder: CLOUD, cwd: CLOUD }, here: { folder: CLOUD, cwd: "/Users/arun/code/web", here: true } };
let host: HTMLElement, root: Root;
const show = (props: Partial<Parameters<typeof MarkdownCodeBlock>[0]> = {}) => act(async () => root.render(createElement(TooltipProvider, null, createElement(MarkdownCodeBlock as never, { code: "pnpm test\n", lang: "bash", runs: text, ...props }))));
const buttons = () => [...document.querySelectorAll("button")].map(button => button.getAttribute("aria-label"));
const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const click = (label: string, detail = 1) => act(async () => { button(label).dispatchEvent(new MouseEvent("click", { bubbles: true, detail })); });
const press = (key: string, more: KeyboardEventInit = {}) => act(async () => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more })); await new Promise(resolve => setTimeout(resolve)); });
const answer = (state: Partial<TerminalCommandState> = {}) => act(async () => { world.answer!({ output: "", ...state }); });
const box = () => host.querySelector<HTMLElement>("[data-command-run]");
const words = () => box()?.querySelector('span[role="status"].truncate')?.textContent;
const run = () => commandRuns.get(JSON.stringify(["chat", "reply", 0, "pnpm test"]))!;
const hear = (event: object) => act(async () => commandRuns.data({ sessionId: run().sessionId!, data: "", ...event }));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { constructor(private readonly seen: (entries: object[]) => void) {} observe() { this.seen([{ isIntersecting: true }]); } disconnect() {} });
  HTMLElement.prototype.checkVisibility ??= () => true;
  Object.assign(world, { offer: { label: "Run", place }, online: true, sent: [], answer: null, opened: [] });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  commandRuns.forget(() => true);
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("which blocks have Run", () => {
  it("stands before Copy on a command, and nothing starts without a click", async () => {
    await show();
    expect(buttons()).toEqual(["Run", "Copy code"]);
    await show({ code: "pnpm test\n" });
    expect([world.sent, box()]).toEqual([[], null]);
  });

  it.each([
    ["another language", { lang: "ts" }], ["a block that is still being written", { open: true }], ["output between the commands", { code: "$ node -v\nv24.1.0\n" }],
    ["a text whose commands can't run", { runs: undefined }],
  ])("isn't on %s", async (_what, props) => {
    await show(props);
    expect(buttons()).toEqual(["Copy code"]);
  });

  it("isn't where no terminal can open", async () => {
    world.offer = null;
    await show();
    expect(buttons()).toEqual(["Copy code"]);
  });

  it("is off with the reason while its workspace can't be used", async () => {
    world.offer = { label: "Run in cloud", place, off: "The workspace is asleep" };
    await show();
    expect(button("Run in cloud").getAttribute("aria-disabled")).toBe("true");
    await click("Run in cloud");
    expect(world.sent).toEqual([]);
  });
});

describe("a run", () => {
  it("goes from running to its exit code, and × gives the plain command back", async () => {
    await show();
    await click("Run");
    expect(world.sent).toEqual([["run", "/repo", { run: "pnpm test" }]]);
    expect([buttons(), words(), box()!.textContent]).toEqual([["Stop", "Copy code"], "Running…", "Running…Waiting for output…"]);
    await answer();
    expect(buttons()).toEqual(["Stop", "Copy code", "Open terminal"]);
    await hear({ data: "1 passed\n", command: true });
    expect(box()!.querySelector("pre")!.textContent).toBe("1 passed\n");
    await hear({ commandEnd: { exitCode: 0 } });
    expect([buttons(), words()]).toEqual([["Run", "Copy code", "Open terminal", "Close"], "Exited with code 0"]);
    await click("Close");
    expect([box(), buttons()]).toEqual([null, ["Run", "Copy code"]]);
  });

  it("shows only its status line when it printed nothing", async () => {
    await show();
    await click("Run");
    await answer({ end: { exitCode: 1 } });
    expect(box()!.textContent).toBe("Exited with code 1");
  });

  it("says that a command didn't start whose shell never got to it, with Run back and its terminal to look at", async () => {
    await show();
    await click("Run");
    await answer({ start: "silent" });
    expect(box()!.textContent).toBe("The command didn't start");
    expect(buttons()).toEqual(["Run", expect.stringMatching(/copy/i), "Open terminal", "Close"]);
  });

  it("says that it was stopped because nobody asked for it", async () => {
    await show();
    await click("Run");
    await answer({ end: { exitCode: 130, stopped: "unattended" } });
    expect(words()).toBe("Stopped after 24 hours");
  });

  it("counts a double click once, on Run and on Stop", async () => {
    await show();
    await click("Run"); await click("Stop", 2);
    expect([world.sent.length, words()]).toEqual([1, "Running…"]);
    await answer();
    await click("Stop");
    expect(words()).toBe("Stopping…");
    await hear({ commandEnd: { exitCode: 130, stopped: true } });
    expect(words()).toBe("Stopped");
    await click("Run", 2);
    expect(world.sent.filter(([what]) => what === "run")).toHaveLength(1);
  });

  it("takes a press for what the button was then, and none right after the end", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const pointer = (label: string) => act(async () => { button(label).dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
      const started = () => world.sent.filter(([what]) => what === "run").length;
      const over = async () => { await answer(); await hear({ commandEnd: { exitCode: 0 } }); };
      await show();
      await click("Run");
      // Down on Stop, up on Run.
      await pointer("Stop");
      await over();
      vi.advanceTimersByTime(5_000);
      await click("Run");
      expect(started()).toBe(1);
      await pointer("Run"); await click("Run");
      expect(started()).toBe(2);
      // Meant for Stop, and too late.
      await over();
      vi.advanceTimersByTime(400);
      await pointer("Run"); await click("Run");
      button("Run").focus();
      await press("Enter"); await click("Run", 0);
      vi.advanceTimersByTime(200);
      expect(started()).toBe(2);
      await press("Enter"); await click("Run", 0);
      expect(started()).toBe(3);
    } finally { vi.useRealTimers(); }
  });

  it("keeps the focus on its button, and a held key does nothing more", async () => {
    await show();
    button("Run").focus();
    const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    await click("Run", 0);
    expect(document.activeElement).toBe(button("Stop"));
    button("Stop").dispatchEvent(held);
    expect(held.defaultPrevented).toBe(true);
  });

  it("opens its own terminal from the arrow and keeps the box", async () => {
    await show();
    await click("Run");
    await answer();
    await click("Open terminal");
    expect([world.opened, words()]).toEqual([[run().key], "Running…"]);
  });

  it("is still there when the text is made anew, but not under another command in its place", async () => {
    await show();
    await click("Run");
    await answer({ output: "ready\n" });
    await act(async () => root.render(null));
    await show();
    expect(box()!.querySelector("pre")!.textContent).toBe("ready\n");
    await show({ code: "pnpm build\n" });
    expect(box()).toBeNull();
    await show({ index: 1 });
    expect(box()).toBeNull();
    expect(world.sent).toHaveLength(1);
  });

  it("says that its workspace wakes first", async () => {
    world.offer = { ...cloud, asleep: true };
    await show();
    await click("Run in cloud");
    expect([world.sent, box()!.textContent]).toEqual([[["wake"]], "Waiting for workspace"]);
  });
});

describe("the choice of this Mac", () => {
  const menu = () => [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent);
  const rightClick = (label: string) => act(async () => { button(label).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });

  it("isn't there for a workspace on this Mac", async () => {
    await show();
    await rightClick("Run");
    button("Run").focus();
    await press("ArrowDown");
    expect(menu()).toEqual([]);
  });

  it("opens with a right click, names the folder, and runs there", async () => {
    world.offer = cloud;
    await show();
    await rightClick("Run in cloud");
    expect(menu()).toEqual(["Run locally~/code/web"]);
    await act(async () => { document.querySelector<HTMLElement>('[role="menuitem"]')!.click(); });
    expect(world.sent).toEqual([["run", "/Users/arun/code/web", { run: "pnpm test" }]]);
    expect(words()).toBe("Running on this Mac…");
    await answer({ end: { exitCode: 0 } });
    expect(words()).toBe("Exited with code 0 on this Mac");
  });

  it.each(["ArrowDown", "ContextMenu"])("opens from the keyboard with %s", async key => {
    world.offer = cloud;
    await show();
    button("Run in cloud").focus();
    await press(key);
    expect(menu()).toHaveLength(1);
  });
});
