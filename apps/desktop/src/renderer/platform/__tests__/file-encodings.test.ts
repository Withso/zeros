import { beforeEach, describe, expect, it, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  nativeInvoke: vi.fn(),
  known: vi.fn(() => false),
}));
vi.mock("../runtime", () => ({ isNativeRuntime: () => true, nativeInvoke: mocks.nativeInvoke }));
vi.mock("../bridge/active-bridge", () => ({ getActiveBridge: () => ({
  request: async ({ op, params }: { op: string; params: unknown }) => {
    try { return { type: "WORKSPACE_RESPONSE", result: await mocks.request(op, params) }; }
    catch (error) {
      if (error instanceof Error && "code" in error) return { type: "WORKSPACE_ERROR", code: error.code, message: error.message };
      throw error;
    }
  },
}) }));
vi.mock("../bridge/workspace-id-resolver", () => ({ resolveBridgeWorkspaceIdForCwd: async (_: unknown, cwd: string) => cwd, resolveExactBridgeWorkspaceIdForCwd: async () => null }));
vi.mock("../../state/projects-store", () => ({ isKnownProjectRoot: mocks.known }));

import { publishCloudRepositoryLayouts } from "../bridge/cloud-repository-routing";
import { readWorkspaceFile, writeWorkspaceFile } from "../files";

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const ANOTHER_COMPUTER = remoteWorkspaceKey({ hostId: "33333333-3333-4333-8333-333333333333", workspaceId: "44444444-4444-4444-8444-444444444444" });
const save = { expectedContent: "café", encoding: "windows-1252" };

beforeEach(() => {
  vi.clearAllMocks();
  publishCloudRepositoryLayouts(new Map([[CLOUD, null]]));
  mocks.known.mockReturnValue(false);
  mocks.request.mockResolvedValue({ kind: "success", path: "a.txt", bytes: 5 });
  mocks.nativeInvoke.mockResolvedValue({ kind: "success", path: "a.txt", bytes: 5 });
});

describe("saving a file in an older encoding", () => {
  // A version that doesn't know encodings needs `content`, so it refuses this before it writes.
  it.each([[CLOUD, false], ["/registered/main", true]] as const)("never calls the text `content` for %s", async (cwd, known) => {
    mocks.known.mockReturnValue(known);
    await expect(writeWorkspaceFile(cwd, "a.txt", "café ", save)).resolves.toMatchObject({ kind: "success" });
    expect(mocks.request).toHaveBeenCalledExactlyOnceWith("file.write", { workspaceId: cwd, path: "a.txt", encodedText: "café ", ...save });
  });

  it("does the same in a Local worktree, and asks for UTF-8 only when told to", async () => {
    await writeWorkspaceFile("/worktree", "a.txt", "café ", save);
    expect(mocks.nativeInvoke).toHaveBeenCalledExactlyOnceWith("write_file", { cwd: "/worktree", path: "a.txt", encodedText: "café ", ...save });
    await writeWorkspaceFile("/worktree", "a.txt", "café →", { ...save, convert: true });
    expect(mocks.nativeInvoke).toHaveBeenLastCalledWith("write_file", { cwd: "/worktree", path: "a.txt", encodedText: "café →", ...save, convert: true });
  });

  it("reports an older worker's refusal as a refusal, not as a lost connection", async () => {
    mocks.request.mockRejectedValue(Object.assign(new Error("File content must be text."), { code: "VALIDATION_FAILED" }));
    await expect(writeWorkspaceFile(CLOUD, "a.txt", "café ", save)).resolves.toEqual({ kind: "error", path: "a.txt", bytes: 0 });
    mocks.request.mockRejectedValue(new Error("The workspace is stopped."));
    await expect(writeWorkspaceFile(CLOUD, "a.txt", "café ", save)).rejects.toThrow("stopped");
  });

  it("leaves a UTF-8 save as it was", async () => {
    await writeWorkspaceFile(CLOUD, "a.txt", "é");
    expect(mocks.request).toHaveBeenCalledExactlyOnceWith("file.write", { workspaceId: CLOUD, path: "a.txt", content: "é" });
  });
});

describe("reading", () => {
  it("passes on the encoding the file was shown in", async () => {
    mocks.nativeInvoke.mockResolvedValue({ kind: "text", path: "a.txt", bytes: 3, content: "caf", encoding: "windows-1252" });
    await expect(readWorkspaceFile("/worktree", "a.txt", { encoding: "windows-1252" })).resolves.toMatchObject({ encoding: "windows-1252" });
    expect(mocks.nativeInvoke).toHaveBeenCalledWith("read_file", { cwd: "/worktree", path: "a.txt", encoding: "windows-1252" });
    mocks.request.mockResolvedValue({ kind: "text", path: "a.txt", bytes: 3, content: "caf", encoding: "windows-1252" });
    await readWorkspaceFile(CLOUD, "a.txt", { encoding: "windows-1252" });
    expect(mocks.request).toHaveBeenCalledWith("file.read", { workspaceId: CLOUD, path: "a.txt", encoding: "windows-1252" });
  });

  it("treats a � from an older worker as a letter it couldn't read", async () => {
    mocks.request.mockResolvedValue({ kind: "text", path: "a.txt", bytes: 4, content: "caf\ufffd" });
    await expect(readWorkspaceFile(CLOUD, "a.txt")).resolves.toMatchObject({ encoding: "unknown" });
    mocks.request.mockResolvedValue({ kind: "text", path: "a.txt", bytes: 6, content: "caf\ufffd", encoding: "utf-8" });
    await expect(readWorkspaceFile(CLOUD, "a.txt")).resolves.toMatchObject({ encoding: "utf-8" });
    mocks.request.mockResolvedValue({ kind: "text", path: "a.txt", bytes: 5, content: "café" });
    await expect(readWorkspaceFile(CLOUD, "a.txt")).resolves.toEqual({ kind: "text", path: "a.txt", bytes: 5, content: "café" });
  });

  it("sends no encoding to another computer", async () => {
    await expect(readWorkspaceFile(ANOTHER_COMPUTER, "a.txt", { encoding: "windows-1252" })).rejects.toThrow();
    await expect(writeWorkspaceFile(ANOTHER_COMPUTER, "a.txt", "café ", save)).rejects.toThrow();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.nativeInvoke).not.toHaveBeenCalled();
  });
});
