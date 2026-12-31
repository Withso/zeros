// The engine's post-create chain: submodules, then setup, then run-on-create.
// The submodule step itself is covered in git/__tests__/submodules*.test.ts.

import { afterEach, describe, expect, it, vi } from "vitest";

import type { EngineMessage } from "../types";
import type { TransportClient } from "../transport/types";

const submoduleStep = vi.hoisted(() => ({
  fetch: vi.fn<(workspaceId: string, signal?: AbortSignal) => Promise<string | null>>(),
}));
vi.mock("../git/submodules", () => ({
  fetchCreatedWorkspaceSubmodules: submoduleStep.fetch,
}));

import * as gitState from "../git/state";
import { ZerosEngine } from "../index";

interface Internals {
  workspace: {
    pendingSetup: Map<string, import("../git/setup-runner").PendingSetup>;
    submoduleFetcher: ((workspaceId: string) => Promise<void>) | null;
    isWriteOp(op: string): boolean;
    lifecycleMutationWorkspaceId(op: string, params: Record<string, unknown>): string | null;
    handle(op: string, params?: Record<string, unknown>, opts?: { remote?: boolean }): Promise<unknown>;
  };
  setup: {
    start(args: { workspaceId: string; command: string; onPassed?: () => void }): Promise<void>;
    recordNote(workspaceId: string, note: string): void;
  };
  workspaceAllowsProcessStart(workspaceId: string | null): boolean;
  startRunOnCreateActions(workspaceId: string): void;
  workspaceProcessStarts: Map<string, Set<Promise<unknown>>>;
  handleWorkspaceMessage(
    msg: Extract<EngineMessage, { type: "WORKSPACE_REQUEST" }>,
    client: TransportClient,
  ): Promise<void>;
}

function client(): TransportClient {
  return { id: "client-local", kind: "local", send: vi.fn(), close: vi.fn() };
}

let port = 29_960;
function engine(setupCommand: string | null, automation?: "off") {
  const state = new ZerosEngine({ root: "/tmp/zeros-submodule-chain", port: port++ }) as unknown as Internals;
  vi.spyOn(state.workspace, "isWriteOp").mockReturnValue(false);
  vi.spyOn(state.workspace, "lifecycleMutationWorkspaceId").mockReturnValue(null);
  vi.spyOn(state.workspace, "handle").mockResolvedValue({
    workspaceId: "ws_sub",
    branch: "b",
    path: "/tmp/zeros-submodule-chain/ws",
    status: "in-progress",
    setupCommand,
    ...(automation ? { automation } : {}),
  });
  const order: string[] = [];
  let allowed = true;
  vi.spyOn(state, "workspaceAllowsProcessStart").mockImplementation(() => allowed);
  vi.spyOn(state.setup, "start").mockImplementation(async (args) => {
    order.push("setup");
    args.onPassed?.();
  });
  vi.spyOn(state.setup, "recordNote").mockImplementation((_id, note) => {
    order.push(`note:${note}`);
  });
  vi.spyOn(state, "startRunOnCreateActions").mockImplementation(() => {
    order.push("run-on-create");
  });
  return { state, order, block: () => { allowed = false; } };
}

async function create(state: Internals): Promise<void> {
  await state.handleWorkspaceMessage(
    {
      type: "WORKSPACE_REQUEST",
      id: "create-1",
      source: "browser",
      timestamp: 1,
      op: "workspace.create",
      params: { repoRoot: "/tmp/zeros-submodule-chain/repo" },
    } as Extract<EngineMessage, { type: "WORKSPACE_REQUEST" }>,
    client(),
  );
}

afterEach(() => {
  submoduleStep.fetch.mockReset();
  vi.restoreAllMocks();
});

describe("workspace.create post-create chain", () => {
  it("fetches submodules first, reports through the Setup log, then runs setup and run-on-create", async () => {
    let finish!: (note: string | null) => void;
    submoduleStep.fetch.mockImplementation((_id, signal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      return new Promise((resolve) => { finish = resolve; });
    });
    const { state, order } = engine("pnpm install");
    await create(state);
    await vi.waitFor(() => expect(submoduleStep.fetch).toHaveBeenCalledWith("ws_sub", expect.any(AbortSignal)));
    // Archive/delete drains this start like any other workspace process start.
    expect(state.workspaceProcessStarts.get("ws_sub")?.size).toBe(1);
    expect(order).toEqual([]);
    expect(state.workspace.pendingSetup.get("ws_sub")).toEqual({ automatic: { command: "pnpm install" }, requests: 0 });

    finish("Submodules: 1 fetched, 0 skipped, 0 failed.\r\n\r\n");
    await vi.waitFor(() => expect(order).toHaveLength(3));
    expect(state.workspace.pendingSetup.has("ws_sub")).toBe(false);
    expect(order).toEqual([
      "note:Submodules: 1 fetched, 0 skipped, 0 failed.\r\n\r\n",
      "setup",
      "run-on-create",
    ]);
  });

  it.each(["pnpm install", null])("drops delayed creation work after restore (setup %s)", async command => {
    let release!: () => void;
    submoduleStep.fetch.mockImplementation(() => new Promise(resolve => { release = () => resolve(null); }));
    const { state, order } = engine(command);
    await create(state);
    await vi.waitFor(() => expect(release).toBeDefined());
    vi.spyOn(gitState, "getWorkspaceMeta").mockReturnValue("restored");
    release();
    await new Promise(resolve => setImmediate(resolve));
    expect(order).toEqual([]);
  });

  it("drops a late run-on-create callback even after somebody used the restore offer", async () => {
    const { state, order } = engine("make deps");
    submoduleStep.fetch.mockResolvedValue(null);
    let passed: (() => void) | undefined;
    vi.mocked(state.setup.start).mockImplementation(async args => { passed = args.onPassed; });
    await create(state);
    await vi.waitFor(() => expect(passed).toBeDefined());
    vi.spyOn(gitState, "getWorkspaceById").mockReturnValue({ archivedHead: "saved" } as import("../git/types").Workspace);
    passed!();
    expect(order).toEqual([]);
  });

  it("still runs setup when the submodule step fails", async () => {
    submoduleStep.fetch.mockRejectedValue(new Error("boom"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { state, order } = engine("pnpm install");
    await create(state);
    await vi.waitFor(() => expect(order).toEqual(["setup", "run-on-create"]));
    expect(error).toHaveBeenCalled();
  });

  it("stops counting creation's setup as pending when it can't start", async () => {
    submoduleStep.fetch.mockResolvedValue(null);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { state } = engine("pnpm install");
    vi.mocked(state.setup.start).mockRejectedValue(new Error("No shell"));
    await create(state);
    expect(state.workspace.pendingSetup.has("ws_sub")).toBe(true);
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(state.workspace.pendingSetup.has("ws_sub")).toBe(false);
  });

  it("starts run-on-create directly when there is no setup command and nothing to report", async () => {
    submoduleStep.fetch.mockResolvedValue(null);
    const { state, order } = engine(null);
    await create(state);
    await vi.waitFor(() => expect(order).toEqual(["run-on-create"]));
  });

  it("aborts the fetch once archive or delete blocks the workspace", async () => {
    let seen: AbortSignal | undefined;
    submoduleStep.fetch.mockImplementation((_id, signal) => {
      seen = signal;
      return new Promise((resolve) => signal!.addEventListener("abort", () => resolve(null)));
    });
    const { state, order, block } = engine("pnpm install");
    await create(state);
    await vi.waitFor(() => expect(seen).toBeDefined());
    block();
    await vi.waitFor(() => expect(seen!.aborted).toBe(true), { timeout: 2_000 });
    await vi.waitFor(() => expect(state.workspaceProcessStarts.has("ws_sub")).toBe(false));
    expect(order).toEqual([]);
  });

  it("starts no submodule fetch, setup or run-on-create for a workspace created with automation off", async () => {
    submoduleStep.fetch.mockResolvedValue("Submodules: 1 fetched, 0 skipped, 0 failed.\r\n\r\n");
    const { state, order } = engine("pnpm install", "off");
    const processStart = vi.mocked(state.workspaceAllowsProcessStart);
    await create(state);
    // Let any chained background work run before checking that none started.
    for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve));
    expect(submoduleStep.fetch).not.toHaveBeenCalled();
    expect(processStart).not.toHaveBeenCalled();
    expect(state.workspaceProcessStarts.has("ws_sub")).toBe(false);
    expect(order).toEqual([]);
  });

  it("wires the same step into workspace.createFromBranch", async () => {
    submoduleStep.fetch.mockResolvedValue("Submodules: 1 fetched, 0 skipped, 0 failed.\r\n\r\n");
    const { state, order } = engine("pnpm install");
    await state.workspace.submoduleFetcher!("ws_branch");
    expect(submoduleStep.fetch).toHaveBeenCalledWith("ws_branch", expect.any(AbortSignal));
    expect(order).toEqual(["note:Submodules: 1 fetched, 0 skipped, 0 failed.\r\n\r\n"]);
  });
});
