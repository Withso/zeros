import { setDrivePlatform } from "./drive-platform";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { driveFolders } from "../drive/folders";
import { openDriveStore } from "../drive/store";
import { upsertRepoByRoot } from "../db/projects";
import { setStateRootForTesting } from "../git/state";
let root = "";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setStateRootForTesting(null);
  if (root) rmSync(root, { recursive: true, force: true });
});
const walk = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        return n.startsWith(".zeros") ? [] : statSync(p).isDirectory() ? walk(p) : [p];
      })
    : [];
const look = (dir: string) =>
  Object.fromEntries(
    walk(dir)
      .map((p) => [relative(dir, p), readFileSync(p, "utf8")] as const)
      .sort(),
  );
it.each([1, 2, 3, 4])(
  "keeps every observed edit across mixed changes in three places, seed %s",
  async (seed) => {
    let s = seed * 7919;
    const rnd = (n: number) => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return (s >> 8) % n;
    };
    root = mkdtempSync(join(tmpdir(), "drive-read-"));
    setStateRootForTesting(join(root, "data"));
    mkdirSync(join(root, "data/.appdata"), { recursive: true });
    setDrivePlatform("darwin");
    const repos = ["one", "two"].map((n) => join(root, n));
    for (const repoRoot of repos) {
      mkdirSync(repoRoot);
      upsertRepoByRoot({ repoRoot, originUrl: "https://github.com/org/one" });
    }
    const real = Date.now.bind(Date);
    let skip = 10000;
    vi.spyOn(Date, "now").mockImplementation(() => real() + skip);
    const sync = driveFolders()!;
    const places = [...repos.map((r) => join(r, ".context/drive")), join(root, "data/drive/one")];
    const run = async (i: number, end = false) => {
      if (i < 2) await sync.open(null, repos[i], end ? { end: true } : {});
      else await sync.poll();
    };
    for (const i of [0, 1, 2]) await run(i);
    const written = new Map<string, string>();
    let n = 0;
    for (let step = 0; step < 45; step++) {
      const touched: number[] = [];
      for (let k = 0; k <= rnd(3); k++) {
        const i = rnd(3),
          dir = places[i],
          files = walk(dir),
          op = rnd(10);
        if (op < 5 || files.length < 3) {
          const f = join(dir, ["a.md", "b.md", "sub/c.md", "d.md", "sub/e.md"][rnd(5)]);
          let old = "top\n\nmiddle\n\nend\n";
          try {
            old = readFileSync(f, "utf8");
          } catch {
            // The first line of a new file.
          }
          const lines = old.split("\n");
          lines.splice(rnd(lines.length + 1), rnd(4) === 0 ? 1 : 0, "line " + ++n);
          mkdirSync(dirname(f), { recursive: true });
          writeFileSync(f, lines.join("\n"));
        } else if (op < 7) rmSync(files[rnd(files.length)]);
        else if (op < 8) {
          const f = files[rnd(files.length)];
          renameSync(f, join(dir, "moved" + ++n + ".md"));
        } else {
          const f = files[rnd(files.length)];
          writeFileSync(f, "whole " + ++n + "\n");
        }
        touched.push(i);
      }
      // What stands in a place right before that place is looked at has to survive.
      for (const i of [...new Set(touched)].sort(() => rnd(3) - 1)) {
        for (const [p, t] of Object.entries(look(places[i]))) written.set(t, `step ${step} place ${i} ${p}`);
        await run(i, rnd(2) === 0);
        skip += 6000;
      }
    }
    for (let r = 0; r < 4; r++)
      for (const i of [0, 1, 2]) {
        await run(i);
        skip += 6000;
      }
    const [a, b, f] = places.map(look);
    expect(b).toEqual(a);
    expect(f).toEqual(a);
    const store = openDriveStore()!,
      drive = readFileSync(join(places[2], ".zeros-drive"), "utf8");
    const all = [...store.list(drive), ...store.list(drive, true)];
    for (const row of all) for (const v of store.history(row.file_id)) written.delete(String(await store.read(v.id)));
    expect([...written.values()]).toEqual([]);
    const live = store.list(drive);
    expect(live).toHaveLength(Object.keys(a).length);
  },
  60000,
);
