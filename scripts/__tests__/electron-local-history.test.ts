import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createHistoryProfile } from "../electron-local-history.mjs";

it.skipIf(process.platform === "win32")("cleans a read-only runtime without following a link outside the test profile", () => {
  const profile = createHistoryProfile();
  const other = createHistoryProfile();
  try {
    const runtime = join(profile.home, "runtime");
    mkdirSync(runtime);
    writeFileSync(join(runtime, "fixture"), "contents");
    symlinkSync(other.home, join(runtime, "elsewhere"));
    chmodSync(runtime, 0o555);
    chmodSync(other.home, 0o555);
    profile.dispose();
    expect(existsSync(profile.home)).toBe(false);
    expect(statSync(other.home).mode & 0o777).toBe(0o555);
  } finally {
    profile.dispose();
    chmodSync(other.home, 0o700);
    other.dispose();
  }
});
