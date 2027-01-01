import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cpSync,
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
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { connect, entry, start, ticket, type Harness } from "./harness";

// Every folder the program has set a watch on, in order. A test can replace the home folder right after one is set.
const watched: string[] = [];
let afterWatch: ((folder: string) => void) | undefined;
vi.mock("node:fs", async (real) => {
  const fs = await real<typeof import("node:fs")>();
  return {
    ...fs,
    watch: (...args: Parameters<typeof fs.watch>) => {
      const folder = fs.realpathSync(String(args[0]));
      const watcher = fs.watch(...args);
      watched.push(folder);
      afterWatch?.(folder);
      return watcher;
    },
  };
});
const { DriveMachine } = await import("@zeros/drive-machine");

let h: Harness;
const dir = mkdtempSync(join(tmpdir(), "machine-swap-"));
const ends: (() => unknown)[] = [];
beforeAll(async () => {
  h = await start();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(async () => {
  afterWatch = undefined;
  for (const end of ends.splice(0).reverse()) await end();
  vi.useRealTimers();
});
afterAll(async () => {
  await h?.close();
  rmSync(dir, { recursive: true, force: true });
});
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);
const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const look = (times = 1) => {
  for (; times > 0; times--) vi.advanceTimersByTime(3000);
};
let count = 0;

/** A cloud machine with its Drive and journal in the home folder, and a second one that shows what reaches everybody. */
async function machines(files: Record<string, string> = {}, keepOffline = false) {
  const d = "swap-" + ++count,
    home = join(dir, d, "home"),
    root = join(home, "drive"),
    other = join(dir, d, "other");
  const c = await connect(h, d, "peer");
  ends.push(() => c.close());
  const save = async (path: string, text: string, base?: string) => {
    c.send("save", { entries: [entry(path, text, base)] });
    return (await c.next("answers")).answers[0].newest;
  };
  const newest: Record<string, Awaited<ReturnType<typeof save>>> = {};
  for (const [path, text] of Object.entries(files)) newest[path] = await save(path, text);
  const open = async (id: string, folder: string, state: string) => {
    const m = new DriveMachine({
      directory: state,
      origin: await h.url(),
      ticket: ticket(d, id),
      folders: [{ drive: d, root: folder }],
      keepOffline,
    });
    ends.push(() => m.stop());
    return m;
  };
  const a = await open("a", root, join(home, "state")),
    b = await open("b", other, join(dir, d, "state"));
  const begin = async () => {
    await Promise.all([a.start(), b.start()]);
    for (const [path, text] of Object.entries(files))
      await expect.poll(() => [read(join(root, path)), read(join(other, path))]).toEqual([text, text]);
    await delay(150);
  };
  /** As the provider does it: no event tells of it, and the new folder may lack what was written into the first one. */
  const swap = (change?: () => void) => {
    const aside = home + "-" + ++count;
    renameSync(home, aside);
    cpSync(aside, home, { recursive: true });
    change?.();
  };
  const counter = async () => (await h.inspect(d).stats()).counter;
  const remove = async (file: { file_id: string; id: string }) => {
    c.send("save", {
      entries: [{ operation: "delete", fileId: file.file_id, base: file.id, saveId: crypto.randomUUID() }],
    });
    return (await c.next("answers")).answers[0];
  };
  return { d, a, b, home, root, other, save, remove, newest, begin, swap, counter };
}

// Longer than a missing file needs to count as deleted.
const settled = () => delay(6500);

describe.runIf(process.platform === "linux")("a home folder that is replaced under the program", () => {
  it("hears within seconds what is written after it, in the top folder and below it", async () => {
    vi.useRealTimers();
    const m = await machines({ note: "first", "sub/below": "first" });
    await m.begin();
    m.swap();
    await delay(3500);
    write(join(m.root, "new"), "top");
    write(join(m.root, "note"), "edited");
    write(join(m.root, "sub/new"), "below");
    write(join(m.root, "sub/below"), "edited");
    for (const [path, text] of Object.entries({
      new: "top",
      note: "edited",
      "sub/new": "below",
      "sub/below": "edited",
    }))
      await expect.poll(() => read(join(m.other, path)), { timeout: 4000 }).toBe(text);
    expect(await m.counter()).toBe(6);
  }, 15000);

  it("sends a change made between the replacement and the look", async () => {
    const m = await machines({ note: "first", "sub/below": "first" });
    await m.begin();
    m.swap();
    write(join(m.root, "note"), "edited");
    write(join(m.root, "sub/new"), "below");
    await delay(1500);
    expect(await m.counter()).toBe(2);
    look();
    await expect.poll(() => read(join(m.other, "note")), { timeout: 4000 }).toBe("edited");
    await expect.poll(() => read(join(m.other, "sub/new"))).toBe("below");
    expect(await m.counter()).toBe(4);
  });

  it.each(["", "sub"])("notices a replacement while the watch of folder '%s' is being set", async (name) => {
    const m = await machines({ note: "first", "sub/below": "first" });
    await m.begin();
    let swaps = 0;
    afterWatch = (folder) => {
      if (folder !== join(m.root, name) || swaps++) return;
      m.swap();
    };
    await m.a.scan();
    write(join(m.root, "new"), "top");
    write(join(m.root, "sub/new"), "below");
    await expect.poll(() => read(join(m.other, "new")), { timeout: 4000 }).toBe("top");
    await expect.poll(() => read(join(m.other, "sub/new"))).toBe("below");
    expect(swaps).toBe(2);
  });

  it("keeps the first files when the replacement comes during the very first scan", async () => {
    const m = await machines({ "memory.md": "ours", "sub/below": "first" });
    afterWatch = (folder) => {
      if (folder !== m.root) return;
      afterWatch = undefined;
      // The opening puts MEMORY.md down before it reads the rest.
      void expect
        .poll(() => read(join(m.root, "memory.md")), { interval: 1 })
        .toBe("ours")
        .then(() => m.swap(() => unlinkSync(join(m.root, "memory.md"))));
    };
    await m.begin();
    look();
    await settled();
    expect(read(join(m.root, "memory.md"))).toBe("ours");
    expect(read(join(m.other, "memory.md"))).toBe("ours");
    expect(await m.counter()).toBe(2);
  }, 15000);

  it("gives up after three scans while the folder keeps being replaced, and goes on at a later look", async () => {
    const m = await machines({ note: "first" });
    await m.begin();
    let swaps = 0;
    afterWatch = (folder) => {
      if (folder !== m.root) return;
      swaps++;
      m.swap();
    };
    await m.a.scan();
    expect(swaps).toBe(3);
    afterWatch = undefined;
    look();
    await delay(300);
    write(join(m.root, "new"), "top");
    await expect.poll(() => read(join(m.other, "new")), { timeout: 4000 }).toBe("top");
    expect(read(join(m.root, "note"))).toBe("first");
    expect(await m.counter()).toBe(2);
  });

  it("does nothing while the folder stays, or is away for a moment", async () => {
    const m = await machines({ note: "first", "sub/below": "first" });
    await m.begin();
    watched.length = 0;
    look(5);
    await delay(150);
    renameSync(m.home, m.home + "-away");
    look(3);
    await delay(150);
    expect(existsSync(m.home)).toBe(false);
    renameSync(m.home + "-away", m.home);
    look(2);
    await delay(150);
    expect(watched).toEqual([]);
    expect(await m.counter()).toBe(2);
    write(join(m.root, "sub/new"), "below");
    await expect.poll(() => read(join(m.other, "sub/new")), { timeout: 4000 }).toBe("below");
  });

  it("makes the folder again when the new home folder doesn't have it", async () => {
    const m = await machines({ note: "first", "sub/below": "first" });
    await m.begin();
    m.swap(() => rmSync(m.root, { recursive: true }));
    look(12);
    await expect.poll(() => read(join(m.root, "sub/below")), { timeout: 4000 }).toBe("first");
    await expect.poll(() => read(join(m.root, "note"))).toBe("first");
    write(join(m.root, "new"), "top");
    await expect.poll(() => read(join(m.other, "new")), { timeout: 4000 }).toBe("top");
    expect(await m.counter()).toBe(3);
  });
});

describe.runIf(process.platform === "linux")("what the new folder says about a file", () => {
  it("puts a missing file back, keeps an edit, and still deletes what somebody deletes later", async () => {
    const m = await machines({ note: "first", "sub/below": "first", edited: "first", later: "first" });
    await m.begin();
    // A file of the machine itself, which everybody already has.
    write(join(m.root, "own"), "mine");
    await expect.poll(() => read(join(m.other, "own")), { timeout: 4000 }).toBe("mine");
    await delay(150);
    m.swap(() => {
      unlinkSync(join(m.root, "note"));
      unlinkSync(join(m.root, "own"));
      rmSync(join(m.root, "sub"), { recursive: true });
      write(join(m.root, "edited"), "second");
    });
    look();
    for (const [path, text] of [
      ["note", "first"],
      ["own", "mine"],
      ["sub/below", "first"],
    ])
      await expect.poll(() => read(join(m.root, path)), { timeout: 4000 }).toBe(text);
    await expect.poll(() => read(join(m.other, "edited")), { timeout: 4000 }).toBe("second");
    unlinkSync(join(m.root, "later"));
    await expect.poll(() => read(join(m.other, "later")), { timeout: 9000 }).toBeUndefined();
    expect(readdirSync(m.other).sort()).toEqual([".zeros-drive", "edited", "note", "own", "sub"]);
    expect(await m.counter()).toBe(7);
  }, 20000);

  it("never counts a file as deleted between the replacement and the look", async () => {
    const m = await machines({ note: "first", "sub/below": "first" });
    await m.begin();
    // An editor is just saving it: the file is away, and the program waits before it believes that.
    unlinkSync(join(m.root, "note"));
    await delay(300);
    m.swap();
    await settled();
    await expect.poll(() => read(join(m.root, "note"))).toBe("first");
    expect(read(join(m.other, "note"))).toBe("first");
    expect(await m.counter()).toBe(2);
  }, 15000);

  it("never counts a file as deleted when the folder is replaced while it's offline", async () => {
    const m = await machines({ note: "first", "sub/below": "first" });
    await m.begin();
    m.a.suspend();
    await delay(150);
    m.swap(() => rmSync(join(m.root, "sub"), { recursive: true }));
    look(2);
    await m.a.renew(ticket(m.d, "a"));
    await expect.poll(() => read(join(m.root, "sub/below")), { timeout: 4000 }).toBe("first");
    write(join(m.root, "sub/new"), "below");
    await expect.poll(() => read(join(m.other, "sub/new")), { timeout: 4000 }).toBe("below");
    expect(await m.counter()).toBe(3);
  });

  it("puts a large file back that the machine works with", async () => {
    const m = await machines({ note: "first" });
    await m.begin();
    const large = "a".repeat(1_000_001);
    write(join(m.root, "large"), large);
    await expect.poll(() => m.b.has(m.d, "large"), { timeout: 8000 }).toBe(true);
    await expect.poll(() => m.a.pending).toBe(0);
    await delay(150);
    m.swap(() => unlinkSync(join(m.root, "large")));
    look();
    await expect.poll(() => read(join(m.root, "large"))?.length, { timeout: 4000 }).toBe(large.length);
    // Nobody asked for it on the other machine.
    expect(existsSync(join(m.other, "large"))).toBe(false);
    expect(await m.counter()).toBe(2);
  }, 20000);

  it("puts back a file it had not sent yet, and doesn't delete it after the receipt", async () => {
    const m = await machines({ note: "first" }, true);
    await m.begin();
    m.a.suspend();
    write(join(m.root, "fresh"), "not sent");
    write(join(m.root, "note"), "second");
    await expect.poll(() => m.a.pending).toBe(2);
    await delay(150);
    m.swap(() => {
      unlinkSync(join(m.root, "fresh"));
      write(join(m.root, "note"), "first");
    });
    look();
    await expect.poll(() => read(join(m.root, "fresh"))).toBe("not sent");
    await expect.poll(() => read(join(m.root, "note"))).toBe("second");
    expect(m.a.pending).toBe(2);
    expect(await m.counter()).toBe(1);
    await m.a.renew(ticket(m.d, "a"));
    await expect.poll(() => m.a.pending, { timeout: 4000 }).toBe(0);
    await settled();
    for (const folder of [m.root, m.other]) {
      expect(read(join(folder, "fresh"))).toBe("not sent");
      expect(read(join(folder, "note"))).toBe("second");
    }
    expect(m.a.pending).toBe(0);
    expect(await m.counter()).toBe(3);
  }, 20000);

  it("sends an edit it had not sent yet before another one made in the new folder", async () => {
    const m = await machines({ note: "first" });
    await m.begin();
    write(join(m.root, "note"), "second");
    await expect.poll(() => m.a.pending, { interval: 5 }).toBe(1);
    m.swap(() => write(join(m.root, "note"), "third"));
    look();
    await expect.poll(() => read(join(m.other, "note")), { timeout: 6000 }).toBe("third");
    expect(read(join(m.root, "note"))).toBe("third");
    // The second one is in the history.
    expect(await m.counter()).toBe(3);
  });

  it.each(["look", "another change"])(
    "takes an older version in it for no edit (%s first)",
    async (first) => {
      const m = await machines({ note: "first", gone: "first", own: "first" });
      await m.begin();
      const second = await m.save("note", "second", m.newest.note.id);
      await m.remove(m.newest.gone);
      write(join(m.root, "own"), "mine");
      await expect.poll(() => read(join(m.root, "note"))).toBe("second");
      await expect.poll(() => read(join(m.root, "gone"))).toBeUndefined();
      await expect.poll(() => read(join(m.other, "own")), { timeout: 4000 }).toBe("mine");
      await delay(150);
      m.swap(() => {
        for (const path of ["note", "gone", "own"]) write(join(m.root, path), "first");
      });
      let latest = "second";
      if (first === "another change") {
        latest = "third";
        await m.save("note", latest, second.id);
        await delay(1500);
      }
      look();
      await expect.poll(() => read(join(m.root, "note")), { timeout: 4000 }).toBe(latest);
      await expect.poll(() => read(join(m.root, "own"))).toBe("mine");
      await expect.poll(() => read(join(m.root, "gone"))).toBeUndefined();
      await delay(2500);
      expect(readdirSync(m.other).sort()).toEqual([".zeros-drive", "note", "own"]);
      expect(read(join(m.other, "note"))).toBe(latest);
      expect(read(join(m.other, "own"))).toBe("mine");
      expect(await m.counter()).toBe(latest === "third" ? 7 : 6);
    },
    20000,
  );

  it("remembers each earlier version once, also when a file goes back and forth", async () => {
    const { Journal } = await import("../../../packages/drive-machine/src/journal");
    const db = new Journal(join(dir, "versions"), "versions");
    try {
      const put = (id: string) => db.remember("a", "note", "note", id, "file", "hash-" + id, 1, Buffer.from(id));
      for (const id of ["1", "2", "1", "2", "3"]) put(id);
      db.forget("a", "note");
      expect(db.copy("a", "note")).toBeUndefined();
      expect(db.earlier("a", "note", "note", "hash-2")).toMatchObject({ id: "2" });
      expect(db.earlier("a", "note", "note", "an edit")).toMatchObject({ id: "1" });
      expect(db.earlier("b", "note", "note", "hash-2")).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("forgets the earlier versions an hour after the start", async () => {
    const { Journal } = await import("../../../packages/drive-machine/src/journal");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const db = new Journal(join(dir, "versions-hour"), "versions");
    try {
      const put = (id: string) => db.remember("a", "note", "note", id, "file", "hash-" + id, 1, Buffer.from(id));
      for (const id of ["1", "2"]) put(id);
      vi.advanceTimersByTime(3_599_000);
      expect(db.earlier("a", "note", "note", "hash-1")).toMatchObject({ id: "1" });
      vi.advanceTimersByTime(1000);
      expect(db.earlier("a", "note", "note", "hash-2")).toBeUndefined();
      // Later changes go on as before, without the table.
      for (const id of ["3", "4"]) put(id);
      expect(db.copy("a", "note")).toMatchObject({ id: "4" });
      db.forget("a", "note");
      expect(db.copy("a", "note")).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("merges an edit of an older version in it with what the others wrote", async () => {
    const lines = ["one", "two", "three", "four", "five", "six", "seven"];
    const text = (change: Record<number, string> = {}) => lines.map((l, i) => change[i] ?? l).join("\n") + "\n";
    const m = await machines({ note: text() });
    await m.begin();
    await m.save("note", text({ 0: "ours" }), m.newest.note.id);
    await expect.poll(() => read(join(m.root, "note"))).toBe(text({ 0: "ours" }));
    await delay(150);
    m.swap(() => write(join(m.root, "note"), text({ 6: "theirs" })));
    look();
    const both = text({ 0: "ours", 6: "theirs" });
    await expect.poll(() => read(join(m.other, "note")), { timeout: 4000 }).toBe(both);
    await expect.poll(() => read(join(m.root, "note"))).toBe(both);
  });
});
