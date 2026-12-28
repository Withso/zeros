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
  expect(store.secretDamage().file).toBe(true);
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
  expect(store.secretDamage()).toEqual({ file: false, entries: new Set() });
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
  expect([keptFiles(), store.secretDamage().file]).toEqual([[], false]);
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
  expect(store.secretDamage().file).toBe(false);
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
  expect(store.secretDamage().file).toBe(true);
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

it.each(NO_VALUE)("drops one entry whose value is %s and keeps the rest", (_, value) => {
  const good = { "auth-session:tokens": blob("session"), "github-app": blob("github") };
  fs.writeFileSync(file, JSON.stringify({ ...good, "openai-api-key": value }));

  expect(store.getSecret("auth-session:tokens")).toBe("session");
  expect(store.getSecret("openai-api-key")).toBeNull();
  expect(store.hasSecret("openai-api-key")).toBe(false);
  expect(store.readSecretValues(["openai-api-key", "github-app"])).toEqual({ "openai-api-key": null, "github-app": "github" });
  expect(store.secretDamage()).toEqual({ file: false, entries: new Set(["openai-api-key"]) });

  store.setSecret("cursor-api-key", "cursor");
  expect(saved()).toEqual({ ...good, "cursor-api-key": blob("cursor") });
  store.setSecret("openai-api-key", "pasted again");
  expect(store.getSecret("openai-api-key")).toBe("pasted again");
  expect(keptFiles()).toEqual([]);
  for (const part of [PRIVATE, "openai", "auth-session"]) expect(logged()).not.toContain(part);
});

it("keeps entries of a newer version unchanged through every kind of save", () => {
  const unknown = {
    "kind-from-later:some/name": "v9.not base64, not ours",
    "auth-session:tokens:v2": "{\"later\":true}",
    "openai-api-key.team": blob("a known form under a new name"),
  };
  fs.writeFileSync(file, JSON.stringify({ ...unknown, broken: null }));
  const untouched = () => { for (const [name, value] of Object.entries(unknown)) expect(saved()[name]).toBe(value); };

  store.setSecret("a", "1"); untouched();
  expect(store.createSecretIfAbsent("b", "1")).toBe(true); untouched();
  expect(store.replaceSecretIfUnchanged("a", "1", "2")).toBe(true); untouched();
  expect(store.repairSecretIf("a", "3", () => true)).toBe(true); untouched();
  store.updateSecretValues(["a", "b"], () => ({ a: "4", b: null })); untouched();
  store.deleteSecret("a"); untouched();
  const older = path.join(directory, "older", "secrets.json");
  store.createSecretIfAbsent("cursor-api-key", "older", older);
  store.migrateSecretsIfAbsent(older, ["cursor-api-key"], "migrated"); untouched();

  expect(Object.keys(saved()).sort()).toEqual([...Object.keys(unknown), "cursor-api-key", "migrated"].sort());
  expect(store.secretDamage().entries).toEqual(new Set(["broken"]));
  expect(keptFiles()).toEqual([]);
});

it("never renames an older store it only copies from", () => {
  const older = path.join(directory, "older.json");
  fs.writeFileSync(older, "");
  expect(() => store.migrateSecretsIfAbsent(older, ["cursor-api-key"], "migrated")).toThrow(store.SecretStoreReadError);
  expect(fs.readdirSync(directory)).toEqual(["older.json"]);
  expect(store.secretDamage().file).toBe(false);
});

it("doesn't blame the sign-ins when the shared callback mailbox is damaged", () => {
  const mailbox = path.join(directory, "mailbox", "secrets.json");
  fs.mkdirSync(path.dirname(mailbox));
  fs.writeFileSync(mailbox, "");
  expect(store.createSecretIfAbsent("callback", "value", mailbox)).toBe(true);
  expect(store.getSecret("callback", mailbox)).toBe("value");
  expect(store.secretDamage().file).toBe(false);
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
