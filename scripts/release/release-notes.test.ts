import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fitReleaseNotes, RELEASE_NOTES_LIMIT } from "./release-notes";

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const change = (n: number) => `* fix(cloud): keep a workspace's history readable after its machine stops — change ${n} in https://github.com/Withso/zeros/pull/${n}`;
const notes = (changes: number) => [
  "## Install", "", "1. Download the dmg below.", "", "## What's Changed", "### 📦 Other changes",
  ...Array.from({ length: changes }, (_, index) => change(index + 1)),
  "", "**Full Changelog**: https://github.com/Withso/zeros/compare/v0.1.31...v0.1.32", "", "---",
  "📝 Curated highlights & media: https://zeros.build/changelog",
].join("\n");

describe("release notes sized for a GitHub release", () => {
  it("leaves notes that fit unchanged", () => {
    const body = notes(40);
    expect(fitReleaseNotes(body)).toBe(body);
  });
  it("keeps a long release under the limit with its install steps, changelog link and footer", () => {
    // 0.1.32 carried 1,182 changes: 178 KB of generated notes.
    const body = notes(1_400), fitted = fitReleaseNotes(body);
    expect(bytes(body)).toBeGreaterThan(131_072);
    expect(bytes(fitted)).toBeLessThanOrEqual(RELEASE_NOTES_LIMIT);
    expect(fitted.startsWith("## Install")).toBe(true);
    expect(fitted).toContain(change(1));
    expect(fitted).not.toContain(change(1_400));
    expect(fitted.endsWith("**Full Changelog**: https://github.com/Withso/zeros/compare/v0.1.31...v0.1.32\n\n---\n📝 Curated highlights & media: https://zeros.build/changelog")).toBe(true);
    const kept = fitted.split("\n").filter(line => line.startsWith("* fix(cloud)")).length;
    expect(fitted).toContain(`* …and ${1_400 - kept} more changes, listed in the full changelog below.`);
    // Whole lines only: every kept change is intact.
    expect(fitted).toContain(change(kept));
  });
  it("counts bytes, so multi-byte text cannot pass the limit", () => {
    const fitted = fitReleaseNotes(notes(300), 4_000);
    expect(bytes(fitted)).toBeLessThanOrEqual(4_000);
    expect(fitted).toContain("more changes, listed in the full changelog below.");
  });
  it("still fits notes that carry no changelog link", () => {
    const fitted = fitReleaseNotes(Array.from({ length: 200 }, (_, index) => change(index + 1)).join("\n"), 2_000);
    expect(bytes(fitted)).toBeLessThanOrEqual(2_000);
    expect(fitted.endsWith("more changes.")).toBe(true);
  });
});

describe("release.yml hands the notes over as a fitted file", () => {
  const text = readFileSync(".github/workflows/release.yml", "utf8");
  it("never passes the release body as an argument", () => {
    expect(text).not.toContain('--notes "$BODY"');
    expect(text).toContain("scripts/release/release-notes-cli.ts");
    expect(text.indexOf('release-notes-cli.ts "$NOTES_FILE"')).toBeGreaterThan(-1);
    expect(text.indexOf('release-notes-cli.ts "$NOTES_FILE"')).toBeLessThan(text.indexOf('production-release-cli.ts --publish "$NOTES_FILE"'));
  });
});
