import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { allocateBrowserDownload, downloadFileName } from "../browser/files";
import { placeDownload, sweepDownloads } from "../browser/place-download";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zeros-downloads-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const bytes = (value: string) => Buffer.byteLength(value);

describe("the name of a download", () => {
  it("keeps an ordinary name and its ending as the page gave them", () => {
    for (const name of [
      "report.csv",
      "report.csv.app",
      "x.command",
      "archive.tar.gz",
      "Q3 report (final).pdf",
      "売上レポート.csv",
      "تقرير الربع.pdf",
      "दैनिक‍ रिपोर्ट.xlsx",
      "Übersicht.csv",
      "ﬁnal①.csv",
    ]) {
      expect(downloadFileName(name)).toBe(name);
    }
  });

  it("is never hidden, never a path and never blank", () => {
    expect(downloadFileName(".zshrc")).toBe("zshrc");
    expect(downloadFileName("..")).toBe("download");
    expect(downloadFileName("")).toBe("download");
    expect(downloadFileName("  .  ")).toBe("download");
    expect(downloadFileName("../../Library/LaunchAgents/x.plist")).toBe("x.plist");
    expect(downloadFileName("C:\\temp\\x.csv")).toBe("C__temp_x.csv");
    expect(downloadFileName("a\u0000b\nc.csv")).toBe("a_b_c.csv");
  });

  it("hides no ending behind a direction override, invisible characters or blanks", () => {
    expect(downloadFileName("report\u202Efdp.app")).toBe("reportfdp.app");
    expect(downloadFileName("re\u200Bport\u2066.csv")).toBe("report.csv");
    expect(downloadFileName(`report.pdf${" ".repeat(80)}.app`)).toBe("report.pdf .app");
    expect(downloadFileName(`report.pdf${"\u2800".repeat(80)}.app`)).toBe("report.pdf .app");
    expect(downloadFileName("report.csv. . ")).toBe("report.csv");
  });

  it("shortens a long name before its ending, within what a disk takes", () => {
    const long = downloadFileName(`${"a".repeat(300)}.csv`);
    expect(long).toMatch(/^a+\.csv$/);
    expect(bytes(long)).toBeLessThanOrEqual(240);
    const tar = downloadFileName(`${"b".repeat(300)}.tar.gz`);
    expect(tar).toMatch(/^b+\.tar\.gz$/);
    // Four bytes each: no letter is cut in half.
    const wide = downloadFileName(`${"📈".repeat(200)}.csv`);
    expect(wide).toMatch(/^(📈)+\.csv$/u);
    expect(bytes(wide)).toBeLessThanOrEqual(240);
  });

  it("gives the agent's private copy a name its disk takes", () => {
    const { name } = allocateBrowserDownload({
      root,
      browserSessionId: "browser_a",
      suggestedFilename: `${"売".repeat(200)}.csv`,
    });
    expect(name).toMatch(/\.csv$/);
    expect(bytes(name)).toBeLessThanOrEqual(255);
  });
});

describe("saving a finished download", () => {
  async function staged(content = "report"): Promise<string> {
    const source = join(root, `part-${Math.random()}`);
    await writeFile(source, content);
    return source;
  }

  it("moves the whole file to its name in one step", async () => {
    const folder = join(root, "exports");
    await mkdir(folder);
    const source = await staged();
    const placed = await placeDownload({ source, folder, name: "report.csv", journalRoot: root });
    expect(placed).toBe(join(folder, "report.csv"));
    expect(await readFile(placed, "utf8")).toBe("report");
    await expect(stat(source)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(folder)).toEqual(["report.csv"]);
  });

  it("numbers a second one and never overwrites", async () => {
    const folder = join(root, "exports");
    await mkdir(join(folder, "archive.tar.gz"), { recursive: true });
    await writeFile(join(folder, "report.csv"), "mine");
    const place = async (name: string) =>
      placeDownload({ source: await staged("theirs"), folder, name, journalRoot: root });
    expect(await place("report.csv")).toBe(join(folder, "report (2).csv"));
    expect(await place("report.csv")).toBe(join(folder, "report (3).csv"));
    expect(await place("archive.tar.gz")).toBe(join(folder, "archive (2).tar.gz"));
    expect(await readFile(join(folder, "report.csv"), "utf8")).toBe("mine");
  });

  it("keeps the agent's copy apart from the person's", async () => {
    const folder = join(root, "exports");
    await mkdir(folder);
    const source = await staged();
    const placed = await placeDownload({ source, folder, name: "report.csv", journalRoot: root, keepSource: true });
    await writeFile(placed, "edited by the person");
    expect(await readFile(source, "utf8")).toBe("report");
    expect(await readdir(folder)).toEqual(["report.csv"]);
  });

  it("makes no folder that is gone and leaves nothing behind", async () => {
    const source = await staged();
    await expect(
      placeDownload({ source, folder: join(root, "gone"), name: "report.csv", journalRoot: root }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(root, "gone"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails in a folder that can't be written to", async () => {
    const folder = join(root, "locked");
    await mkdir(folder);
    const refuse = async () => {
      throw Object.assign(new Error("not allowed"), { code: "EACCES" });
    };
    const source = await staged();
    await expect(
      placeDownload({ source, folder, name: "report.csv", journalRoot: root, files: { link: refuse } }),
    ).rejects.toMatchObject({ code: "EACCES" });
    await expect(
      placeDownload({ source, folder, name: "report.csv", journalRoot: root, keepSource: true, files: { copy: refuse } }),
    ).rejects.toMatchObject({ code: "EACCES" });
    expect(await readdir(folder)).toEqual([]);
    expect((await readdir(root)).filter((name) => name.startsWith("copy-"))).toEqual([]);
  });

  it("copies to another disk under a hidden name first, and marks that copy", async () => {
    const folder = join(root, "disk");
    await mkdir(folder);
    const marked: string[] = [];
    let duringCopy: string[] = [];
    const placed = await placeDownload({
      source: await staged(),
      folder,
      name: "report.csv",
      journalRoot: root,
      mark: async (file) => {
        marked.push(file);
        duringCopy = await readdir(folder);
      },
      files: { link: otherDisk() },
    });
    expect(await readFile(placed, "utf8")).toBe("report");
    expect(duringCopy).toEqual([expect.stringMatching(/^\.zeros-[0-9a-f-]+\.download$/)]);
    expect(marked).toEqual([join(folder, duringCopy[0]!)]);
    expect(await readdir(folder)).toEqual(["report.csv"]);
  });

  it("saves on a disk without hard links, still without overwriting", async () => {
    const folder = join(root, "stick");
    await mkdir(folder);
    await writeFile(join(folder, "report.csv"), "mine");
    const refuse = vi.fn(async () => {
      throw Object.assign(new Error("not supported"), { code: "ENOTSUP" });
    });
    const placed = await placeDownload({
      source: await staged("theirs"), folder, name: "report.csv", journalRoot: root, files: { link: refuse },
    });
    expect(placed).toBe(join(folder, "report (2).csv"));
    expect(await readFile(placed, "utf8")).toBe("theirs");
    expect(await readFile(join(folder, "report.csv"), "utf8")).toBe("mine");
    expect((await readdir(folder)).sort()).toEqual(["report (2).csv", "report.csv"]);
  });

  it("leaves nothing when the disk fills up during the copy", async () => {
    const folder = join(root, "full");
    await mkdir(folder);
    const full = async (_from: string, to: string) => {
      await writeFile(to, "rep");
      throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    };
    await expect(
      placeDownload({
        source: await staged(), folder, name: "report.csv", journalRoot: root, files: { link: otherDisk(), copy: full },
      }),
    ).rejects.toMatchObject({ code: "ENOSPC" });
    expect(await readdir(folder)).toEqual([]);
  });

  it("ends a copy that is under way, and leaves nothing", async () => {
    const folder = join(root, "slow");
    await mkdir(folder);
    const source = join(root, "large");
    await writeFile(source, Buffer.alloc(64 * 1024 * 1024));
    const stop = new AbortController();
    const placed = placeDownload({
      source, folder, name: "large.bin", journalRoot: root, signal: stop.signal, files: { link: otherDisk() },
    });
    await vi.waitFor(async () => expect(await readdir(folder)).toHaveLength(1), { interval: 1 });
    stop.abort();
    await expect(placed).rejects.toThrow();
    expect(await readdir(folder)).toEqual([]);
    expect((await readdir(root)).filter((name) => name.startsWith("copy-"))).toEqual([]);
  });

  it("removes at the next start what a crash left, in the folder too", async () => {
    const saving = join(root, "saving");
    const old = join(saving, "old-run");
    const now = join(saving, "this-run");
    const folder = join(root, "exports");
    await mkdir(old, { recursive: true });
    await mkdir(now);
    await mkdir(folder);
    await writeFile(join(old, "part"), "half");
    await writeFile(join(now, "part"), "loading");
    await writeFile(join(folder, "report.csv"), "whole");
    await writeFile(join(folder, "mine.download"), "mine");
    // A copy that crashed after its note was written.
    const crashed = placeDownload({
      source: join(old, "part"), folder, name: "report.csv", journalRoot: old,
      files: { link: otherDisk(), copy: async (_from, to) => { await writeFile(to, "ha"); return new Promise(() => undefined); } },
    });
    void crashed;
    await vi.waitFor(async () => expect((await readdir(folder)).length).toBe(3));
    // A note that names a file of the person's is not believed.
    await writeFile(join(old, "copy-forged.json"), JSON.stringify([join(folder, "mine.download")]));
    await sweepDownloads(saving, "this-run");
    expect((await readdir(folder)).sort()).toEqual(["mine.download", "report.csv"]);
    expect(await readdir(saving)).toEqual(["this-run"]);
    expect(await readFile(join(now, "part"), "utf8")).toBe("loading");
  });
});

/** The first link is across disks; links inside the folder work. */
function otherDisk() {
  let calls = 0;
  return async (from: string, to: string) => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error("other disk"), { code: "EXDEV" });
    const { link } = await import("node:fs/promises");
    await link(from, to);
  };
}
