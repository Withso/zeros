import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bridgeGitStatus,
  bridgeGitChangeCounts,
  bridgeGitChangeLineCounts,
  bridgeGitHasChanges,
  bridgeGitDiff,
  bridgeGitShow,
  bridgeGitBlame,
  bridgeGitLog,
  bridgeGhPrSync,
  workspaceOp,
} from "../workspace-bridge";
import type { RuntimeClient } from "../ws-client";

const reads = [
  ["gh.prSync", (bridge: RuntimeClient) => bridgeGhPrSync(bridge, "ws-a")],
  ["git.status", (bridge: RuntimeClient) => bridgeGitStatus(bridge, "ws-a")],
  [
    "git.changeCounts",
    (bridge: RuntimeClient) => bridgeGitChangeCounts(bridge, "ws-a"),
  ],
  [
    "git.changeLineCounts",
    (bridge: RuntimeClient) => bridgeGitChangeLineCounts(bridge, "ws-a"),
  ],
  [
    "git.hasChanges",
    (bridge: RuntimeClient) => bridgeGitHasChanges(bridge, "ws-a"),
  ],
  [
    "git.diff",
    (bridge: RuntimeClient) =>
      bridgeGitDiff(bridge, {
        workspaceId: "ws-a",
        mode: "worktree-vs-base",
        rawPatch: true,
      }),
  ],
  [
    "git.show",
    (bridge: RuntimeClient) =>
      bridgeGitShow(bridge, { workspaceId: "ws-a", sha: "a".repeat(40) }),
  ],
  [
    "git.blame",
    (bridge: RuntimeClient) =>
      bridgeGitBlame(bridge, { workspaceId: "ws-a", filePath: "a.ts" }),
  ],
  [
    "git.log",
    (bridge: RuntimeClient) => bridgeGitLog(bridge, { workspaceId: "ws-a" }),
  ],
] as const;

/** Simulate a busy engine using the budget the helper supplies to the transport. */
function slowBridge(delayMs: number) {
  return {
    request: (message: { op: string }, timeoutMs: number) =>
      new Promise((resolve, reject) => {
        const deadline = setTimeout(() => {
          clearTimeout(response);
          reject(new Error("Request timeout: WORKSPACE_REQUEST"));
        }, timeoutMs);
        const response = setTimeout(() => {
          clearTimeout(deadline);
          resolve({ type: "WORKSPACE_RESPONSE", op: message.op, result: {} });
        }, delayMs);
      }),
  } as unknown as RuntimeClient;
}

afterEach(() => vi.useRealTimers());

describe("Git and GitHub observation budgets", () => {
  it("falls back once to the same comparison's file list when the patch cannot fit", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ type: "WORKSPACE_ERROR", op: "git.diff", code: "GIT_OUTPUT_TOO_LARGE", message: "This result is too large." })
      .mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", op: "git.diff", result: { summary: true, files: [], hunks: [] } });
    const result = await bridgeGitDiff({ request } as unknown as RuntimeClient, {
      workspaceId: "ws-a", mode: "index-vs-head", rawPatch: true, summaryLimit: 100,
    });
    expect(result.summary).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]![0].params).toEqual({ ...request.mock.calls[0]![0].params, summaryLimit: 0 });
  });

  it.each(reads)(
    "keeps a slow %s pending through the old 10s cutoff",
    async (_op, read) => {
      vi.useFakeTimers();
      const failed = vi.fn();
      const completed = vi.fn();
      const request = read(slowBridge(45_000)).then(completed, failed);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(failed).not.toHaveBeenCalled();
      expect(completed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(35_000);
      await request;
      expect(completed).toHaveBeenCalledOnce();
      expect(failed).not.toHaveBeenCalled();
    },
  );

  it.each(reads)("still bounds a stalled %s", async (_op, read) => {
    vi.useFakeTimers();
    const request = read(slowBridge(120_000)).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await request).toEqual(
      new Error("Request timeout: WORKSPACE_REQUEST"),
    );
  });

  it("keeps the ordinary workspace read default at 10s", async () => {
    vi.useFakeTimers();
    const request = workspaceOp(slowBridge(45_000), "chats.list").catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await request).toEqual(
      new Error("Request timeout: WORKSPACE_REQUEST"),
    );
  });
});
