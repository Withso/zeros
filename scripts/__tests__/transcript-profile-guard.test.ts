import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertNoLinkedProfileEntries } from "../transcript-profile-guard.mjs";

const roots: string[] = [];

function scratch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-profile-guard-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("isolated transcript profile guard", () => {
  it("accepts independent regular profile files", () => {
    const root = scratch();
    fs.mkdirSync(path.join(root, "electron"));
    fs.writeFileSync(path.join(root, "electron", "Local State"), "synthetic");
    expect(assertNoLinkedProfileEntries(root)).toEqual({ directories: 1, files: 1 });
  });

  it("rejects symbolic links before profile data is read", () => {
    const root = scratch();
    const outside = path.join(scratch(), "profile-data");
    fs.writeFileSync(outside, "synthetic");
    fs.symlinkSync(outside, path.join(root, "profile-link"));
    expect(() => assertNoLinkedProfileEntries(root)).toThrow(/symbolic links/);
  });

  it("rejects hard-linked profile files", () => {
    const root = scratch();
    const source = path.join(root, "Local State");
    fs.writeFileSync(source, "synthetic");
    fs.linkSync(source, path.join(root, "Local State copy"));
    expect(() => assertNoLinkedProfileEntries(root)).toThrow(/hard-linked files/);
  });
});
