import type { DriveOperations, DriveReply, DriveStream } from "../../shared/drive";
import { getActiveBridge, onActiveBridgeConnected } from "./bridge/active-bridge";
import { workspaceOp } from "./bridge/workspace-bridge";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { openWorkspaceMedia } from "./file-media";
import { nativePathForFile } from "./runtime";

export type * from "../../shared/drive";
function operation<K extends keyof DriveOperations>(name: K) {
  return async (params: DriveOperations[K][0]): Promise<DriveReply<DriveOperations[K][1]>> => {
    if ("repoRoot" in params && params.repoRoot.startsWith("cloud://")) return { available: false, reason: "cloud" };
    if ("repoRoot" in params && isRemoteDestinationValue(params.repoRoot))
      return { available: false, reason: "remote" };
    const bridge = getActiveBridge();
    if (!bridge) return { available: false, reason: "io" };
    try {
      return (await workspaceOp(
        bridge,
        "drive." + name,
        params,
        name === "downloadFolder" ||
          name === "deleteFolder" ||
          name === "upload" ||
          name === "list" ||
          name === "delete" ||
          name === "undoDelete"
          ? 600000
          : 30000,
      )) as DriveReply<DriveOperations[K][1]>;
    } catch {
      return { available: false, reason: "io" };
    }
  };
}
export const drive = {
  drives: operation("drives"),
  folder: operation("folder"),
  find: operation("find"),
  rename: operation("rename"),
  create: operation("create"),
  save: operation("save"),
  deleteFolder: operation("deleteFolder"),
  downloadFolder: operation("downloadFolder"),

  chatChanges: operation("chatChanges"),
  undoChange: operation("undoChange"),
  get: operation("get"),
  list: operation("list"),
  search: operation("search"),
  bin: operation("bin"),
  changes: operation("changes"),
  history: operation("history"),
  read: operation("read"),
  upload: operation("upload"),
  delete: operation("delete"),
  undoDelete: operation("undoDelete"),
  restore: operation("restore"),
  configure: operation("configure"),
  sourceForFile: nativePathForFile,
  async openMedia(stream: DriveStream) {
    const bridge = getActiveBridge();
    return openWorkspaceMedia({ ...stream, cwd: "" }, async ({ offset, length }) => {
      if (!bridge || bridge !== getActiveBridge()) throw Error("gone");
      const result = await operation("readRange")({
        versionId: stream.versionId,
        offset,
        length,
      });
      if (!result.available) throw Error(result.reason);
      return result;
    });
  },
  async export(input: DriveOperations["export"][0]): Promise<DriveReply<{ saved: string | null }>> {
    const stream = await operation("export")(input);
    if (!stream.available) return stream;
    try {
      const lease = await drive.openMedia(stream);
      try {
        return {
          available: true,
          saved: await lease.download(stream.path.split("/").at(-1)!),
        };
      } finally {
        lease.release();
      }
    } catch {
      return { available: false, reason: "io" };
    }
  },
  subscribe(refresh: () => void) {
    let stop: (() => void) | undefined;
    const detach = onActiveBridgeConnected((client, { initial }) => {
      stop?.();
      stop = client.on("DB_CHANGED", (message) => {
        if (message.type === "DB_CHANGED" && message.kinds.includes("drive")) refresh();
      });
      if (!initial) refresh();
    });
    return () => {
      detach();
      stop?.();
    };
  },
};
