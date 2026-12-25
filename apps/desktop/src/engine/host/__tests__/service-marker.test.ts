import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { SERVICE_EXIT } from "../service-exit";
import { madeProfileRoot } from "./profile-fixtures";
import { clearServiceMarker, readServiceMarker, SERVICE_MARKER_FILE, serviceStopReason, writeServiceMarker } from "../service-marker";

const profileId = "2b7e1f0c-6a4d-4c51-9a0e-3f8d2b6c1e7a";

function root() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sm-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return madeProfileRoot(join(dir, "host"));
}

it("keeps a permanent stop for its own profile only, and ignores anything else", () => {
  const dir = root();
  expect(readServiceMarker(dir, profileId)).toBeNull();
  writeServiceMarker(dir, profileId, SERVICE_EXIT.unlockUnavailable, new Date(0));
  expect(readServiceMarker(dir, profileId)).toEqual({ version: 1, profileId, code: 7, at: "1970-01-01T00:00:00.000Z" });
  expect(readServiceMarker(dir, "6f1d0b2a-3c4e-4f5a-8b9c-0d1e2f3a4b5c")).toBeNull();
  expect(() => writeServiceMarker(dir, profileId, SERVICE_EXIT.retryLater)).toThrow();
  writeFileSync(join(dir, SERVICE_MARKER_FILE), JSON.stringify({ version: 1, profileId, code: 75, at: new Date().toISOString() }), { mode: 0o600 });
  expect(readServiceMarker(dir, profileId)).toBeNull();
  writeFileSync(join(dir, SERVICE_MARKER_FILE), "{", { mode: 0o600 });
  expect(readServiceMarker(dir, profileId)).toBeNull();
  expect(clearServiceMarker(dir)).toBe(true);
  expect(clearServiceMarker(dir)).toBe(false);
});

it.skipIf(process.platform === "win32")("ignores a marker other users could have written", () => {
  const dir = root();
  writeServiceMarker(dir, profileId, SERVICE_EXIT.ended);
  chmodSync(join(dir, SERVICE_MARKER_FILE), 0o644);
  expect(readServiceMarker(dir, profileId)).toBeNull();
});

it("names a clearing command for every permanent code", () => {
  for (const code of [2, 4, 5, 6, 7, 8]) {
    const reason = serviceStopReason(code, "/srv/host");
    expect(reason.meaning).not.toMatch(/exit code/);
    expect(reason.clear).toMatch(/zeros host service (start|enable) --profile \/srv\/host/);
  }
  expect(serviceStopReason(SERVICE_EXIT.unlockUnavailable, "/srv/it's").clear)
    .toBe(process.platform === "win32"
      ? "zeros host unlock-key store --profile '/srv/it''s', then zeros host service start --profile '/srv/it''s'"
      : "zeros host unlock-key store --profile '/srv/it'\\''s', then zeros host service start --profile '/srv/it'\\''s'");
});
