import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => "/unused-electron-user-data" },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`encrypted:${value}`, "utf8"),
    decryptString: (value: Buffer) => value.toString("utf8").replace(/^encrypted:/u, ""),
  },
}));

let store: typeof import("../secret-store");
let directory: string, file: string;
let warn: ReturnType<typeof vi.spyOn>;
const children: ChildProcess[] = [];

beforeEach(async () => {
  // Every test is a new start of the app.
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-damaged-secrets-"));
  file = path.join(directory, "secrets.json");
  vi.stubEnv("ZEROS_SHARED_SECRETS_DIR", directory);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  store = await import("../secret-store");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(children.splice(0).map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }));
  fs.rmSync(directory, { recursive: true, force: true });
});

const blob = (value: string) => Buffer.from(`encrypted:${value}`, "utf8").toString("base64");
const saved = () => JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
const keptFiles = () => fs.readdirSync(directory).filter((name) => name.startsWith("secrets.json.damaged-"));
const logged = () => warn.mock.calls.flat().map(String).join("\n");
const failure = (code: string) => Object.assign(new Error(`${code}: fixture`), { code });

const PRIVATE = "c2VjcmV0LWZpeHR1cmU";
const DAMAGED: Array<[string, string]> = [
  ["is empty", ""],
  ["is full of zeros", "\0".repeat(512)],
  ["is half written", `{"auth-session:tokens":"${PRIVATE}","openai-api-key":"${PRIVATE.slice(0, 7)}`],
  ["has a stray character", `{"openai-api-key":x-${PRIVATE}}`],
  ["holds a list", `["${PRIVATE}"]`],
  ["holds a bare value", `"${PRIVATE}"`],
  ["holds nothing", "null"],
];

it.each(DAMAGED)("keeps a file that %s under a dated name, and saving works again", (_, content) => {
  fs.writeFileSync(file, content, { mode: 0o644 });

  store.setSecret("openai-api-key", "new-value");

  expect(store.getSecret("openai-api-key")).toBe("new-value");
  expect(keptFiles()).toEqual([expect.stringMatching(/^secrets\.json\.damaged-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/u)]);
  const kept = path.join(directory, keptFiles()[0]!);
  expect(fs.readFileSync(kept, "utf8")).toBe(content);
  if (process.platform !== "win32") for (const each of [file, kept]) expect(fs.statSync(each).mode & 0o777).toBe(0o600);
  expect(store.savedSecretLost("auth-session:tokens")).toBe(true);
  // Nothing is set aside a second time.
  store.setSecret("cursor-api-key", "another-value");
  expect(keptFiles()).toHaveLength(1);
  expect(Object.keys(saved())).toEqual(["openai-api-key", "cursor-api-key"]);
});

it.each(DAMAGED)("reads nothing from a file that %s, sets it aside, and logs none of it", (_, content) => {
  fs.writeFileSync(file, content);

  expect(store.getSecret("auth-session:tokens")).toBeNull();
  expect(store.hasSecret("auth-session:tokens")).toBe(false);
  expect(store.readSecretValues(["openai-api-key"])).toEqual({ "openai-api-key": null });

  expect(fs.existsSync(file)).toBe(false);
  expect(keptFiles()).toHaveLength(1);
  expect(logged()).toContain(keptFiles()[0]!);
  for (const part of [PRIVATE, PRIVATE.slice(0, 7), "auth-session", "api-key", "\0"]) expect(logged()).not.toContain(part);
});

it("never says a missing file was damaged", () => {
  expect(store.getSecret("auth-session:tokens")).toBeNull();
  store.setSecret("openai-api-key", "first-value");
  expect(store.savedSecretLost("auth-session:tokens")).toBe(false);
  expect([keptFiles(), logged()]).toEqual([[], ""]);
});

it.each(["EACCES", "EPERM", "EBUSY", "EIO", "EMFILE"])("leaves a file it can't open (%s) where it is", (code) => {
  store.setSecret("openai-api-key", "value");
  const before = fs.readFileSync(file, "utf8");
  const read = vi.spyOn(fs, "readFileSync").mockImplementation(() => { throw failure(code); });

  expect(() => store.getSecret("openai-api-key")).toThrow(/unreadable/u);
  expect(() => store.setSecret("cursor-api-key", "value")).toThrow(/unreadable/u);

  read.mockRestore();
  expect(fs.readFileSync(file, "utf8")).toBe(before);
  expect([keptFiles(), store.savedSecretLost("auth-session:tokens")]).toEqual([[], false]);
});

it("waits for the disk before the swap, and for the folder after it", () => {
  store.setSecret("openai-api-key", "old-value");
  const steps: string[] = [];
  const names = new Map<number, string>();
  const { openSync, fsyncSync, renameSync } = fs;
  vi.spyOn(fs, "openSync").mockImplementation((...args) => {
    const fd = openSync(...args);
    names.set(fd, path.basename(String(args[0])));
    return fd;
  });
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => { steps.push(`sync ${names.get(fd)}`); fsyncSync(fd); });
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { steps.push(`swap ${path.basename(String(to))}`); renameSync(from, to); });

  store.setSecret("openai-api-key", "new-value");

  expect(steps).toEqual([
    `sync secrets.json.tmp-${process.pid}`,
    "swap secrets.json",
    ...process.platform === "win32" ? [] : [`sync ${path.basename(directory)}`],
  ]);
});

it.each(["writeFileSync", "fsyncSync", "renameSync"] as const)("keeps the old file and leaves nothing behind when %s fails", (step) => {
  store.setSecret("openai-api-key", "old-value");
  const before = fs.readFileSync(file, "utf8");
  const failing = vi.spyOn(fs, step).mockImplementation(() => { throw failure("ENOSPC"); });

  expect(() => store.setSecret("openai-api-key", "new-value")).toThrow(/ENOSPC/u);

  failing.mockRestore();
  expect(fs.readFileSync(file, "utf8")).toBe(before);
  expect(fs.readdirSync(directory)).toEqual(["secrets.json"]);
  expect(store.savedSecretLost("auth-session:tokens")).toBe(false);
  store.setSecret("openai-api-key", "new-value");
  expect(store.getSecret("openai-api-key")).toBe("new-value");
});

it("leaves a damaged file in place when it can't be renamed, and tries again later", () => {
  fs.writeFileSync(file, "");
  const rename = vi.spyOn(fs, "renameSync").mockImplementation(() => { throw failure("EPERM"); });

  expect(() => store.getSecret("openai-api-key")).toThrow(store.SecretStoreReadError);
  expect(() => store.setSecret("openai-api-key", "value")).toThrow(store.SecretStoreReadError);
  expect(fs.readdirSync(directory)).toEqual(["secrets.json"]);

  rename.mockRestore();
  store.setSecret("openai-api-key", "value");
  expect(store.getSecret("openai-api-key")).toBe("value");
  expect(keptFiles()).toHaveLength(1);
});

it("says the store is unreadable when its folder can't be written", () => {
  fs.writeFileSync(file, "");
  const { openSync } = fs;
  vi.spyOn(fs, "openSync").mockImplementation((...args) => {
    if (String(args[0]).endsWith(".lock")) throw failure("EACCES");
    return openSync(...args);
  });
  expect(() => store.getSecret("openai-api-key")).toThrow(store.SecretStoreReadError);
  expect(fs.readdirSync(directory)).toEqual(["secrets.json"]);
});

it("doesn't rename a file another copy of the app repaired while it waited for the lock", () => {
  fs.writeFileSync(file, "");
  const { openSync } = fs;
  let repaired = false;
  vi.spyOn(fs, "openSync").mockImplementation((...args) => {
    if (!repaired && String(args[0]).endsWith(".lock")) {
      repaired = true;
      fs.renameSync(file, `${file}.damaged-by-the-other-copy`);
      fs.writeFileSync(file, JSON.stringify({ "openai-api-key": blob("from the other copy") }));
    }
    return openSync(...args);
  });

  expect(store.getSecret("openai-api-key")).toBe("from the other copy");
  expect(keptFiles()).toEqual(["secrets.json.damaged-by-the-other-copy"]);
  // This copy lost its sign-in too, and has to be able to say why.
  expect(store.savedSecretLost("auth-session:tokens")).toBe(true);
});

it.each([["saved a new one", true], ["only set it aside", false]])("reads again when another copy %s while this one slept before its rename", (_, saves) => {
  fs.writeFileSync(file, "");
  const { readFileSync } = fs;
  let reads = 0;
  vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof readFileSync>) => {
    const content = readFileSync(...args);
    // The first read is the one under the lock, which the other copy then takes over.
    if (++reads === 1) {
      fs.renameSync(file, `${file}.damaged-by-the-other-copy`);
      if (saves) fs.writeFileSync(file, JSON.stringify({ "openai-api-key": blob("from the other copy") }));
    }
    return content;
  }) as typeof readFileSync);

  store.setSecret("cursor-api-key", "from this copy");

  expect(saved()).toEqual({ ...saves && { "openai-api-key": blob("from the other copy") }, "cursor-api-key": blob("from this copy") });
  expect(keptFiles()).toEqual(["secrets.json.damaged-by-the-other-copy"]);
});

it("gives up on a damaged file that is another one at every look", () => {
  fs.writeFileSync(file, "");
  const { statSync } = fs;
  let looks = 0;
  vi.spyOn(fs, "statSync").mockImplementation(((...args: Parameters<typeof statSync>) => {
    if (++looks > 100) throw new Error("it never stops looking");
    return Object.assign(statSync(...args)!, { ino: BigInt(looks) });
  }) as typeof statSync);
  expect(() => store.setSecret("openai-api-key", "value")).toThrow(store.SecretStoreReadError);
  expect(looks).toBeLessThan(20);
  expect(fs.readdirSync(directory)).toEqual(["secrets.json"]);
});

it("takes over an old lock, and stops waiting for one it can't delete", () => {
  const lock = `${file}.lock`;
  const leaveLock = () => { fs.writeFileSync(lock, ""); fs.utimesSync(lock, 1, 1); };
  leaveLock();
  store.setSecret("openai-api-key", "value");
  expect(fs.readdirSync(directory)).toEqual(["secrets.json"]);

  leaveLock();
  const { openSync } = fs;
  let tries = 0, now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => (now += 500));
  vi.spyOn(fs, "openSync").mockImplementation((...args) => {
    if (args[0] === lock && ++tries > 100) throw new Error("it never stops trying");
    return openSync(...args);
  });
  vi.spyOn(fs, "rmSync").mockImplementation(() => { throw failure("EPERM"); });
  const wait = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
  expect(() => store.setSecret("openai-api-key", "new-value")).toThrow(/timed out/u);
  expect(wait).toHaveBeenCalledTimes(tries - 1);
  expect(store.getSecret("openai-api-key")).toBe("value");
});

/** Another copy of the app, moved step by step. It reads the file when it
 * takes the lock and writes what it read plus its own entry, so a save made
 * meanwhile is lost. */
function otherCopy() {
  const lock = `${file}.lock`;
  const { openSync, closeSync, rmSync, existsSync, readFileSync, writeFileSync } = fs;
  let read: Record<string, unknown> = {};
  return {
    lock,
    takeLock() {
      closeSync(openSync(lock, "wx"));
      read = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> : {};
    },
    saveAndUnlock() {
      writeFileSync(file, JSON.stringify({ ...read, other: blob("from the other copy") }));
      rmSync(lock);
    },
  };
}
/** Runs `step` once, right after this copy first looked at the lock, whatever it saw. */
function afterLookAt(lock: string, step: () => void) {
  let done = false;
  for (const look of ["statSync", "lstatSync"] as const) {
    const real = fs[look] as (...args: unknown[]) => unknown;
    vi.spyOn(fs, look).mockImplementation(((...args: unknown[]) => {
      try { return real(...args); }
      finally { if (args[0] === lock && !done) { done = true; step(); } }
    }) as never);
  }
}
const both = () => ({ other: blob("from the other copy"), "openai-api-key": blob("from this copy") });

it("deletes nothing when the lock is gone, because another copy may just have taken it", () => {
  const other = otherCopy();
  fs.writeFileSync(other.lock, "");
  const { openSync } = fs;
  vi.spyOn(fs, "openSync").mockImplementationOnce((...args) => {
    // This copy finds the lock taken; then its holder unlocks.
    try { return openSync(...args); } finally { fs.unlinkSync(other.lock); }
  });
  afterLookAt(other.lock, other.takeLock);
  const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => { other.saveAndUnlock(); return "timed-out"; });

  store.setSecret("openai-api-key", "from this copy");

  expect(wait).toHaveBeenCalledOnce();
  expect(saved()).toEqual(both());
});

it("waits for a lock it can't look at like for a held one", () => {
  const other = otherCopy();
  other.takeLock();
  afterLookAt(other.lock, () => { throw failure("EACCES"); });
  const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => { other.saveAndUnlock(); return "timed-out"; });

  store.setSecret("openai-api-key", "from this copy");

  expect(wait).toHaveBeenCalledOnce();
  expect(saved()).toEqual(both());
});

it("leaves the new lock of a copy that found the same old lock and was quicker", () => {
  const other = otherCopy();
  fs.writeFileSync(other.lock, "");
  fs.utimesSync(other.lock, 1, 1);
  afterLookAt(other.lock, () => { fs.unlinkSync(other.lock); other.takeLock(); });
  const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => { other.saveAndUnlock(); return "timed-out"; });

  store.setSecret("openai-api-key", "from this copy");

  expect(wait).toHaveBeenCalledOnce();
  expect(saved()).toEqual(both());
  expect(fs.readdirSync(directory)).toEqual(["secrets.json"]);
});

it("lets only one waiter at a time delete an old lock", () => {
  const other = otherCopy();
  fs.writeFileSync(other.lock, "");
  fs.utimesSync(other.lock, 1, 1);
  const { rmSync } = fs;
  const alone: boolean[] = [];
  vi.spyOn(fs, "rmSync").mockImplementation((...args) => {
    if (args[0] === other.lock && fs.lstatSync(other.lock).mtimeMs === 1000) alone.push(fs.existsSync(`${other.lock}.stale`));
    rmSync(...args);
  });
  // A crash in the middle of that must not block it for good.
  fs.writeFileSync(`${other.lock}.stale`, "");
  fs.utimesSync(`${other.lock}.stale`, 1, 1);
  store.setSecret("openai-api-key", "value");
  expect(alone).toEqual([true]);
  expect(fs.readdirSync(directory)).toEqual(["secrets.json"]);
});

it("stops waiting for an old lock in a folder it can't write to", () => {
  const { lock } = otherCopy();
  fs.writeFileSync(lock, "");
  fs.utimesSync(lock, 1, 1);
  const { openSync } = fs;
  let tries = 0, now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => (now += 500));
  vi.spyOn(fs, "openSync").mockImplementation((...args) => {
    if (++tries > 100) throw new Error("it never stops trying");
    if (args[0] !== lock) throw failure("EACCES");
    return openSync(...args);
  });
  vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
  expect(() => store.setSecret("openai-api-key", "value")).toThrow(/timed out/u);
  expect(fs.readdirSync(directory)).toEqual(["secrets.json.lock"]);
});

it("doesn't delete the lock of another copy after it slept", () => {
  const other = otherCopy();
  const { renameSync } = fs;
  const now = Date.now;
  vi.spyOn(fs, "renameSync").mockImplementationOnce((...args) => {
    renameSync(...args);
    // Six seconds of sleep: the lock is old, and another copy takes it over.
    vi.spyOn(Date, "now").mockImplementation(() => now() + 6_000);
    fs.unlinkSync(other.lock);
    other.takeLock();
  });
  store.setSecret("openai-api-key", "from this copy");
  expect(fs.existsSync(other.lock)).toBe(true);
  other.saveAndUnlock();
  expect(saved()).toEqual(both());
});

it.skipIf(process.platform === "win32")("closes a leftover temporary file to others before it writes into it", () => {
  const leftover = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(leftover, "half");
  fs.chmodSync(leftover, 0o666);
  const { writeFileSync } = fs;
  const rights: number[] = [];
  vi.spyOn(fs, "writeFileSync").mockImplementation((target, ...rest) => {
    rights.push(fs.fstatSync(target as number).mode & 0o777);
    writeFileSync(target, ...rest);
  });
  store.setSecret("openai-api-key", "value");
  expect([...rights, fs.statSync(file).mode & 0o777]).toEqual([0o600, 0o600]);
});

it("lets only one of several processes rename the file, and loses none of their entries", async () => {
  const bundle = path.join(directory, "worker.cjs");
  await build({
    stdin: {
      contents: `import { setSecret } from "./secret-store";
        process.once("message", (name) => {
          let answer = "saved";
          try { setSecret(name, "value of " + name); } catch { answer = "failed"; }
          process.send(answer, () => process.disconnect());
        });
        process.send("ready");`,
      resolveDir: path.resolve("apps/desktop/electron"),
    },
    outfile: bundle, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
    alias: { electron: path.resolve("apps/desktop/electron/__tests__/fixtures/dev-session-electron.ts") },
  });
  const names = Array.from({ length: 6 }, (_, index) => `entry-${index}`);
  await Promise.all(names.map(async () => {
    const child = fork(bundle, { env: { ...process.env, ZEROS_SHARED_SECRETS_DIR: directory }, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    children.push(child);
    expect((await once(child, "message"))[0]).toBe("ready");
  }));
  fs.writeFileSync(file, `{"auth-session:tokens":"${PRIVATE}`);

  await Promise.all(children.map(async (child, index) => {
    const answer = once(child, "message");
    child.send(names[index]!);
    expect((await answer)[0]).toBe("saved");
  }));

  expect(keptFiles()).toHaveLength(1);
  expect(Object.keys(saved()).sort()).toEqual(names);
}, 20_000);

const NO_VALUE: Array<[string, unknown]> = [["null", null], ["a number", 7], ["true", true], ["an empty text", ""], ["a list", [PRIVATE]], ["an object", { value: PRIVATE }]];

it.each(NO_VALUE)("reads an entry that holds %s as no value and keeps it word for word", (_, value) => {
  const good = { "auth-session:tokens": blob("session"), "github-app": blob("github") };
  fs.writeFileSync(file, JSON.stringify({ ...good, "openai-api-key": value }));

  expect(store.getSecret("auth-session:tokens")).toBe("session");
  expect(store.getSecret("openai-api-key")).toBeNull();
  expect(store.hasSecret("openai-api-key")).toBe(false);
  expect(store.readSecretValues(["openai-api-key", "github-app"])).toEqual({ "openai-api-key": null, "github-app": "github" });
  expect(["openai-api-key", "auth-session:tokens", "never-saved"].map(store.savedSecretLost)).toEqual([true, false, false]);

  store.setSecret("cursor-api-key", "cursor");
  expect(saved()).toEqual({ ...good, "openai-api-key": value, "cursor-api-key": blob("cursor") });
  expect(keptFiles()).toEqual([]);
  for (const part of [PRIVATE, "openai", "auth-session"]) expect(logged()).not.toContain(part);
});

it.each<[string, () => unknown]>([
  ["a save", () => store.setSecret("later", "new")],
  ["a first save", () => store.createSecretIfAbsent("later", "new")],
  ["a repair", () => store.repairSecretIf("later", "new", () => true)],
  ["a shared save", () => store.updateSecretValues(["later"], (values) => ({ later: values.later ?? "new" }))],
])("lets %s replace an entry without a value, and a removal delete it", (_, save) => {
  fs.writeFileSync(file, JSON.stringify({ later: { value: PRIVATE }, other: 7 }));
  save();
  expect(saved()).toEqual({ later: blob("new"), other: 7 });
  store.deleteSecret("other");
  expect(saved()).toEqual({ later: blob("new") });
});

it("keeps entries of a newer version unchanged through every kind of save", () => {
  const unknown = {
    "kind-from-later:some/name": "v9.not base64, not ours",
    "auth-session:tokens:v2": "{\"later\":true}",
    "openai-api-key.team": blob("a known form under a new name"),
    "a-number": 7, "a-list": [PRIVATE, null], "nested": { value: { deep: PRIVATE } }, "nothing": null, "empty": "",
  };
  fs.writeFileSync(file, JSON.stringify(unknown));
  const untouched = () => expect(saved()).toMatchObject(unknown);

  store.setSecret("a", "1"); untouched();
  expect(store.createSecretIfAbsent("b", "1")).toBe(true); untouched();
  expect(store.replaceSecretIfUnchanged("a", "1", "2")).toBe(true); untouched();
  expect(store.repairSecretIf("a", "3", () => true)).toBe(true); untouched();
  // A writer that saw no value and gives none has nothing to delete.
  store.updateSecretValues(["a", "b", "nested", "nothing"], (values) => ({ a: "4", b: null, nested: values.nested! })); untouched();
  store.deleteSecret("a"); untouched();
  const older = path.join(directory, "older", "secrets.json");
  store.createSecretIfAbsent("cursor-api-key", "older", older);
  store.createSecretIfAbsent("nested", "older", older);
  fs.writeFileSync(older, JSON.stringify({ ...JSON.parse(fs.readFileSync(older, "utf8")), "openai-api-key": 7 }));
  store.migrateSecretsIfAbsent(older, ["cursor-api-key", "openai-api-key", "nested"], "migrated"); untouched();

  expect(Object.keys(saved()).sort()).toEqual([...Object.keys(unknown), "cursor-api-key", "migrated"].sort());
  expect(keptFiles()).toEqual([]);
});

it("never renames an older store it only copies from", () => {
  const older = path.join(directory, "older.json");
  fs.writeFileSync(older, "");
  expect(() => store.migrateSecretsIfAbsent(older, ["cursor-api-key"], "migrated")).toThrow(store.SecretStoreReadError);
  expect(fs.readdirSync(directory)).toEqual(["older.json"]);
  expect(store.savedSecretLost("auth-session:tokens")).toBe(false);
});

it("doesn't blame the sign-ins when the shared callback mailbox is damaged", () => {
  const mailbox = path.join(directory, "mailbox", "secrets.json");
  fs.mkdirSync(path.dirname(mailbox));
  fs.writeFileSync(mailbox, "");
  expect(store.createSecretIfAbsent("callback", "value", mailbox)).toBe(true);
  expect(store.getSecret("callback", mailbox)).toBe("value");
  expect(store.savedSecretLost("auth-session:tokens")).toBe(false);
});

it("tells the watching app what went missing", async () => {
  store.setSecret("auth-session:tokens", "session");
  const changed = vi.fn();
  const stop = store.watchSecrets(changed);
  try {
    fs.writeFileSync(file, "");
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(["auth-session:tokens"]), 3_000);
    expect(keptFiles()).toHaveLength(1);
  } finally { stop(); }
});

it("tells the watching app about a changed entry only, also beside entries without a value", async () => {
  fs.writeFileSync(file, JSON.stringify({ "auth-session:tokens": { later: true }, "a-list": [1] }));
  const changed = vi.fn();
  const stop = store.watchSecrets(changed);
  try {
    store.setSecret("openai-api-key", "value");
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), 3_000);
    expect(changed.mock.calls).toEqual([[["openai-api-key"]]]);
  } finally { stop(); }
});
