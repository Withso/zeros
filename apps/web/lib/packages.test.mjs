import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { packageLocation } from "./packages.ts";
import { PACKAGES } from "../../../scripts/internal-release/place.mjs";

describe("packageLocation", () => {
  it("answers the address that Production's programs have built in", () => {
    for (const name of ["zeros-linux-x64", "zeros-win32-x64-2801", "a".repeat(64)]) {
      const url = new URL(name, PACKAGES.production);
      assert.equal(url.origin, "https://zeros.build");
      assert.equal(packageLocation(url.pathname), `https://github.com/Withso/zeros/releases/download/zeros/${name}`);
    }
  });
  it("leads nowhere else", () => {
    for (const path of ["/packages", "/packages/", "/packages/a/b", "/packages/..", "/packages/%2e%2e", "/packages/zeros-linux-x64/", "/packages/A", `/packages/${"a".repeat(81)}`, "/x/packages/a", "//packages/a"])
      assert.equal(packageLocation(path), null, path);
  });
});
