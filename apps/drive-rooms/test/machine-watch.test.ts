import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

import { connect, entry, start, ticket, type Harness } from "./harness";
let watches = 0,
  limit = Infinity;
// Right before this folder is watched, a link to another one takes its place.
let swap: { folder: string; aside: string; outside: string; stays: boolean } | undefined;
const seen = new Set<string | null>();
vi.mock("node:fs", async (real) => {
  const fs = await real<typeof import("node:fs")>();
  return {
    ...fs,
    watch: (
      target: string,
      options: { persistent: boolean },
      listener: (event: string, name: string | null) => void,
    ) => {
      if (++watches > limit)
        throw Object.assign(Error("ENOSPC: System limit for number of file watchers reached"), { code: "ENOSPC" });
      if (!swap || fs.realpathSync(target) !== fs.realpathSync(swap.folder)) return fs.watch(target, options, listener);
      const { folder, aside, outside, stays } = swap;
      swap = undefined;
      fs.renameSync(folder, aside);
      fs.symlinkSync(outside, folder);
      const watcher = fs.watch(folder, options, (event, name) => {
        seen.add(name);
        listener(event, name);
      });
      if (!stays) {
        fs.unlinkSync(folder);
        fs.renameSync(aside, folder);
      }
      fs.writeFileSync(outside + "/note", "still someone else's");
      fs.writeFileSync(outside + "/secret", "private");
      return watcher;
    },
  };
});
const { DriveMachine } = await import("@zeros/drive-machine");
const reports: string[] = [];
let h: Harness;
const dir = mkdtempSync(join(tmpdir(), "mine-watch-"));
beforeAll(async () => {
  h = await start();
});
afterAll(async () => {
  await h?.close();
  rmSync(dir, { recursive: true, force: true });
});
it("goes on when the computer has no watcher left", async () => {
  const d = "watch",
    root = join(dir, "folder");
  for (let i = 0; i < 12; i++) {
    mkdirSync(join(root, "d" + i), { recursive: true });
    writeFileSync(join(root, "d" + i, "x"), "text " + i);
  }
  const m = new DriveMachine({
    directory: join(dir, "state"),
    origin: await h.url(),
    ticket: ticket(d),
    folders: [{ drive: d, root }],
    report: (_, e) => reports.push(e),
  });
  const c = await connect(h, d, "peer");
  c.send("save", { entries: [entry("remote", "hello")] });
  await c.next("answers");
  watches = 0;
  limit = 5;
  try {
    await m.start();
    await expect.poll(async () => (await h.inspect(d).stats()).counter).toBe(13);
    expect(existsSync(join(root, "remote"))).toBe(true);
    expect(reports).toEqual(["watch"]);
    writeFileSync(join(root, "d11", "later"), "later");
    await expect.poll(() => m.list(d).length, { timeout: 35000, interval: 250 }).toBe(14);
    expect(reports).toEqual(["watch"]);
  } finally {
    limit = Infinity;
    await m.stop();
    c.close();
  }
}, 50000);

it.each([
  ["notes", "stays"],
  ["notes", "goes again"],
  ["", "stays"],
  ["", "goes again"],
])(
  "neither reads nor writes behind a link that takes the place of folder '%s' and %s",
  async (name, then) => {
    const d = "link-" + name + then.length,
      base = join(dir, d),
      root = join(base, "folder"),
      folder = join(root, name),
      notes = join(root, "notes"),
      aside = join(base, "aside"),
      outside = join(base, "outside"),
      stays = then === "stays";
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "note"), "someone else's");
    const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
    const c = await connect(h, d, "peer");
    const save = async (path: string, text: string, base?: string) => {
      c.send("save", { entries: [entry(path, text, base)] });
      return (await c.next("answers")).answers[0].newest;
    };
    const first = await save("notes/note", "first");
    const m = new DriveMachine({
      directory: join(base, "state"),
      origin: await h.url(),
      ticket: ticket(d),
      folders: [{ drive: d, root }],
    });
    try {
      await m.start();
      await expect.poll(() => read(join(notes, "note"))).toBe("first");
      seen.clear();
      swap = { folder, aside, outside, stays };
      const scan = m.scan();
      if (stays && !name) await expect(scan).rejects.toThrow();
      else if (process.platform === "linux") await scan;
      // A Mac can't hold the folder open: this one scan may end at the link.
      else await scan.catch(() => {});
      // Nor does its watcher report every file outside.
      if (process.platform === "linux")
        await expect.poll(() => [...seen]).toEqual(expect.arrayContaining(["note", "secret"]));
      await save("notes/note", "second", first.id);
      await save("notes/fresh", "third");
      // Longer than a missing file needs to count as deleted.
      await delay(6500);
      expect(m.pending).toBe(0);
      expect((await h.inspect(d).stats()).counter).toBe(3);
      expect(readdirSync(outside).sort()).toEqual(["note", "secret"]);
      expect(read(join(outside, "note"))).toBe("still someone else's");
      expect(m.refused(d).filter(({ path }) => path.endsWith("secret"))).toEqual([]);
      if (stays) {
        expect(read(join(aside, name ? "note" : "notes/note"))).toBe("first");
        unlinkSync(folder);
        renameSync(aside, folder);
        await m.scan();
      }
      await expect.poll(() => read(join(notes, "note"))).toBe("second");
      await expect.poll(() => read(join(notes, "fresh"))).toBe("third");
      expect(readdirSync(notes).sort()).toEqual(["fresh", "note"]);
    } finally {
      swap = undefined;
      await m.stop();
      c.close();
    }
  },
  20000,
);
