import { hashString } from "./use-viewed-files";
import { loadWorkspaceFileRead } from "../../workspace-file-data-cache";
import { eagerUntrackedPaths } from "./large-change-set";
import type { FileChangeStatus } from "@/renderer/platform/git";
import type { ChangedFile } from "./changes-parse";

/** SVG comes back as an image by default. Count the same source the card displays. */
export function untrackedFileReadQuery(cwd: string, path: string) {
  return { cwd, path, source: /\.svg$/i.test(path) };
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  const body = content.endsWith("\n") ? content.slice(0, -1) : content;
  return body.length === 0 ? 0 : body.split("\n").length;
}

/** Untracked paths appear in no diff, so their "+N" is their own line count. */
export async function buildUntrackedFiles(
  folder: string,
  paths: string[],
  review?: (path: string, text: string) => () => Promise<void>,
): Promise<ChangedFile[]> {
  const files = new Map<string, ChangedFile>(
    paths.map((path) => [
      path,
      {
        path,
        status: "untracked" as FileChangeStatus,
        additions: 0,
        deletions: 0,
        lineCountsKnown: false,
        patch: "",
        binary: false,
        staged: false,
        committed: false,
        isNewFile: true,
        hash: "",
      },
    ]),
  );
  if (folder) {
    const eager = eagerUntrackedPaths(paths);
    await Promise.all(
      [...eager].map(async (path) => {
        // If a filesystem event lands during this read, the generation-guarded
        // cache keeps its result from replacing the current file snapshot.
        const result = await loadWorkspaceFileRead(
          untrackedFileReadQuery(folder, path),
          { force: true },
        ).catch(() => null);
        // A path removed between status and this read is not a clickable row;
        // other non-text results leave its line counts unknown.
        if (
          result?.kind === "error" &&
          result.error === "file no longer exists on disk"
        ) {
          files.delete(path);
          return;
        }
        if (result?.kind === "text" && result.content != null) {
          const current = files.get(path);
          if (current) {
            files.set(path, {
              ...current,
              ...(review && { discardRemote: review(path, result.content) }),
              additions: countLines(result.content),
              deletions: 0,
              lineCountsKnown: true,
              hash: hashString(result.content),
            });
          }
        }
      }),
    );
  }
  return paths.flatMap((path) => {
    const file = files.get(path);
    return file ? [file] : [];
  });
}
