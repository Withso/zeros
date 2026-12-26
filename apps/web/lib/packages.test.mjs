import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { INSTALLERS, packageLocation } from "./packages.ts";
import { installers } from "../../../scripts/packages/installers.mjs";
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

describe("the install lines", () => {
  it("are Alpha's with Production's words, address and key, and go out with the website", async () => {
    const read = name => readFile(new URL(`../${name}`, import.meta.url), "utf8"), assembled = await read("scripts/assemble-marketing.mjs");
    for (const [name, text] of installers()) {
      assert.equal(await read(`public/${name}`), text, "Run node scripts/packages/installers.mjs");
      assert.ok(INSTALLERS.has(`/${name}`) && assembled.includes(`"${name}",`), name);
      assert.ok(text.includes(new URL("packages", "https://zeros.build/").href) && !/alpha|raw\.githubusercontent/i.test(text), name);
    }
  });
});
