// @vitest-environment jsdom

import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace, WorkspaceSetupInfo } from "../../../../platform/git";

const fx = vi.hoisted(() => ({
  info: null as WorkspaceSetupInfo | null,
  dispatch: vi.fn(),
  run: vi.fn(),
  state: { chats: [{ id: "chat-1", kind: "chat" as const }], activeChatId: "chat-1" as string | null },
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() },
}));
vi.mock("../../../../platform/git", async (original) => ({
  ...(await original<typeof import("../../../../platform/git")>()),
  workspaceSetupInfo: async () => fx.info,
  workspaceRerunSetup: fx.run,
}));
vi.mock("../../../../state/store", () => ({
  useWorkspaceDispatch: () => fx.dispatch,
  useWorkspaceStore: (select: (state: typeof fx.state) => unknown) => select(fx.state),
}));
vi.mock("../../../../state/use-active-workspace", () => ({ useActiveWorkspace: () => ({ workspace: null, repository: null }) }));
vi.mock("../../../../state/use-projects", () => ({ useProjects: () => ({ projects: [] }) }));
vi.mock("../../../../platform/bridge/use-bridge", () => ({ useBridge: () => null }));
vi.mock("../../../../shared/ui/primitives/elements", () => ({ toast: fx.toast }));

import { buildFixSetupPrompt, buildWriteSetupPrompt, setupLogTail } from "../setup-agent-prompts";
import { SetupView } from "../setup-tab";

describe("setup agent briefs", () => {
  it.each([true, false])("asks for a committed script, run actions and one list to save, never a settings edit (cloud: %s)", (cloud) => {
    const text = buildWriteSetupPrompt({ cloud });
    expect(text).toContain("scripts/setup.sh");
    expect(text).toMatch(/idempotent/);
    expect(text).toMatch(/Start each one, check that it comes up, then stop only what you started/);
    expect(text).toMatch(/^- Setup: /m);
    expect(text).toMatch(/^- Run actions: /m);
    expect(text).toMatch(/say what is missing/);
    expect(text).toMatch(/Never put a secret in the script/);
    expect(text).toMatch(/Don't edit Zeros settings files/);
  });

  it("asks for files to copy on this computer only, since a cloud machine clones the repository", () => {
    const local = buildWriteSetupPrompt({ cloud: false });
    expect(local).toMatch(/^- Files to copy: /m);
    expect(local).toContain("git worktree list");
    expect(local).toContain(".worktreeinclude");
    // A pattern without a leading slash also matches inside node_modules.
    expect(local).toContain("starting with `/`");
    expect(local).toMatch(/don't open files that may hold secrets/);
    const cloud = buildWriteSetupPrompt({ cloud: true });
    expect(cloud).not.toMatch(/files to copy|main checkout|worktree/i);
    expect(cloud).toMatch(/say which repository each line is for/);
  });

  it("carries the command and only the plain last 200 lines of the log", () => {
    const log = Array.from({ length: 250 }, (_, i) => `\x1b[31mline ${i + 1}\x1b[0m`).join("\r\n") + "\r\n\r\n";
    expect(setupLogTail(log).split("\n")).toHaveLength(200);
    const text = buildFixSetupPrompt({ command: "pnpm install", log });
    expect(text).toContain("```\npnpm install\n```");
    expect(text).toContain("Last 200 lines of the setup log");
    expect(text).toContain("line 250");
    expect(text).not.toContain("line 50\n");
    expect(text).not.toContain("\x1b");
  });

  it("fences a log that itself holds backticks, and says when the log is gone", () => {
    expect(buildFixSetupPrompt({ command: "make", log: "```oops```" })).toContain("````\n```oops```\n````");
    expect(buildFixSetupPrompt({ command: null, log: "" })).toMatch(/log is no longer available/);
  });
});

describe("Setup tab agent buttons", () => {
  const workspace = { id: "ws-setup-agent", path: "/fixture/setup-agent", repoRoot: "/fixture" } as Workspace;
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // xterm reads the device pixel ratio through matchMedia, which jsdom lacks.
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    fx.dispatch.mockReset();
    fx.toast.info.mockReset();
    fx.state.activeChatId = "chat-1";
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
  const render = async (info: WorkspaceSetupInfo, id = workspace.id) => {
    fx.info = info;
    await act(async () => {
      root.render(h(SetupView, { workspace: { ...workspace, id }, visible: true, onBusyChange: () => {} }));
    });
    await act(async () => { await Promise.resolve(); });
  };
  const button = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name);
  const appended = () => fx.dispatch.mock.calls.map(([action]) => action).filter((a) => a.type === "ENQUEUE_COMPOSER_APPEND");

  it("uses the restore id only while the offer stands and refreshes a stale click quietly", async () => {
    fx.run.mockResolvedValueOnce({ ok: false, hasCommand: false }).mockResolvedValueOnce({ ok: true, hasCommand: true });
    fx.toast.error.mockClear();
    const info = { hasCommand: true, command: "make deps", log: "", truncated: false };
    await render({ ...info, state: null, setupRestoreId: "restored" });
    fx.info = { ...info, state: "passed" };
    await act(async () => button("Run setup again")!.click());
    expect(fx.run.mock.calls[0]![0].setupRestoreId).toBe("restored");
    expect(fx.toast.error).not.toHaveBeenCalled();
    await act(async () => button("Run setup again")!.click());
    expect(fx.run.mock.calls[1]![0].setupRestoreId).toBeUndefined();
  });

  it("keeps the ordinary Run setup button reachable for the permission tooltip", async () => {
    await render({ hasCommand: true, command: null, state: null, log: "", truncated: false, blocked: "Needs permission" });
    expect(button("Run setup")?.getAttribute("aria-disabled")).toBe("true");
    expect(button("Run setup")?.disabled).toBe(false);
    expect(container.textContent).not.toContain("Needs permission");
  });

  it("offers Write with agent beside Add setup script and only fills the composer", async () => {
    await render({ hasCommand: false, command: null, state: null, log: "", truncated: false });
    expect(button("Add setup script")).toBeDefined();
    await act(async () => button("Write with agent")!.click());
    expect(appended()).toEqual([expect.objectContaining({
      append: expect.objectContaining({ chatId: "chat-1", source: "manual", text: buildWriteSetupPrompt({ cloud: false }) }),
    })]);
  });

  it("leaves files to copy out of the brief in a cloud workspace", async () => {
    const id = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    await render({ hasCommand: false, command: null, state: null, log: "", truncated: false }, id);
    await act(async () => button("Write with agent")!.click());
    expect(appended()[0]?.append.text).toBe(buildWriteSetupPrompt({ cloud: true }));
  });

  it("offers Fix with agent beside Rerun setup on a failed run, with its log", async () => {
    await render({ hasCommand: true, command: "pnpm install", state: "failed", log: "ERR_PNPM_FETCH_404\r\n", truncated: false });
    expect(button("Rerun setup")).toBeDefined();
    await act(async () => button("Fix with agent")!.click());
    const text = appended()[0]?.append.text as string;
    expect(text).toContain("pnpm install");
    expect(text).toContain("ERR_PNPM_FETCH_404");
  });

  it("offers Fix with agent on a restored failed result, and not on a passed one", async () => {
    await render({ hasCommand: true, command: "pnpm install", state: "failed", log: "", truncated: false });
    expect(button("Run setup again")).toBeDefined();
    await act(async () => button("Fix with agent")!.click());
    expect(appended()[0]?.append.text).toMatch(/log is no longer available/);
    await render({ hasCommand: true, command: "pnpm install", state: "passed", log: "", truncated: false }, "ws-setup-passed");
    expect(button("Run setup again")).toBeDefined();
    expect(button("Fix with agent")).toBeUndefined();
  });

  it("asks for a chat instead of appending when none is open", async () => {
    fx.state.activeChatId = null;
    await render({ hasCommand: false, command: null, state: null, log: "", truncated: false });
    await act(async () => button("Write with agent")!.click());
    expect(appended()).toEqual([]);
    expect(fx.toast.info).toHaveBeenCalledWith("Open a chat to ask an agent.");
  });
});
