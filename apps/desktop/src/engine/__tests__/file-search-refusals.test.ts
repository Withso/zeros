import { expect, it, vi } from "vitest";
import { FILE_SEARCH_ENDED_CODE, FILE_SEARCH_PATTERN_CODE } from "@zeros/protocol/file-search";
import { GitError } from "../git/errors";
import { ZerosEngine } from "../index";
import type { TransportClient } from "../transport/types";
import type { EngineMessage } from "../types";

it.each([FILE_SEARCH_ENDED_CODE, FILE_SEARCH_PATTERN_CODE] as const)("answers %s with its code and reports no engine error", async (code) => {
  const send = vi.fn();
  const engine = Object.create(ZerosEngine.prototype) as {
    handleWorkspaceMessage(message: EngineMessage, client: TransportClient): Promise<void>;
  };
  Object.assign(engine, {
    workspace: { isWriteOp: () => false, lifecycleMutationWorkspaceId: () => null, handle: async () => { throw new GitError({ code, message: "No." }); } },
  });
  await engine.handleWorkspaceMessage(
    { type: "WORKSPACE_REQUEST", id: "search", source: "browser", timestamp: 1, op: "file.search", params: {} },
    { id: "window", kind: "local", close: vi.fn(), send },
  );
  expect(send.mock.calls.map(([message]) => message)).toEqual([expect.objectContaining({ type: "WORKSPACE_ERROR", requestId: "search", code, message: "No." })]);
});
