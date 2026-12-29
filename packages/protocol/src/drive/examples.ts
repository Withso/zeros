import type { Entry, Version, Writer } from "./decide";
import type { Answer } from "./rules";

type Value<T> = T | Promise<T>;

// Each case starts on an empty Drive with an injectable clock (midnight UTC).
export interface ExampleStore {
  save(
    path: string,
    data: Uint8Array,
    base: string | null,
    writer: Writer,
    saveId: string,
    mode?: "explicit" | "before-delete",
  ): Value<Answer>;
  add(path: string, data: Uint8Array, writer: Writer, saveId: string): Value<Answer>;
  delete(file: string, base: string, writer: Writer, saveId: string): Value<Answer>;
  restore(id: string, writer: Writer, saveId: string): Value<Answer>;
  read(id: string): Value<Uint8Array>;
  list(bin?: boolean): Value<Entry[]>;
  history(file: string): Value<Version[]>;
  pin(place: string, id: string): Value<void>;
  advance(ms: number): Value<void>;
  cleanup(): Value<void>;
  restart(): Value<void>;
  close(): Value<void>;
}

const day = 86_400_000;
const file = "log.md";
const person = { who: "person" } as const;
const agent = { who: "agent", author: "A", chatId: "c", workspaceId: "w", machineId: "m" } as const;
const bytes = (text: string) => new TextEncoder().encode(text);
function equal(actual: unknown, expected: unknown) {
  if (actual !== expected) throw new Error("Expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual));
}
function refused(answer: Answer, code: string) {
  equal(answer.result === "refused" ? answer.code : answer.result, code);
}
function head(answer: Answer) {
  if (!answer.newest) throw new Error("No current version for " + answer.result);
  return answer.newest;
}
function fixture(store: ExampleStore) {
  let sequence = 0;
  const id = () => "00000000-0000-4000-8000-" + String(++sequence).padStart(12, "0");
  const save = (text: string, base: string | null = null, path = file, saveId = id()) =>
    store.save(path, bytes(text), base, person, saveId);
  const add = (text: string, saveId = id()) => store.add(file, bytes(text), agent, saveId);
  const remove = (v: Entry, saveId = id()) => store.delete(v.file_id, v.id, person, saveId);
  const restore = (version: string, saveId = id()) => store.restore(version, person, saveId);
  const read = async (version: string) => new TextDecoder().decode(await store.read(version));
  const first = async (text = "a") => head(await save(text));
  const collect = async (ms: number) => {
    await store.advance(ms);
    await store.cleanup();
  };
  return { store, id, save, add, remove, restore, read, first, collect };
}

type Test = (name: string, run: () => Promise<void>, timeout: number) => unknown;

// Register the exact same scenarios in each adapter's test runner. No test
// framework, platform utilities or database setup belong to the rules package.
export function driveExamples(test: Test, open: () => Value<ExampleStore>) {
  function example(name: string, run: (f: ReturnType<typeof fixture>) => Promise<void>) {
    test(
      name,
      async () => {
        const store = await open();
        try {
          await run(fixture(store));
        } finally {
          await store.close();
        }
      },
      60_000,
    );
  }
  for (const [name, path, code] of [
    ["parent traversal", "a/../b", "name"],
    ["hidden component", "a/.b", "name"],
    ["reserved device", "nul.txt", "name"],
    ["private key path", "id_rsa", "key"],
    ["credential file", "private/credentials.yml", "key"],
  ])
    example("refuses " + name, async ({ save, store }) => {
      refused(await save("note", null, path), code);
      equal((await store.list()).length, 0);
    });
  example("blocks a token in a note", async ({ save }) => refused(await save("npm_" + "a1".repeat(18)), "key"));
  example("keeps ordinary notes about settings", async ({ save }) => {
    equal((await save("Basic settings\ntoken: see 1Password\nnpm_config_registry_url")).result, "saved");
  });
  example("folds case and normalizes Unicode", async ({ save, store }) => {
    equal(head(await save("1", null, "Straße/e\u0301")).path, "Straße/é");
    equal((await save("1", null, "STRASSE/É")).result, "same");
    equal((await store.list()).length, 1);
  });
  example("a file blocks a folder", async ({ save }) => {
    await save("1", null, "a");
    refused(await save("2", null, "A/b"), "taken");
  });
  example("a folder blocks a file", async ({ save }) => {
    await save("1", null, "a/b");
    refused(await save("2", null, "A"), "taken");
  });
  example("an explicit save needs the version seen", async ({ store, first, id }) => {
    const a = await first();
    refused(await store.save(file, bytes("b"), null, agent, id(), "explicit"), "taken");
    equal((await store.save(file, bytes("b"), a.id, agent, id(), "explicit")).replaced?.id, a.id);
  });
  example("before-delete leaves a later save alone", async ({ store, first, save, id }) => {
    const a = await first();
    const b = head(await save("b", a.id));
    const kept = await store.save(file, bytes("c"), a.id, agent, id(), "before-delete");
    equal(kept.result, "kept");
    equal(head(kept).id, b.id);
  });
  example("identical saves do not advance the counter", async ({ first, save }) => {
    const a = await first();
    const b = await save("a", a.id);
    equal(b.result, "same");
    equal(head(b).change, a.change);
  });
  example("a base from another path cannot move its file", async ({ save, first, store }) => {
    const a = await first();
    const b = head(await save("b", a.id, "other"));
    equal(b.path, "other");
    equal((await store.list()).length, 2);
  });
  example("a late save with a missing start goes beside the current file", async ({ first, save, id, read }) => {
    const a = await first();
    const late = await save("late", id());
    equal(late.result, "both");
    equal(head(late).id, a.id);
    equal(await read(late.saved!.id), "late");
  });
  example("a former save delivered late leaves a newer version alone", async ({ save, first }) => {
    const a = await first();
    const b = head(await save("b", a.id));
    const c = head(await save("c", b.id));
    const again = await save("b", a.id);
    equal(again.result, "same");
    equal(head(again).id, c.id);
    equal(again.saved?.id, b.id);
  });
  example("accepts B from A after another writer returned to A", async ({ save, first }) => {
    const a = await first();
    const b = head(await save("b", a.id));
    await save("a", b.id);
    equal((await save("b", a.id)).result, "saved");
  });
  example("a save receipt survives restart and reports the latest head", async ({ save, id, store }) => {
    const key = id();
    const a = head(await save("a", null, file, key));
    const b = head(await save("b", a.id));
    await store.restart();
    const retry = await save("a", null, file, key);
    equal(retry.saved?.id, a.id);
    equal(head(retry).id, b.id);
  });
  example("a save ID cannot be used for different content or operations", async ({ save, id, add }) => {
    const key = id();
    await save("a", null, file, key);
    refused(await save("b", null, file, key), "reused");
    refused(await add("a", key), "reused");
  });

  for (const [description, base, left, right, expected] of [
    ["empty start", "", "a\n", "b\n", "a\nb\n"],
    ["independent lines", "a\nb\n", "A\nb\n", "a\nB\n", "A\nB\n"],
    ["two appends", "a\n", "a\nb\n", "a\nc\n", "a\nb\nc\n"],
    ["missing trailing newline", "a", "a\nb", "a\nc", "a\nb\nc"],
    ["two insertions", "a\nb", "a\nx\nb", "a\ny\nb", "a\nx\ny\nb"],
    ["overlapping writes", "a", "b", "c", null],
    ["deletion versus replacement", "a\nb\nc", "a\nc", "a\nB\nc", null],
  ] as const)
    example("racing edits with " + description, async ({ first, save, read, store, id }) => {
      const a = await first(base);
      const b = head(await save(left, a.id));
      const key = id();
      const result = await save(right, a.id, file, key);
      equal(result.result, expected === null ? "both" : "merged");
      const latest = head(result);
      equal(latest.change, b.change + 2);
      equal(await read(latest.id), expected ?? right);
      equal(await read(result.saved!.id), right);
      equal(latest.save_id, key);
      if (expected === null) {
        const other = (await store.list()).find((row) => row.file_id !== a.file_id)!;
        equal(await read(other.id), left);
        equal(other.kind, "beside");
      } else {
        equal(latest.parent_id, b.id);
        equal(latest.second_parent_id, result.saved?.id);
      }
      equal(head(await save(right, a.id, file, key)).change, latest.change);
    });
  example("allocates another free name on repeated conflicts", async ({ first, save, store }) => {
    const a = await first();
    for (const text of ["b", "c", "d"]) await save(text, a.id);
    equal(new Set((await store.list()).map((row) => row.path)).size, 3);
  });
  example("a stale delete is kept and replayed", async ({ first, save, remove, id }) => {
    const a = await first();
    const b = head(await save("b", a.id));
    const key = id();
    equal((await remove(a, key)).result, "kept");
    equal(head(await remove(a, key)).id, b.id);
  });
  example("deletion moves one file to the bin only once", async ({ first, remove, id, store }) => {
    const a = await first();
    const key = id();
    const deletion = await remove(a, key);
    equal(deletion.result, "deleted");
    equal(head(await remove(a, key)).id, head(deletion).id);
    equal((await store.list()).length, 0);
    equal((await store.list(true)).length, 1);
  });
  example("a save from before deletion revives its own file", async ({ first, remove, save, store }) => {
    const a = await first();
    await remove(a);
    equal(head(await save("b", a.id)).file_id, a.file_id);
    equal((await store.list(true)).length, 0);
  });
  example("restore finds a free path after a new arrival", async ({ first, remove, restore, store }) => {
    const a = await first();
    await remove(a);
    await first("replacement");
    const restored = head(await restore(a.id));
    equal(restored.file_id, a.file_id);
    equal(restored.path === file, false);
    equal((await store.list()).length, 2);
  });
  example("restore publishes an older version once", async ({ first, save, restore, read, id }) => {
    const a = await first();
    await save("b", a.id);
    const key = id();
    const back = head(await restore(a.id, key));
    equal(back.number, 3);
    equal(await read(back.id), "a");
    equal(head(await restore(a.id, key)).id, back.id);
  });
  example("refuses a missing restore target", async ({ restore, id }) => refused(await restore(id()), "gone"));
  example("an addition inserts missing newlines only", async ({ first, add, read }) => {
    await first("start");
    await add("next\n");
    equal(await read(head(await add("last")).id), "start\nnext\nlast\n");
  });
  example("an addition keeps its author and source", async ({ add }) => {
    const a = head(await add("a"));
    equal(a.who, agent.who);
    equal(a.author, agent.author);
    equal(a.chat_id, agent.chatId);
    equal(a.workspace_id, agent.workspaceId);
    equal(a.machine_id, agent.machineId);
  });
  example("an addition refuses invalid UTF-8", async ({ store, id }) => {
    refused(await store.add(file, Uint8Array.of(255), agent, id()), "text");
  });
  example("an addition refuses a binary start", async ({ first, add }) => {
    await first("binary\0value");
    refused(await add("a"), "text");
  });
  example("each grouped prefix remains readable and replayable", async ({ add, store, id, read }) => {
    const key = id();
    const a = head(await add("a", key));
    const b = head(await add("b"));
    await store.restart();
    const retry = await add("a", key);
    equal(retry.saved?.id, a.id);
    equal(head(retry).id, b.id);
    equal((await store.history(a.file_id)).length, 1);
    equal(await read(a.id), "a\n");
    equal(await read(b.id), "a\nb\n");
  });
  example("the group minute starts with the first addition", async ({ add, store }) => {
    await add("a");
    await store.advance(59999);
    equal(head(await add("b")).number, 1);
    await store.advance(1);
    equal(head(await add("c")).number, 2);
  });
  example("edits from a shorter prefix retain subsequent appends", async ({ add, save, read }) => {
    const a = head(await add("a\nb"));
    await add("c");
    equal(await read(head(await save("A\nb\n", a.id)).id), "A\nb\nc\n");
  });
  example("a bin entry lasts 30 days", async ({ first, remove, collect, store }) => {
    await remove(await first());
    await collect(30 * day - 1);
    equal((await store.list(true)).length, 1);
    await collect(1);
    equal((await store.list(true)).length, 0);
  });
  example("same-day history survives 24 hours from replacement", async ({ first, save, collect, store }) => {
    const a = await first();
    await save("b", a.id);
    await collect(day);
    equal((await store.history(a.file_id)).length, 2);
    await collect(1);
    equal((await store.history(a.file_id)).length, 1);
  });
  example("daily history ages from replacement", async ({ first, save, collect, store }) => {
    const a = await first();
    await store.advance(40 * day);
    await save("b", a.id);
    await collect(30 * day - 1);
    equal((await store.history(a.file_id)).length, 2);
    await collect(1);
    equal((await store.history(a.file_id)).length, 1);
  });
  example("a collected version's receipt prevents a duplicate save", async ({ id, save, collect, store }) => {
    const key = id();
    const a = head(await save("a", null, file, key));
    await save("b", a.id);
    await collect(2 * day);
    await save("a", null, file, key);
    equal((await store.list()).length, 1);
    equal((await store.history(a.file_id)).length, 1);
  });

  for (let seed = 1; seed <= 12; seed++) example("three writers, 220 steps, seed " + seed, (f) => trial(f, seed));
}

// Model each editor's private text independently of the shared version graph.
// A mark can appear on both branches, but never twice in one live file.
async function trial({ store, first, read, id }: ReturnType<typeof fixture>, seed: number) {
  let state = seed * 7919;
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const start = "top\nmiddle 0\nend\n";
  const base = await first(start);
  const hands = [0, 1, 2].map((n) => ({ place: "w" + n, base: base.id, text: start }));
  for (const h of hands) await store.pin(h.place, h.base);
  const marks: string[] = [];
  for (let step = 0; step < 220; step++) {
    const h = hands[Math.floor(random() * 3)];
    const who: Writer = { who: "agent", author: h.place, chatId: h.place, workspaceId: h.place };
    const what = random();
    await store.advance(Math.floor(random() * 20000));
    if (what < 0.5) {
      const mark = "add" + step + "x";
      const key = id();
      const add = () => store.add(file, bytes(mark), who, key);
      const a = await add();
      equal(a.result, "saved");
      marks.push(mark);
      if (random() < 0.3) equal((await add()).saved!.id, a.saved!.id);
    } else if (what < 0.7) {
      const live = (await store.list()).find((v) => v.path === file)!;
      h.base = live.id;
      h.text = await read(live.id);
      await store.pin(h.place, h.base);
    } else if (what < 0.93) {
      const mark = "own" + step + "x";
      h.text = random() < 0.5 ? h.text + mark + "\n" : h.text.replace("end\n", "end\n" + mark + "\n");
      marks.push(mark);
      const s = await store.save(file, bytes(h.text), h.base, who, id());
      equal(s.result === "refused", false);
      h.base = s.saved!.id;
      await store.pin(h.place, h.base);
    } else if (what < 0.96) {
      await store.advance(Math.floor(random() * 3) * day);
      await store.cleanup();
    } else await store.restart();
    for (const hand of hands) equal(await read(hand.base), hand.text);
  }
  const live: string[] = [];
  for (const v of await store.list()) {
    live.push(await read(v.id));
    for (const old of await store.history(v.file_id)) equal((await store.read(old.id)).length, old.bytes);
  }
  for (const mark of marks) {
    equal(
      live.some((t) => t.includes(mark)),
      true,
    );
    equal(
      live.some((t) => t.split(mark).length > 2),
      false,
    );
  }
}
