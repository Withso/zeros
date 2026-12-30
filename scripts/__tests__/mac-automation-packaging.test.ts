import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const builder = readFileSync("electron-builder.yml", "utf8");

/** Removes comments until none are left, so one can't hide inside another. */
function withoutComments(xml: string): string {
  let previous: string;
  do {
    previous = xml;
    xml = xml.replace(/<!--[\s\S]*?-->/g, "");
  } while (xml !== previous);
  return xml;
}

describe("macOS automation packaging", () => {
  it("lets signed app and helper processes request Apple Events consent", () => {
    const entitlementPaths = [
      ...builder.matchAll(/^  entitlements(?:Inherit)?:\s*(.+)$/gm),
    ].map((match) => match[1].trim().replace(/^["']|["']$/g, ""));
    expect(entitlementPaths).toHaveLength(2);
    for (const file of entitlementPaths) {
      const plist = withoutComments(readFileSync(file, "utf8"));
      expect(plist, file).toMatch(
        /<key>com\.apple\.security\.automation\.apple-events<\/key>\s*<true\s*\/>/,
      );
    }
  });

  it("includes a user-facing reason in the packaged app's Info.plist", () => {
    expect(builder).toMatch(/^    NSAppleEventsUsageDescription:\s*\S.*$/m);
  });

  // The app takes a newer version in its Info.plist for an update another person on this Mac installed, and offers
  // Restart. A shortened one there ("0.1.33" for "0.1.33-alpha.2631") always reads as newer: Restart would never end.
  it("writes the full version into the packaged app's Info.plist", () => {
    expect(builder).not.toMatch(/^\s*["']?(?:bundleShortVersion|CFBundleShortVersionString)\b/m);
  });

  it("lets the hardened app use the camera and microphone a page was allowed", () => {
    const entitlementPaths = [
      ...builder.matchAll(/^ {2}entitlements(?:Inherit)?:\s*(.+)$/gm),
    ].map((match) => match[1].trim().replace(/^["']|["']$/g, ""));
    expect(entitlementPaths).toHaveLength(2);
    for (const file of entitlementPaths) {
      const plist = withoutComments(readFileSync(file, "utf8"));
      for (const key of ["device.camera", "device.audio-input"]) {
        expect(plist, `${file} ${key}`).toMatch(
          new RegExp(`<key>com\\.apple\\.security\\.${key.replace(".", "\\.")}</key>\\s*<true\\s*/>`),
        );
      }
    }
    expect(builder).toMatch(/^ {4}NSCameraUsageDescription:\s*\S.*Browser.*$/m);
    expect(builder).toMatch(/^ {4}NSMicrophoneUsageDescription:\s*\S.*Browser.*$/m);
  });

  it("says what it saves to the Downloads folder", () => {
    expect(builder).toMatch(
      /^    NSDownloadsFolderUsageDescription: Zeros saves your downloads, .*Downloads folder\.$/m,
    );
  });

  it("passes the packaging path check before beforePack stages binaries/", () => {
    // CI runs check:packaging-paths on a fresh checkout, where the gitignored
    // binaries/ directory has not been staged yet.
    const root = resolve(".");
    const checkout = mkdtempSync(join(tmpdir(), "zeros-unstaged-checkout-"));
    try {
      for (const entry of readdirSync(root)) {
        if (entry !== "binaries")
          symlinkSync(join(root, entry), join(checkout, entry));
      }
      const result = spawnSync(
        process.execPath,
        ["scripts/check-packaging-paths.mjs"],
        { cwd: checkout, encoding: "utf8" },
      );
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
    } finally {
      // Unlink each symlink rather than removing recursively, so cleanup can
      // never follow a link into the real checkout.
      for (const entry of readdirSync(checkout))
        unlinkSync(join(checkout, entry));
      rmdirSync(checkout);
    }
  });

  it.each([
    ["missing launcher mapping", builder.replace(/  - from: apps\/desktop\/resources\/bin\n    to: bin\n/, ""), "Local CLI resource must map"],
    ["wrong launcher destination", builder.replace("    to: bin\n", "    to: wrong-bin\n"), "Local CLI resource must map"],
    ["hidden plugin omitted", builder.replace(/(from: apps\/desktop\/resources\/zeros-local-cli-skill[\s\S]*?)      - "\.claude-plugin\/\*\*\/\*"/, "$1"), "Local CLI skill filter must include"],
  ])("rejects a Local CLI package with %s", (_label, config, diagnostic) => {
    const root = resolve(".");
    const checkout = mkdtempSync(join(tmpdir(), "zeros-cli-package-"));
    try {
      for (const entry of readdirSync(root)) {
        if (entry !== "binaries" && entry !== "electron-builder.yml")
          symlinkSync(join(root, entry), join(checkout, entry));
      }
      writeFileSync(join(checkout, "electron-builder.yml"), config);
      const result = spawnSync(process.execPath, ["scripts/check-packaging-paths.mjs"], { cwd: checkout, encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(diagnostic);
    } finally {
      for (const entry of readdirSync(checkout)) unlinkSync(join(checkout, entry));
      rmdirSync(checkout);
    }
  });
});
