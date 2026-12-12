import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "vitest";
import { setZerosDbPathForTesting } from "../../../db/database";
import { resetLocalSettingsLayersForTesting } from "../../local-layers";
import { resetSettingsStoreForTesting } from "../../store";

/** Point zeros.db at a new file and forget the settings import, so the next read imports TOML fixtures afresh. */
export function freshSettingsDb(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "zeros-settings-db-"));
  setZerosDbPathForTesting(path.join(dir, "zeros.db"));
  resetSettingsStoreForTesting();
  resetLocalSettingsLayersForTesting();
  return dir;
}

/**
 * Each test gets its own zeros.db. Settings TOML written before a test's first settings read is imported then, as
 * at a first launch; a test that edits a file after that reads the import's copy, so it writes through the ops.
 */
export function setupFreshSettingsDb(): void {
  let dir: string | null = null;
  beforeEach(() => {
    dir = freshSettingsDb();
  });
  afterEach(() => {
    setZerosDbPathForTesting(null);
    resetSettingsStoreForTesting();
    resetLocalSettingsLayersForTesting();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });
}
