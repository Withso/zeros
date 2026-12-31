import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { markFromInternet } from "../browser/internet-mark";
import { placeDownload } from "../browser/place-download";

const AT = 0x68000000 * 1_000;

/** Stands in for `xattr` on one file. */
function xattr(mark: string | null, takes = true) {
  let current = mark;
  return vi.fn(async (args: string[]) => {
    if (args[0] === "-w") {
      if (!takes) throw new Error("Operation not supported");
      current = args[2]!;
      return "";
    }
    if (current === null) throw new Error("No such xattr");
    return `${current}\n`;
  });
}

describe("the mark for files from the internet", () => {
  it("goes on a file without one", async () => {
    const run = xattr(null);
    expect(await markFromInternet("/x/a.dmg", { platform: "darwin", run, now: () => AT })).toBe(true);
    expect(run).toHaveBeenCalledWith(["-w", "com.apple.quarantine", "0081;68000000;Zeros;", "/x/a.dmg"]);
  });

  it("stays as it is on a file that has one", async () => {
    const run = xattr("0083;67000000;Zeros;1234");
    expect(await markFromInternet("/x/a.dmg", { platform: "darwin", run })).toBe(true);
    expect(run.mock.calls.map(([args]) => args[0])).toEqual(["-p"]);
  });

  it("is no reason to fail on a disk that doesn't take it, and is only for a Mac", async () => {
    expect(await markFromInternet("/x/a.dmg", { platform: "darwin", run: xattr(null, false) })).toBe(false);
    const run = xattr(null);
    expect(await markFromInternet("/x/a.dmg", { platform: "linux", run })).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});

describe.runIf(process.platform === "darwin")("on a Mac", () => {
  it("is on the person's file, and on a copy the agent's file stays beside", async () => {
    const root = await mkdtemp(join(tmpdir(), "zeros-mark-"));
    try {
      const folder = join(root, "exports");
      await mkdir(folder);
      const markOf = (file: string) => execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", file], { encoding: "utf8" });
      for (const keepSource of [false, true]) {
        const source = join(root, `part-${keepSource}`);
        await writeFile(source, "#!/bin/sh\n");
        expect(await markFromInternet(source)).toBe(true);
        const saved = await placeDownload({
          source, folder, name: "setup.command", journalRoot: root, keepSource, mark: markFromInternet,
        });
        expect(markOf(saved)).toMatch(/^0081;[0-9a-f]+;Zeros;/);
        expect(await readFile(saved, "utf8")).toBe("#!/bin/sh\n");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
