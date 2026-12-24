import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { insideCheckout } from "../inside-checkout";

it.skipIf(process.platform === "win32")("counts what a name leads to, and holds from its source alone", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "zeros-inside-")));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, "checkout"), at = (name: string) => path.join(checkout, name);
  fs.mkdirSync(at("folder"), { recursive: true });
  fs.mkdirSync(path.join(root, "checkout-2"));
  for (const file of [at("file"), at("..name"), path.join(root, "outside"), path.join(root, "checkout-2", "file")]) fs.writeFileSync(file, "x");
  for (const [link, target] of [["out", root], ["in", at("folder")], ["nothing", path.join(root, "later")], ["self", at("self")]] as const) fs.symlinkSync(target, at(link));
  const expected = {
    [checkout]: true, file: true, [at("file")]: true, "..name": true, "folder/missing/deep": true, in: true, "in/missing": true,
    [root]: false, "../outside": false, [`${checkout}/folder/../../outside`]: false, [path.join(root, "checkout-2", "file")]: false,
    out: false, "out/outside": false, "out/missing": false, nothing: false, self: false, "file/below": false, "/": false,
  };
  // OpenCode's plugin carries the source, where nothing of this module is.
  const carried = new Function(`return ${insideCheckout}`)() as typeof insideCheckout;
  for (const decide of [insideCheckout, carried])
    expect(Object.fromEntries(Object.keys(expected).map(name => [name, decide(fs, path, checkout, name)]))).toEqual(expected);
});
