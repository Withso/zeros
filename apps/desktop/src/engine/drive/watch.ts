import { watch } from "node:fs";
import { basename } from "node:path";
import chokidar from "chokidar";
import { ignored } from "./folder-io";

// A watcher is only a hint. Each burst gets one verified reconciliation.
// The periodic pass also covers a lost event or an unavailable native watcher.
export function watchFinder(root: string, refresh: () => void) {
  let timer: NodeJS.Timeout | undefined;
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 500);
    timer.unref();
  };
  const skip = (path: string) => ignored(basename(path)) || basename(path) === ".git";
  const watcher =
    process.platform === "darwin"
      ? watch(root, { recursive: true, persistent: false }, (_, path) => {
          if (!path || !skip(path)) changed();
        })
      : chokidar
          .watch(root, { ignoreInitial: true, followSymlinks: false, depth: 16, ignored: skip, persistent: false })
          .on("all", changed);
  watcher.on("error", () => console.warn("[drive] Finder watcher unavailable. Periodic checks remain active."));
  return async () => {
    clearTimeout(timer);
    await watcher.close();
  };
}
