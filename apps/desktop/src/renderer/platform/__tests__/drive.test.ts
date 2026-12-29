import { beforeEach, expect, it, vi } from "vitest";
import { drive } from "../drive";

const call = vi.hoisted(() => vi.fn());
const release = vi.hoisted(() => vi.fn());
const download = vi.hoisted(() => vi.fn());
const connection = vi.hoisted(() => ({ on: vi.fn() }));
vi.mock("../bridge/active-bridge", () => ({
  getActiveBridge: () => connection,
  onActiveBridgeConnected: (fn: (client: unknown, info: object) => void) => {
    fn(connection, { initial: true });
    return () => {};
  },
}));
vi.mock("../bridge/workspace-bridge", () => ({ workspaceOp: call }));
vi.mock("../file-media", () => ({ openWorkspaceMedia: async () => ({ download, release }) }));
beforeEach(() => vi.clearAllMocks());

it("keeps remote and Cloud projects off the Local wire", async () => {
  for (const repoRoot of ["cloud://room", "remote://machine/checkout"]) {
    expect(await drive.get({ repoRoot })).toMatchObject({ available: false });
  }
  expect(call).not.toHaveBeenCalled();
});
it("downloads the requested immutable version and releases cancelled and failed dialogs", async () => {
  call.mockResolvedValue({ available: true, versionId: "version", path: "folder/a.txt" });
  download.mockResolvedValueOnce(null).mockRejectedValueOnce(Error("failed"));
  expect(await drive.export({ versionId: "version" })).toEqual({ available: true, saved: null });
  expect(download).toHaveBeenCalledWith("a.txt");
  expect(await drive.export({ fileId: "file" })).toEqual({ available: false, reason: "io" });
  expect(release).toHaveBeenCalledTimes(2);
});
it("refreshes only on Drive invalidations and unsubscribes on close", () => {
  const off = vi.fn(),
    refresh = vi.fn();
  connection.on.mockReturnValue(off);
  const stop = drive.subscribe(refresh);
  const receive = connection.on.mock.calls[0][1];
  receive({ type: "DB_CHANGED", kinds: ["settings"] });
  receive({ type: "DB_CHANGED", kinds: ["drive"] });
  expect(refresh).toHaveBeenCalledTimes(1);
  stop();
  expect(off).toHaveBeenCalledOnce();
});
