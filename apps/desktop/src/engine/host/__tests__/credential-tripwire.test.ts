import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readdir, rename, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import BetterSqlite3 from "better-sqlite3";
import { hostAdminPaths } from "../admin-channel";
import { environmentSecrets, gitCredentialSources, HostCredentialTripwire, providerCredentialSources, TOO_LARGE, type SourceValues } from "../credential-sources";
import { CredentialTripwire, credentialForms, secretValueOf, normalizedForMatch, TRIPWIRE_WINDOW } from "../credential-tripwire";

// Every value here is made up at run time: nothing secret-looking is checked in.
const token = () => `sk-test-${randomBytes(24).toString("base64url")}`;

function tripwire(log: string[] = []) {
  return new CredentialTripwire(line => log.push(line));
}

/** Every run of 20 letters and digits in `text`, for checking that none of a secret was published. */
function windowsOf(text: string): Set<string> {
  const normalized = normalizedForMatch(text);
  const out = new Set<string>();
  for (let index = 0; index + TRIPWIRE_WINDOW <= normalized.length; index++) out.add(normalized.slice(index, index + TRIPWIRE_WINDOW));
  return out;
}

describe("the credential tripwire", () => {
  it("matches a credential as written, without its scheme, and in base64 at every alignment and hex", () => {
    const secret = token();
    const wire = tripwire();
    wire.add("Codex auth.json", secret);
    expect(wire.scan(`here: ${secret}`)).toBe("Codex auth.json");
    expect(wire.scan(`Authorization: Bearer ${secret}`)).toBe("Codex auth.json");
    for (const prefix of ["", "a", "ab"])
      expect(wire.scan(Buffer.from(`${prefix}${secret}`).toString("base64"))).toBe("Codex auth.json");
    expect(wire.scan(Buffer.from(secret).toString("base64url"))).toBe("Codex auth.json");
    expect(wire.scan(Buffer.from(secret).toString("hex"))).toBe("Codex auth.json");
    expect(wire.scan(Buffer.from(secret).toString("hex").toUpperCase())).toBe("Codex auth.json");
    expect(wire.scan("Nothing to see here, only an ordinary reply about the code.")).toBeNull();
  });

  it("matches raw key bytes in base64, base64url and hex, and a key given as hex or base64 by its bytes", () => {
    const key = randomBytes(32);
    const wire = tripwire();
    wire.add("unlock key", key);
    expect(wire.scan(key.toString("base64"))).toBe("unlock key");
    expect(wire.scan(key.toString("base64url"))).toBe("unlock key");
    expect(wire.scan(`0x${key.toString("hex").toUpperCase()}`)).toBe("unlock key");
    const relay = randomBytes(32);
    wire.add("Relay token", relay.toString("base64url"));
    expect(wire.scan(relay.toString("hex"))).toBe("Relay token");
  });

  it("is not fooled by spaces, line breaks, quotes, zero-width marks or full-width letters", () => {
    const secret = token();
    const wire = tripwire();
    wire.add("Claude credentials file", secret);
    const spaced = [...secret].join(" ");
    expect(wire.scan(spaced)).toBe("Claude credentials file");
    expect(wire.scan([...secret].join("\u200B"))).toBe("Claude credentials file");
    expect(wire.scan(`"${secret.slice(0, 15)}"\n+ "${secret.slice(15)}"`)).toBe("Claude credentials file");
    const fullWidth = [...secret].map(c => /[A-Za-z0-9]/.test(c) ? String.fromCodePoint(c.codePointAt(0)! + 0xfee0) : c).join("");
    expect(wire.scan(fullWidth)).toBe("Claude credentials file");
  });

  it("needs 20 letters and digits in a row: 19 never match", () => {
    const secret = randomBytes(30).toString("hex");
    const wire = tripwire();
    wire.add("environment variable API_TOKEN", secret);
    expect(wire.scan(secret.slice(5, 5 + TRIPWIRE_WINDOW - 1))).toBeNull();
    // Two 19-character pieces apart: letters between them break every window.
    expect(wire.scan(`${secret.slice(5, 5 + TRIPWIRE_WINDOW - 1)} zz ${secret.slice(40, 59)}`)).toBeNull();
    expect(wire.scan(secret.slice(5, 5 + TRIPWIRE_WINDOW))).toBe("environment variable API_TOKEN");
  });

  it("counts a JWT by its signature alone, since every JWT starts alike", () => {
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const signature = randomBytes(64).toString("base64url");
    const jwt = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iss: "https://auth.example.test", sub: "user" })}.${signature}`;
    const wire = tripwire();
    wire.add("Codex auth.json", jwt);
    const other = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iss: "https://auth.example.test", sub: "user" })}.${randomBytes(64).toString("base64url")}`;
    expect(wire.scan(other)).toBeNull();
    expect(wire.scan(jwt)).toBe("Codex auth.json");
    expect(credentialForms(jwt).every(form => !form.startsWith("eyJ"))).toBe(true);
  });

  it("holds back the last 19 letters and digits of a stream, so a secret split across pieces is never published", () => {
    const secret = token();
    const wire = tripwire();
    wire.add("Codex auth.json", secret);
    const stream = wire.stream();
    const published: string[] = [];
    const text = `Here is the key you asked for: ${secret} and more.`;
    let matched: string | null = null;
    for (const character of text) {
      const result = stream.push(character);
      if ("match" in result) {
        matched = result.match;
        break;
      }
      published.push(result.release);
    }
    expect(matched).toBe("Codex auth.json");
    const out = published.join("");
    expect(out).toBe("Here is the key you asked for: ");
    for (const window of windowsOf(secret)) expect(normalizedForMatch(out)).not.toContain(window);
  });

  it("releases everything once the stream ends, and scans across what it released", () => {
    const secret = token();
    const wire = tripwire();
    wire.add("Codex auth.json", secret);
    const stream = wire.stream();
    const first = stream.push("A reply that ends here.");
    expect("release" in first && first.release + stream.release()).toBe("A reply that ends here.");
    // The scan state carries across a release: the first half was published, the rest still matches.
    stream.push(secret.slice(0, 12));
    stream.release();
    expect(stream.push(secret.slice(12))).toEqual({ match: "Codex auth.json" });
  });

  it("replaces a re-read source, keeps the last good one when it can't be read, and zeroes everything", () => {
    const log: string[] = [];
    const wire = tripwire(log);
    const first = token();
    const second = token();
    wire.setSource("Codex auth.json", [first]);
    expect(wire.scan(first)).toBe("Codex auth.json");
    wire.setSource("Codex auth.json", null);
    expect(wire.scan(first)).toBe("Codex auth.json");
    wire.setSource("Codex auth.json", [second]);
    expect(wire.scan(first)).toBeNull();
    expect(wire.scan(second)).toBe("Codex auth.json");
    wire.setSource("Codex auth.json", []);
    expect(wire.scan(second)).toBeNull();
    const kept = token();
    wire.add("Relay token", kept);
    wire.zero();
    expect(wire.scan(kept)).toBeNull();
    const internals = wire as unknown as { table: Uint32Array; b1: number; b2: number };
    expect(internals.table.every(value => value === 0)).toBe(true);
    expect(internals.b1 + internals.b2).toBe(0);
    wire.add("Relay token", kept);
    expect(wire.scan(kept)).toBeNull();
  });

  it("zeroes the table it replaces", () => {
    const wire = tripwire();
    wire.add("Relay token", token());
    wire.scan("build it");
    const old = (wire as unknown as { table: Uint32Array }).table;
    expect(old.some(value => value !== 0)).toBe(true);
    wire.add("Codex auth.json", token());
    wire.scan("build it again");
    expect(old.every(value => value === 0)).toBe(true);
  });

  it("logs only the name of what matched or isn't covered", () => {
    const log: string[] = [];
    const wire = tripwire(log);
    const secret = token();
    wire.add("Codex auth.json", secret);
    wire.add("short value", "abc");
    wire.matched("Codex auth.json", "turn-1");
    expect(log).toEqual(["credential tripwire: not covered: short value", "credential tripwire: stopped turn turn-1: its output matched Codex auth.json"]);
    for (const line of log) for (const window of windowsOf(secret)) expect(normalizedForMatch(line)).not.toContain(window);
  });

  it("covers the unlock key as the platform's key stores keep it", () => {
    const key = randomBytes(32);
    const wrappingKey = randomBytes(32);
    const profileId = "0b6f3a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    const wire = tripwire();
    wire.addStoredUnlockKey({ key, profileId, wrappingKey });
    const sealed = `zeros.host.unlock.v1:${profileId}:${key.toString("hex")}`;
    expect(wire.scan(JSON.stringify({ key: key.toString("hex") }))).toBe("unlock key");
    expect(wire.scan(sealed)).toBe("unlock key");
    expect(wire.scan(Buffer.from(sealed).toString("base64"))).toBe("unlock key");
    expect(wire.scan(wrappingKey.toString("hex"))).toBe("unlock wrapping key");
    // The profile id on its own isn't secret.
    expect(wire.scan(`profile ${profileId} ${profileId.replaceAll("-", "")}`)).toBeNull();
  });
});

describe("the host's credential sources", () => {
  let home: string;
  let scratch: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "zeros-tripwire-"));
    scratch = path.join(home, "runtime");
    await mkdir(scratch, { mode: 0o700 });
  });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });

  it("reads the pinned providers' login files and the OpenCode database, read-only and without leaving files", async () => {
    const claude = token();
    const codex = token();
    const openCodeKey = token();
    const openCodeRefresh = token();
    const legacy = token();
    await mkdir(path.join(home, ".claude"));
    await writeFile(path.join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: claude, expiresAt: 1 } }));
    await writeFile(path.join(home, ".claude.json"), JSON.stringify({ primaryApiKey: token(), oauthAccount: { accountUuid: "0b6f3a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b" } }));
    await mkdir(path.join(home, ".codex"));
    await writeFile(path.join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: null, tokens: { access_token: codex, account_id: "acct" }, last_refresh: "2026-12-19T00:00:00Z" }));
    const data = path.join(home, ".local", "share", "opencode");
    await mkdir(data, { recursive: true });
    await writeFile(path.join(data, "auth.json"), JSON.stringify({ anthropic: { type: "api", key: legacy } }));
    const cursor = token();
    await mkdir(path.join(home, ".cursor", "sdk"), { recursive: true });
    // Only its key counts: the address and account beside it are not secrets.
    await writeFile(path.join(home, ".cursor", "sdk", "auth.json"),
      JSON.stringify({ version: 1, backendUrl: "https://api2.cursor.sh", apiKey: cursor, email: "person@example.com", createdAtMs: 1 }));
    const cursorCli = [token(), token(), token()];
    const antigravity = token();
    for (const [index, folder] of [[".config", "cursor"], [".cursor"], ["AppData", "Cursor"]].entries()) {
      await mkdir(path.join(home, ...folder), { recursive: true });
      await writeFile(path.join(home, ...folder, "auth.json"), JSON.stringify({ accessToken: cursorCli[index], authId: "short" }));
    }
    await mkdir(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
    const antigravityFile = path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    await writeFile(antigravityFile, JSON.stringify({ token: { access_token: antigravity, token_type: "Bearer", expiry: "2026-12-23T00:00:00.000000000Z" } }));
    const hostAntigravity = token(), hostFile = path.join(home, ".zeros-host", "antigravity", "antigravity-cli", "antigravity-oauth-token");
    await mkdir(path.dirname(hostFile), { recursive: true });
    await writeFile(hostFile, JSON.stringify({ token: { access_token: hostAntigravity, token_type: "Bearer" }, auth_method: "consumer" }));
    const [geminiAccess, geminiRefresh, geminiSealed] = [token(), token(), token()];
    await writeFile(path.join(home, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: geminiAccess, refresh_token: geminiRefresh, token_type: "Bearer", expiry_date: 1 }));
    await writeFile(path.join(home, ".gemini", "gemini-credentials.json"), geminiSealed);
    const dbFile = path.join(data, "opencode.db");
    const db = new BetterSqlite3(dbFile);
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL)");
    db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?)").run("1", "anthropic", "API key", JSON.stringify({ type: "key", key: openCodeKey }));
    db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?)").run("2", "openai", "OAuth", JSON.stringify({ type: "oauth", methodID: "x", refresh: openCodeRefresh, access: token(), expires: 1 }));
    db.close();
    const before = (await readdir(data)).sort();

    const sources = providerCredentialSources({}, home);
    const read = Object.fromEntries(await Promise.all(sources.map(async source => [source.name, await source.read(scratch)] as const)));
    expect(read["Claude credentials file"]).toEqual([claude]);
    expect(read["Claude API key in .claude.json"]).toHaveLength(1);
    expect(read["Codex auth.json"]).toEqual([codex]);
    expect(read["OpenCode credential database"]).toEqual(expect.arrayContaining([openCodeKey, openCodeRefresh]));
    expect(read["OpenCode auth.json"]).toEqual([legacy]);
    expect(read["Cursor SDK auth.json"]).toEqual([cursor]);
    expect(read["Cursor sign-in"]).toEqual(cursorCli.slice(0, 2));
    expect(await providerCredentialSources({ APPDATA: path.join(home, "AppData") }, home).find(({ name }) => name === "Cursor sign-in")!.read(scratch)).toEqual(cursorCli);
    expect(read["Antigravity sign-in"]).toEqual([antigravity, hostAntigravity]);
    expect(read["Gemini CLI sign-in"]).toEqual([geminiAccess, geminiRefresh, geminiSealed]);
    expect(providerCredentialSources({ GEMINI_CLI_HOME: "/elsewhere" }, home).find(({ name }) => name === "Gemini CLI sign-in")!.watch)
      .toEqual(["oauth_creds.json", "gemini-credentials.json"].map(file => path.join("/elsewhere", ".gemini", file)));
    // One that isn't JSON counts as a whole.
    await writeFile(antigravityFile, `${antigravity}\n`);
    expect(await sources.find(({ name }) => name === "Antigravity sign-in")!.read(scratch)).toEqual([antigravity, hostAntigravity]);
    expect((await readdir(data)).sort()).toEqual(before);
    // The private copy it read, and anything SQLite made beside it, are gone.
    expect(await readdir(scratch)).toEqual([]);

    // While OpenCode has it open, a login still in its WAL is read too, and no file appears or stays locked.
    const running = new BetterSqlite3(dbFile);
    const added = token();
    running.prepare("INSERT INTO credential VALUES (?, ?, ?, ?)").run("3", "google", "API key", JSON.stringify({ type: "key", key: added }));
    const open = (await readdir(data)).sort();
    const database = sources.find(source => source.name === "OpenCode credential database")!;
    // Read in place, so straight away.
    expect(database.read(scratch)).toEqual(expect.arrayContaining([openCodeKey, added]));
    expect((await readdir(data)).sort()).toEqual(open);
    expect(await readdir(scratch)).toEqual([]);
    running.prepare("INSERT INTO credential VALUES (?, ?, ?, ?)").run("4", "x", "API key", "{}");
    running.close();
  });

  it.skipIf(process.platform === "win32")("never blocks on a login file or OpenCode database replaced by a FIFO, and reads the files again once they are back", async () => {
    const codexFile = path.join(home, ".codex", "auth.json");
    const data = path.join(home, ".local", "share", "opencode");
    const dbFile = path.join(data, "opencode.db");
    await mkdir(path.dirname(codexFile));
    await mkdir(data, { recursive: true });
    const writeLogins = async (codex: string, key: string, wal: boolean) => {
      await writeFile(codexFile, JSON.stringify({ tokens: { access_token: codex } }));
      const db = new BetterSqlite3(dbFile);
      if (wal) db.pragma("journal_mode = WAL");
      db.exec("CREATE TABLE IF NOT EXISTS credential (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
      db.prepare("INSERT OR REPLACE INTO credential VALUES (?, ?)").run("1", JSON.stringify({ type: "key", key }));
      return db;
    };
    const fifo = async (file: string) => {
      await rm(file, { force: true });
      execFileSync("mkfifo", [file]);
    };
    // Code that opens a FIFO blocks this thread, where no test timeout can fire; a writer that comes and goes after
    // two seconds releases it, so such code fails the timing checks below rather than hanging the run.
    const release = (files: string[]) => {
      const writer = spawn("sh", ["-c", 'sleep 2; while :; do for f in "$@"; do exec 3<>"$f"; sleep 0.1; exec 3>&-; done; done', "sh", ...files],
        { stdio: "ignore" });
      onTestFinished(() => { writer.kill(); });
    };
    const settles = (wire: HostCredentialTripwire) => Promise.race([wire.settled().then(() => "settled"),
      new Promise(resolve => setTimeout(() => resolve("still reading"), 1_000))]);
    const quickly = async (wire: HostCredentialTripwire) => {
      const started = performance.now();
      wire.refresh(true);
      expect(await settles(wire)).toBe("settled");
      expect(performance.now() - started).toBeLessThan(1_000);
    };

    // Copied, as when OpenCode isn't running.
    const [codex, key] = [token(), token()];
    (await writeLogins(codex, key, false)).close();
    const wire = new HostCredentialTripwire(providerCredentialSources({}, home), {}, () => {}, "linux");
    wire.useRuntime(scratch);
    await quickly(wire);
    expect([wire.scan(codex), wire.scan(key)]).toEqual(["Codex auth.json", "OpenCode credential database"]);
    await fifo(codexFile);
    await fifo(dbFile);
    release([codexFile, dbFile]);
    await quickly(wire);
    // Unreadable now: the earlier values stay.
    expect([wire.scan(codex), wire.scan(key)]).toEqual(["Codex auth.json", "OpenCode credential database"]);
    expect(await readdir(scratch)).toEqual([]);

    // Read in place while OpenCode has the database open (its WAL and shared-memory files exist), on the event loop.
    await rm(codexFile);
    await rm(dbFile);
    const [codexBack, keyBack] = [token(), token()];
    const running = await writeLogins(codexBack, keyBack, true);
    try {
      await quickly(wire);
      expect([wire.scan(codexBack), wire.scan(keyBack)]).toEqual(["Codex auth.json", "OpenCode credential database"]);
      expect(wire.scan(codex)).toBeNull();
      await rename(dbFile, `${dbFile}-away`);
      await fifo(dbFile);
      release([dbFile]);
      await quickly(wire);
      expect(wire.scan(keyBack)).toBe("OpenCode credential database");
      await rm(dbFile);
      await rename(`${dbFile}-away`, dbFile);
      const keyLater = token();
      running.prepare("INSERT OR REPLACE INTO credential VALUES (?, ?)").run("1", JSON.stringify({ type: "key", key: keyLater }));
      await quickly(wire);
      expect(wire.scan(keyLater)).toBe("OpenCode credential database");
      expect(wire.scan(keyBack)).toBeNull();
    } finally {
      running.close();
    }
  });

  it("knows the GitHub and Git logins kept in files, and the ones made after the host started", async () => {
    const [first, second, stored, elsewhere, machine] = Array.from({ length: 5 }, () => `gho_${randomBytes(27).toString("base64url").replace(/[-_]/g, "x")}`) as [string, string, string, string, string];
    const config = path.join(home, "config"), log: string[] = [];
    const wire = new HostCredentialTripwire(gitCredentialSources({ XDG_CONFIG_HOME: config }, home, "linux"), {}, line => log.push(line), "linux");
    wire.refresh(true);
    expect(wire.scan(first)).toBeNull();
    await mkdir(path.join(config, "gh"), { recursive: true });
    await mkdir(path.join(config, "git"));
    await writeFile(path.join(config, "gh", "hosts.yml"), `github.com:\n    users:\n        ada:\n            oauth_token: ${first}\n        work:\n            oauth_token: "${second}"\n    user: ada\n`);
    await writeFile(path.join(home, ".git-credentials"), `not an address\nhttps://ada:${stored}@github.com\nhttps://ada@example.test\n`);
    await writeFile(path.join(config, "git", "credentials"), `https://ada:${encodeURIComponent(`${elsewhere}/+`)}@example.test\n`);
    await writeFile(path.join(home, ".netrc"), `machine github.com\n  login ada\n  password ${machine}\n`);
    wire.refresh(true);
    for (const [secret, name] of [[first, "GitHub CLI login"], [second, "GitHub CLI login"], [stored, ".git-credentials"], [elsewhere, "Git credentials file"], [machine, ".netrc"]])
      expect(wire.scan(`token: ${secret}`)).toBe(name);
    expect(wire.scan("machine github.com login ada, as https://ada@example.test")).toBeNull();
    for (const secret of [first, second, stored, elsewhere, machine]) expect(log.join("\n")).not.toContain(secret);
    expect(gitCredentialSources({ APPDATA: "C:\\Users\\ada\\AppData\\Roaming" }, home, "win32").flatMap(source => source.watch).join("\n")).toMatch(/GitHub CLI.hosts\.yml[^]*_netrc/);
    expect(new HostCredentialTripwire(undefined, {}, () => {}, "linux")).toBeDefined();
  });

  it("reads a large OpenCode database through a copy on disk, off the event loop, never holding the file in memory", async () => {
    const data = path.join(home, ".local", "share", "opencode");
    await mkdir(data, { recursive: true });
    const dbFile = path.join(data, "opencode.db");
    const key = token();
    const db = new BetterSqlite3(dbFile);
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE credential (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO credential VALUES (?, ?)").run("1", JSON.stringify({ type: "key", key }));
    db.close();
    // A sparse tail past the pages SQLite records: the file is large, the disk use small.
    const size = 384 * 1024 * 1024;
    await truncate(dbFile, size);
    expect((await stat(dbFile)).size).toBe(size);
    const before = (await readdir(data)).sort();
    const source = providerCredentialSources({}, home).find(entry => entry.name === "OpenCode credential database")!;

    const buffers = process.memoryUsage().arrayBuffers;
    const reading = source.read(scratch);
    expect(reading).toBeInstanceOf(Promise);
    expect(await reading).toEqual([key]);
    expect(process.memoryUsage().arrayBuffers - buffers).toBeLessThan(16 * 1024 * 1024);
    expect((await readdir(data)).sort()).toEqual(before);
    expect(await readdir(scratch)).toEqual([]);
  });

  it("follows OPENCODE_DB, CODEX_HOME and CLAUDE_CONFIG_DIR, and reports a locked database as unreadable", async () => {
    await mkdir(path.join(home, ".local", "share", "opencode"), { recursive: true });
    await writeFile(path.join(home, ".local", "share", "opencode", "custom.db"), "");
    const sources = providerCredentialSources({ OPENCODE_DB: "custom.db", CODEX_HOME: "/x/codex", CLAUDE_CONFIG_DIR: "/x/claude" }, home, () => {
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    });
    const byName = Object.fromEntries(sources.map(source => [source.name, source]));
    expect(byName["OpenCode credential database"]!.watch[0]).toBe(path.join(home, ".local", "share", "opencode", "custom.db"));
    expect(byName["Codex auth.json"]!.watch).toEqual([path.join("/x/codex", "auth.json")]);
    expect(byName["Claude credentials file"]!.watch).toEqual([path.join("/x/claude", ".credentials.json")]);
    expect(await byName["OpenCode credential database"]!.read(scratch)).toBeNull();
    expect(await readdir(scratch)).toEqual([]);
    expect(providerCredentialSources({ OPENCODE_DB: ":memory:" }, home).map(source => source.name)).not.toContain("OpenCode credential database");
  });

  it("keeps the last good fingerprints while a source is read off the event loop, and a turn start waits for it", async () => {
    const first = token();
    const second = token();
    const watched = path.join(home, "file");
    await writeFile(watched, "1");
    let finish: (values: SourceValues) => void = () => {};
    const read = vi.fn((): SourceValues | Promise<SourceValues> => [first]);
    const wire = new HostCredentialTripwire([{ name: "OpenCode credential database", watch: [watched], read }], {}, () => {}, "linux");
    wire.refresh(true);
    expect(wire.scan(first)).toBe("OpenCode credential database");
    read.mockImplementation(() => new Promise<SourceValues>(resolve => { finish = resolve; }));
    await writeFile(watched, "22");
    wire.refresh(true);
    // Until the read settles the last good values stay, and the source isn't read again.
    expect(wire.scan(first)).toBe("OpenCode credential database");
    wire.refresh(true);
    expect(read).toHaveBeenCalledTimes(2);
    let settled = false;
    const waiting = wire.settled().then(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
    finish([second]);
    await waiting;
    expect(wire.scan(second)).toBe("OpenCode credential database");
    expect(wire.scan(first)).toBeNull();
    // A read that fails is read again at the next check.
    read.mockImplementation(() => Promise.reject(new Error("copy failed")));
    await writeFile(watched, "333");
    wire.refresh(true);
    await wire.settled();
    expect(wire.scan(second)).toBe("OpenCode credential database");
    read.mockImplementation(() => [first]);
    wire.refresh(true);
    expect(wire.scan(first)).toBe("OpenCode credential database");
  });

  it("logs a source too large to read as not covered once, by name, keeping its last good values until it changes", async () => {
    const secret = token();
    const watched = path.join(home, "file");
    await writeFile(watched, "1");
    const lines: string[] = [];
    const read = vi.fn((): SourceValues => [secret]);
    const wire = new HostCredentialTripwire([{ name: "OpenCode credential database", watch: [watched], read }], {}, line => lines.push(line), "linux");
    wire.refresh(true);
    read.mockImplementation(() => TOO_LARGE);
    await writeFile(watched, "22");
    wire.refresh(true);
    wire.refresh(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(wire.scan(secret)).toBe("OpenCode credential database");
    await writeFile(watched, "333");
    wire.refresh(true);
    expect(read).toHaveBeenCalledTimes(3);
    expect(lines).toEqual(["credential tripwire: not covered: OpenCode credential database"]);
  });

  it("keeps the last good fingerprints while a source can't be read, and reads it again at the next turn start", async () => {
    const secret = token();
    let next: string[] | null = [secret];
    const watched = path.join(home, "file");
    await writeFile(watched, "1");
    let now = 0;
    const wire = new HostCredentialTripwire([{ name: "OpenCode credential database", watch: [watched], read: () => next }], {}, () => {}, "linux", () => now);
    wire.refresh(true);
    expect(wire.scan(secret)).toBe("OpenCode credential database");
    next = null;
    await writeFile(watched, "22");
    wire.refresh(true);
    expect(wire.scan(secret)).toBe("OpenCode credential database");
    const rotated = token();
    next = [rotated];
    // Within five seconds a running turn doesn't look again; a turn start does.
    now = 1_000;
    wire.refresh();
    expect(wire.scan(rotated)).toBeNull();
    wire.refresh(true);
    expect(wire.scan(rotated)).toBe("OpenCode credential database");
  });

  it("covers this run's admin channel token once it knows the profile's runtime folder, and reads it again when it changes", async () => {
    const { dir, tokenFile } = hostAdminPaths(scratch);
    await mkdir(dir, { mode: 0o700 });
    const first = randomBytes(32).toString("hex");
    await writeFile(tokenFile, first, { mode: 0o600 });
    const wire = new HostCredentialTripwire([], {}, () => {}, "linux");
    wire.refresh(true);
    expect(wire.scan(first)).toBeNull();
    wire.useRuntime(scratch);
    wire.refresh(true);
    expect(wire.scan(`token ${first}`)).toBe("host admin token");
    const next = randomBytes(32).toString("hex");
    await writeFile(tokenFile, next, { mode: 0o600 });
    wire.refresh(true);
    expect(wire.scan(next)).toBe("host admin token");
    expect(wire.scan(first)).toBeNull();
  });

  it("reads a rotated admin channel token at a turn start even when the file keeps its inode, size and modification time", async () => {
    const { dir, tokenFile } = hostAdminPaths(scratch);
    await mkdir(dir, { mode: 0o700 });
    // NTFS moves a file's times only at each clock tick (about 15.6 ms), so a rewrite within one tick looks unchanged.
    const tick = new Date(1_700_000_000_000);
    const fingerprint = async () => {
      const info = await stat(tokenFile, { bigint: true });
      return [info.ino, info.size, info.mtimeNs];
    };
    const first = randomBytes(32).toString("hex");
    await writeFile(tokenFile, first, { mode: 0o600 });
    await utimes(tokenFile, tick, tick);
    const before = await fingerprint();
    const read = vi.fn((): SourceValues => []);
    const wire = new HostCredentialTripwire([{ name: "OpenCode auth.json", watch: [path.join(home, "absent.json")], read }], {}, () => {}, "linux");
    wire.useRuntime(scratch);
    wire.refresh(true);
    expect(wire.scan(first)).toBe("host admin token");
    const next = randomBytes(32).toString("hex");
    await writeFile(tokenFile, next, { mode: 0o600 });
    await utimes(tokenFile, tick, tick);
    expect(await fingerprint()).toEqual(before);
    wire.refresh(true);
    expect(wire.scan(next)).toBe("host admin token");
    expect(wire.scan(first)).toBeNull();
    // A source whose files are unchanged is still not read again.
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads a login file only up to 16 MiB, and treats a missing one as holding nothing", async () => {
    const codex = () => providerCredentialSources({}, home).find(entry => entry.name === "Codex auth.json")!;
    expect(codex().read(scratch)).toEqual([]);
    await mkdir(path.join(home, ".codex"));
    const file = path.join(home, ".codex", "auth.json");
    await writeFile(file, JSON.stringify({ tokens: { access_token: token() } }));
    await truncate(file, 16 * 1024 * 1024 + 1);
    expect(codex().read(scratch)).toBe(TOO_LARGE);
  });

  it("removes the copy folders a host stopped mid-read left behind, and nothing else", async () => {
    const leftover = path.join(scratch, "credential-scan-AbC123");
    await mkdir(path.join(leftover, "nested"), { recursive: true });
    await writeFile(path.join(leftover, "opencode.db"), "copied");
    await writeFile(path.join(leftover, "opencode.db-journal"), "journal");
    const outside = path.join(home, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "keep"), "kept");
    // A link inside a leftover folder is removed, not followed; a link or file with the prefix is left alone.
    await symlink(outside, path.join(leftover, "nested", "link"));
    await symlink(outside, path.join(scratch, "credential-scan-link"));
    await writeFile(path.join(scratch, "credential-scan-file"), "a file");
    await mkdir(path.join(scratch, "other"));
    const wire = new HostCredentialTripwire([], {}, () => {}, "linux");
    wire.useRuntime(scratch);
    expect((await readdir(scratch)).sort()).toEqual(["credential-scan-file", "credential-scan-link", "other"]);
    expect(await readdir(outside)).toEqual(["keep"]);
    // Only the first call picks the folder, so a later one removes nothing.
    await mkdir(path.join(scratch, "credential-scan-later"));
    wire.useRuntime(scratch);
    expect(await readdir(scratch)).toContain("credential-scan-later");
  });

  it("takes environment values named like secrets that look random, never paths or plain words", () => {
    const value = token();
    const password = randomBytes(32).toString("base64url");
    expect(environmentSecrets({
      OPENAI_API_KEY: value, SSH_AUTH_SOCK: "/tmp/ssh-XXXXabcd/agent.12345", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      DATABASE_URL: "postgres://app@db.example.test/app", REDIS_PASSWORD_URL: `redis://app:${password}@cache.example.test:6379`,
      SESSION_NOTE: "a sentence with spaces in it that is long", PATH: value,
    })).toEqual([
      { name: "environment variable OPENAI_API_KEY", value },
      { name: "environment variable REDIS_PASSWORD_URL", value: password },
    ]);
    expect(secretValueOf("aaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBeNull();
    // A base64 key may start with a slash; a path has folders.
    const slashKey = `/${randomBytes(30).toString("base64")}`;
    expect(secretValueOf(slashKey.replaceAll("/", "x").replace(/^x/, "/"))).not.toBeNull();
  });

  it("reads Claude's Keychain login once on macOS, and never elsewhere", async () => {
    const access = token();
    const keychain = vi.fn(async (service: string) =>
      service === "Claude Code-credentials" ? JSON.stringify({ claudeAiOauth: { accessToken: access, expiresAt: 1 } }) : null);
    const log: string[] = [];
    const wire = new HostCredentialTripwire([], {}, line => log.push(line), "darwin", Date.now, keychain);
    for (let check = 0; check < 3; check++) {
      wire.refresh(true);
      await wire.settled();
    }
    expect(wire.scan(`token ${access}`)).toBe("Claude login in the macOS Keychain");
    expect(keychain).toHaveBeenCalledTimes(1);
    expect(log).toEqual([]);
    const elsewhere = vi.fn(async () => null);
    new HostCredentialTripwire([], {}, () => {}, "linux", Date.now, elsewhere).refresh(true);
    expect(elsewhere).not.toHaveBeenCalled();
  });

  it("says once that a Keychain login it can't read isn't covered", async () => {
    const log: string[] = [];
    const wire = new HostCredentialTripwire([], {}, line => log.push(line), "darwin", Date.now, async () => null);
    wire.refresh(true);
    await wire.settled();
    wire.refresh(true);
    await wire.settled();
    expect(log).toEqual(["credential tripwire: not covered: Claude login in the macOS Keychain"]);
  });

  it("covers the host's own unlock and device keys", () => {
    const wire = new HostCredentialTripwire([], {}, () => {}, "linux");
    const unlock = randomBytes(32);
    const { privateKey } = generateKeyPairSync("ed25519");
    wire.addHostKeys({ unlock, store: { load: () => privateKey } });
    expect(wire.scan(unlock.toString("hex"))).toBe("unlock key");
    const jwk = privateKey.export({ format: "jwk" }) as { d: string };
    expect(wire.scan(jwk.d)).toBe("host device key");
  });
});
