import { expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  receive: undefined as ((request: { sourceId: string; requestId: string; offset: number; length: number }) => void) | undefined,
  invoke: vi.fn(async (_command: string, _args: Record<string, unknown>) => "zeros-media://file/fixture"),
  read: vi.fn(),
}));
vi.mock("../runtime", () => ({
  isNativeRuntime: () => true,
  nativeInvoke: native.invoke,
  nativeListen: async (_name: string, receive: typeof native.receive) => {
    native.receive = receive;
    return () => {};
  },
}));
vi.mock("../files", () => ({ createWorkspaceMediaReader: () => native.read }));

it("releases native backpressure when an already-queued range arrives after its preview closes", async () => {
  const { openWorkspaceMedia } = await import("../file-media");
  const lease = await openWorkspaceMedia({ cwd: "/repo", path: "clip.webm", bytes: 10,
    media: { version: "1:2:10", mimeType: "video/webm" } });
  const sourceId = native.invoke.mock.calls.find(([command]) => command === "file_media_open")![1].sourceId as string;
  lease.release();
  native.receive!({ sourceId, requestId: "already-queued", offset: 0, length: 10 });
  await vi.waitFor(() => expect(native.invoke).toHaveBeenCalledWith("file_media_reply", { requestId: "already-queued", error: true }));
  expect(native.read).not.toHaveBeenCalled();
});

it("reports delivered ranges and cancels just the download, even with the lease held", async () => {
  const { openWorkspaceMedia } = await import("../file-media");
  native.invoke.mockClear();
  const input = { cwd: "/repo", path: "clip.webm", bytes: 10, media: { version: "1:2:10", mimeType: "video/webm" } };
  const preview = await openWorkspaceMedia(input);
  const lease = await openWorkspaceMedia(input);
  const sourceId = native.invoke.mock.calls[1][1].sourceId as string;
  const controller = new AbortController(), onProgress = vi.fn();
  let fail!: (error: Error) => void;
  native.invoke.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
  const download = lease.download("clip.webm", { signal: controller.signal, onProgress });
  native.read.mockResolvedValue({ bytes: 3, base64: "YWJj" });
  native.receive!({ sourceId, requestId: "part", offset: 3, length: 3 });
  await vi.waitFor(() => expect(native.invoke).toHaveBeenCalledWith("file_media_reply", { requestId: "part", base64: "YWJj" }));
  expect(onProgress).toHaveBeenCalledWith(6);
  controller.abort();
  expect(native.invoke).toHaveBeenCalledWith("file_media_close", { sourceId });
  fail(new Error("Media read cancelled"));
  await expect(download).resolves.toBeNull();
  lease.release();
  expect(native.invoke.mock.calls.filter(([name]) => name === "file_media_close")).toHaveLength(1);
  preview.release();
});

it("keeps a confirmed save when cancellation loses the race with rename", async () => {
  const { openWorkspaceMedia } = await import("../file-media");
  const lease = await openWorkspaceMedia({ cwd: "/repo", path: "clip.webm", bytes: 10,
    media: { version: "1:2:10", mimeType: "video/webm" } });
  const controller = new AbortController();
  native.invoke.mockResolvedValueOnce("/saved/clip.webm");
  const result = lease.download("clip.webm", { signal: controller.signal, onProgress: vi.fn() });
  controller.abort();
  await expect(result).resolves.toBe("/saved/clip.webm");
  lease.release();
});
