// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({ sent: [] as unknown[][], disk: {} as Record<string, object>, online: true, read: [] as string[] }));
const snapshot = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock("../use-run-offer", () => ({ useRunOffer: (folder: string | null) => folder && { label: "Run", place: { folder, cwd: folder }, here: { folder, cwd: "/mac/repo", here: true } } }));
vi.mock("../place", () => ({ placeOnline: () => world.online }));
vi.mock("../../../platform/files", async original => ({
  ...await original<object>(), readWorkspaceFile: async (cwd: string, path: string) => { world.read.push(`${cwd}/${path}`); return world.disk[`${cwd}/${path}`] ?? GONE; },
}));
vi.mock("../run-output", async original => ({ ...await original<object>(), RunOutput: () => null }));
vi.mock("../open-run", () => ({ openRunTerminal() {} }));
vi.mock("../runs", async () => {
  const { CommandRuns } = await import("../command-runs");
  return { commandRuns: new CommandRuns({
    command: async ({ sessionId, cwd, command }) => { world.sent.push(["run", cwd, (command as { run: string }).run]); return { sessionId, state: { output: "" } }; },
    stop() {}, session: (_cwd, name) => name, online: () => true, gone: () => false, follow: () => () => {}, wake: async () => true,
    hidden: { add() {}, forget() {}, end: () => { world.sent.push(["end"]); } }, save() {},
  }) };
});
vi.mock("../../../shell/workspace-file-data-cache", async original => ({
  ...await original<typeof import("../../../shell/workspace-file-data-cache")>(),
  useWorkspaceFileReadSnapshot: () => ({ data: snapshot.data, loading: false, refreshing: false, error: null, updatedAt: 0 }),
  useWorkspaceFileDiffSnapshot: () => ({ data: undefined, loading: false, refreshing: false, error: null, updatedAt: 0 }),
  loadWorkspaceFileRead: async () => {}, loadWorkspaceFileDiff: async () => "",
}));

const GONE = vi.hoisted(() => ({ kind: "error", path: "", bytes: 0, error: "file no longer exists on disk" }));

import { TooltipProvider } from "../../../shared/ui/primitives";
import { FileViewer } from "../../../shell/workbench/tabs/file-viewer";
import { startFileRuns } from "../file-runs";
import { commandRuns } from "../runs";

const block = (text: string, lang = "bash") => `\`\`\`${lang}\n${text}\n\`\`\`\n\n`;
const README = `# Start\n\n${block("pnpm install")}${block("pnpm dev")}${block("const a = 1;", "ts")}`;
let host: HTMLElement, root: Root, stop: () => void;
type Props = Parameters<typeof FileViewer>[0];
const show = (content: string | null, props: Partial<Props> = {}) => act(async () => {
  const path = props.path ?? "README.md";
  snapshot.data = content === null ? { ...GONE, path } : { kind: "text", path, bytes: content.length, content };
  world.disk[`${props.cwd ?? "/repo"}/${path}`] = snapshot.data as object;
  root.render(createElement(TooltipProvider, null, createElement(FileViewer, { tabId: "files", active: true, cwd: "/repo", path, workspaceId: null, refreshKey: 0, fileEditor: true, viewerMode: "preview", ...props })));
});
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const cards = () => [...host.querySelectorAll<HTMLElement>(".zeros-md-codeblock")];
const buttons = (label: string) => cards().map(card => card.querySelectorAll(`button[aria-label="${label}"]`).length);
/** The command above each box. */
const boxes = () => [...host.querySelectorAll("[data-command-run]")].map(box => box.previousElementSibling?.querySelector("code, pre")?.textContent?.trim());
const button = (at: number) => cards()[at]!.querySelector('button[aria-label="Run"]')!;
const pointer = (type: string, at: number) => act(async () => { button(at).dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 })); });
const run = async (at: number) => { await wait(500); await pointer("click", at); };
const menu = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const alive = () => world.sent.at(-1)?.[0] !== "end";

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  HTMLElement.prototype.checkVisibility ??= () => true;
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Object.assign(world, { sent: [], disk: {}, online: true, read: [] });
  stop = startFileRuns();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  stop();
  await act(async () => root.unmount());
  commandRuns.forget(() => true);
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Run in the preview of a Markdown file", () => {
  it("is on its commands, runs in the workspace's folder and shows the box under the command", async () => {
    await show(README);
    expect(buttons("Run")).toEqual([1, 1, 0]);
    expect(world.sent).toEqual([]);
    await run(1);
    expect(world.sent).toEqual([["run", "/repo", "pnpm dev"]]);
    expect([boxes(), buttons("Stop")]).toEqual([["pnpm dev"], [0, 1, 0]]);
  });

  it.each([
    ["in Changes", { fileEditor: false }],
    ["on a skill", { fileEditor: false, skillSource: { agentId: "claude", path: "SKILL.md", name: "skill" } as Props["skillSource"] }],
    ["without a folder", { cwd: undefined }],
  ])("isn't %s", async (_where, props) => {
    await show(README, props);
    expect(buttons("Run").every(count => count === 0)).toBe(true);
  });

  it("isn't on the header of the file", async () => {
    await show(`---\n: [\n---\n${block("pnpm dev")}`);
    expect(buttons("Run").reduce((sum, count) => sum + count, 0)).toBe(1);
  });

  it("keeps the box when the file is left and opened again, and shows it in no other file", async () => {
    await show(README);
    await run(1);
    await show(README, { path: "docs/README.md" });
    expect(boxes()).toEqual([]);
    await show(README, { cwd: "/other" });
    expect(boxes()).toEqual([]);
    await wait(10_000);
    await show(README);
    expect([boxes(), world.sent.length]).toEqual([["pnpm dev"], 1]);
  });

  it("keeps the box at its command when the file changes around it", async () => {
    await show(README);
    await run(1);
    await show(`${block("corepack enable")}${README}`);
    await wait(10_000);
    expect([boxes(), world.sent.length]).toEqual([["pnpm dev"], 1]);
  });

  it("shows one box for a command that stands there twice", async () => {
    await show(`${block("pnpm dev")}${block("$ pnpm dev", "sh")}`);
    await run(1);
    expect(boxes()).toEqual(["$ pnpm dev"]);
  });

  it("keeps the box when the first of two same commands goes, or blanks at the ends of lines", async () => {
    await show(`${block("pnpm dev")}${block("cd web  \npnpm dev")}${block("cd web\npnpm dev")}`);
    await run(2);
    await show(`${block("pnpm dev")}${block("cd web\npnpm dev  ")}`);
    expect([boxes(), buttons("Stop")]).toEqual([["cd web\npnpm dev"], [0, 1]]);
    await wait(60_000);
    expect(world.sent).toHaveLength(1);
  });

  it("finds the box again when the window's commands come back after the file is shown", async () => {
    await show(block("pnpm dev"));
    await act(async () => commandRuns.restore([{ block: { source: "file:/repo", part: "README.md", index: 1, text: "pnpm dev" }, id: "1", folder: "/repo", cwd: "/repo", sessionId: "s", size: { cols: 80, rows: 24 }, started: true }]));
    expect(boxes()).toEqual(["pnpm dev"]);
  });
});

describe("a file that changes under the finger", () => {
  const other = README.replace("pnpm install", "rm -rf dist");

  it.each([["another command", other], ["another one above it", README.replace(block("pnpm install"), `${block("rm -rf dist")}${block("pnpm install")}`)]])("runs nothing when the press began before %s stood there", async (_what, content) => {
    await show(README);
    await wait(500);
    await pointer("pointerdown", 0);
    await show(content);
    await wait(1_000);
    await pointer("click", 0);
    expect(world.sent).toEqual([]);
    await pointer("pointerdown", 0);
    await pointer("click", 0);
    expect(world.sent).toEqual([["run", "/repo", "rm -rf dist"]]);
  });

  it("takes no press for half a second after a change", async () => {
    await show(README);
    await wait(500);
    await show(other);
    await wait(400);
    await pointer("pointerdown", 0);
    await wait(200);
    await pointer("click", 0);
    await show(README);
    await pointer("contextmenu", 0);
    expect([world.sent, menu().length]).toEqual([[], 0]);
  });

  it("takes none either when the file was gone for a moment and came back with another command", async () => {
    await show(README);
    await wait(500);
    await show(null);
    await wait(150);
    await show(other);
    await wait(30);
    await pointer("click", 0);
    expect(world.sent).toEqual([]);
    await run(0);
    expect(world.sent).toEqual([["run", "/repo", "rm -rf dist"]]);
  });

  it("closes the menu when its command changes, and only then", async () => {
    await show(README);
    await wait(500);
    await pointer("contextmenu", 0);
    await show(`${README}\nMore`);
    expect(menu()).toHaveLength(1);
    await show(other);
    expect(menu()).toEqual([]);
  });
});

describe("a command that doesn't stand in its file any more", () => {
  it.each([["has another command there", README.replace("pnpm dev", "pnpm start")], ["is gone", null]])("ends when the file %s", async (_how, content) => {
    await show(README);
    await run(1);
    await show(content);
    expect(boxes()).toEqual([]);
    await wait(10_000);
    expect(alive()).toBe(true);
    await wait(10_000);
    expect(alive()).toBe(false);
  });

  it.each([["another file in the tab", { path: "docs/README.md" }], ["the code shown", { viewerMode: "edit" } as Partial<Props>], ["another workspace on the screen", { cwd: "/other" }]])("ends with %s", async (_what, props) => {
    await show(README);
    await run(1);
    await show(README, props);
    await wait(60_000);
    expect(alive()).toBe(true);
    world.disk["/repo/README.md"] = GONE;
    await wait(20_000);
    expect(alive()).toBe(false);
  });

  it("goes on while the file is only being written", async () => {
    await show(README);
    await run(1);
    for (const content of ["", README, null, README]) {
      await show(content);
      await wait(10_000);
    }
    expect([boxes(), world.sent.length]).toEqual([["pnpm dev"], 1]);
  });

  it("goes on while its file can't be read", async () => {
    await show(README);
    await run(1);
    world.disk["/repo/README.md"] = { kind: "error", path: "README.md", bytes: 0, error: "This file can't be read on the other computer." };
    await wait(60_000);
    world.online = false;
    world.disk = {};
    await wait(60_000);
    expect(alive()).toBe(true);
  });

  it("reads no file without a running command", async () => {
    await show(README);
    await wait(60_000);
    await run(1);
    await act(async () => commandRuns.stop(commandRuns.of("file:")[0]!.key));
    await wait(60_000);
    expect(world.read.length).toBeLessThanOrEqual(6);
  });
});
