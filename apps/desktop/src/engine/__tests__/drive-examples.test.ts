import { setDrivePlatform } from "./drive-platform";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
import { driveExamples } from "@zeros/protocol/drive/examples";
import { setZerosDbPathForTesting } from "../db/database";
import { projectForRoot, upsertRepoByRoot } from "../db/projects";
import { openDriveStore } from "../drive/store";

driveExamples(it, async () => {
  const root = mkdtempSync(join(tmpdir(), "zeros-drive-"));
  const path = join(root, "zeros.db");
  const repoRoot = join(root, "p");
  setDrivePlatform("darwin");
  vi.stubEnv("ZEROS_DATA_DIR", root);
  setZerosDbPathForTesting(path);
  let now = Date.UTC(2026, 0, 1);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  upsertRepoByRoot({ repoRoot, originUrl: null });
  let store = openDriveStore()!;
  const drive = await store.project(projectForRoot(repoRoot)!.canonicalId);
  return {
    save: (name, data, base, writer, id, mode) => store.save(drive, name, data, base, writer, id, undefined, mode),
    add: (...args) => store.add(drive, ...args),
    delete: (...args) => store.delete(drive, ...args),
    restore: (...args) => store.restore(drive, ...args),
    read: (id) => store.read(id),
    list: (bin) => store.list(drive, bin),
    history: (file) => store.history(file),
    pin: (place, id) => store.recordCopy(place, id, now),
    advance(ms) {
      now += ms;
    },
    cleanup: () => store.cleanup(),
    restart() {
      setZerosDbPathForTesting(null);
      setZerosDbPathForTesting(path);
      store = openDriveStore()!;
    },
    close() {
      setZerosDbPathForTesting(null);
      clock.mockRestore();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    },
  };
});
