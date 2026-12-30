// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({ sent: [] as unknown[][] }));
const snapshot = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock("../use-run-offer", () => ({ useRunOffer: (folder: string | null) => folder && { label: "Run", place: { folder, cwd: folder } } }));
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

import { TooltipProvider } from "../../../shared/ui/primitives";
import { FileViewer } from "../../../shell/workbench/tabs/file-viewer";
import { commandRuns } from "../runs";

const block = (text: string, lang = "bash") => `\`\`\`${lang}\n${text}\n\`\`\`\n\n`;
const README = `# Start\n\n${block("pnpm install")}${block("pnpm dev")}${block("const a = 1;", "ts")}`;
let host: HTMLElement, root: Root;
type Props = Parameters<typeof FileViewer>[0];
const show = (content: string | null, props: Partial<Props> = {}) => act(async () => {
  const path = props.path ?? "README.md";
  snapshot.data = content === null ? { kind: "error", path, error: "file no longer exists on disk" } : { kind: "text", path, bytes: content.length, content };
  root.render(createElement(TooltipProvider, null, createElement(FileViewer, { tabId: "files", active: true, cwd: "/repo", path, workspaceId: null, refreshKey: 0, fileEditor: true, viewerMode: "preview", ...props })));
});
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const cards = () => [...host.querySelectorAll<HTMLElement>(".zeros-md-codeblock")];
const buttons = (label: string) => cards().map(card => card.querySelectorAll(`button[aria-label="${label}"]`).length);
/** The command above each box. */
const boxes = () => [...host.querySelectorAll("[data-command-run]")].map(box => box.previousElementSibling?.querySelector("code, pre")?.textContent?.trim());
const run = (at: number) => act(async () => { cards()[at]!.querySelector('button[aria-label="Run"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  world.sent = [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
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

  it.each([["has another command there", README.replace("pnpm dev", "pnpm start")], ["is gone", null]])("ends the command when the file %s", async (_how, content) => {
    await show(README);
    await run(1);
    await show(content);
    expect(boxes()).toEqual([]);
    await wait(5_000);
    expect(world.sent.at(-1)).toEqual(["end"]);
  });

  it("goes on while the file is only being written", async () => {
    await show(README);
    await run(1);
    await show("");
    await wait(500);
    await show(null);
    await wait(500);
    await show(README);
    await wait(10_000);
    expect([boxes(), world.sent.length]).toEqual([["pnpm dev"], 1]);
  });
});
