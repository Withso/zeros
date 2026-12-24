import { createPrivateDirectory } from "../env/private-directory";
import { execFile } from "node:child_process";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeSync } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import type Database from "better-sqlite3";
import { isSecretEnvName } from "../settings/env-names";
import { antigravityHostTokenFile } from "../agents/adapters/antigravity/host";
import { hostAdminPaths } from "./admin-channel";
import { antigravityHostFolder } from "./agent-settings";
import { CredentialTripwire, secretValueOf, TRIPWIRE_WINDOW } from "./credential-tripwire";
import { SECURITY_PATH } from "./platform-secrets";

/** A file the host account's provider logins live in, read again whenever it changes. */
export interface CredentialSource {
  name: string;
  /** Files whose change means the source must be read again. */
  watch: string[];
  /**
   * The values it holds; [] when it is gone; null when it can't be read now
   * (the last good fingerprints stay); `TOO_LARGE` when it is larger than the
   * host reads (the last good fingerprints stay, and it isn't read again until
   * it changes). A promise when the source reads off the event loop.
   * `scratch` is a private folder a source may copy a file into, removing the
   * copy before it settles.
   */
  read(scratch: string): SourceValues | Promise<SourceValues>;
}

export const TOO_LARGE = "too-large";
export type SourceValues = string[] | null | typeof TOO_LARGE;

const MAX_FILE_BYTES = 16 * 1024 * 1024;
/** The largest database copied to disk for one read. */
const MAX_DATABASE_COPY_BYTES = 1024 * 1024 * 1024;
const MAX_DEPTH = 8;
/** How often a running turn checks its sources for changes, at most. */
export const CREDENTIAL_RECHECK_MS = 5_000;

/** String values under keys `wanted` accepts, anywhere in a JSON document. */
function jsonSecrets(document: unknown, wanted: (key: string) => boolean): string[] {
  const found: string[] = [];
  const walk = (value: unknown, depth: number) => {
    if (depth > MAX_DEPTH || !value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === "string") {
        if (wanted(key) && child.trim().length >= TRIPWIRE_WINDOW) found.push(child);
      } else walk(child, depth + 1);
    }
  };
  walk(document, 0);
  return found;
}

/**
 * A watched file, opened without waiting: anything but a regular file (a FIFO
 * would block the open, a device the reads) is refused as unreadable now.
 * Throws as `openSync` does (ENOENT when absent).
 */
function openRegularFile(path: string): number {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw Object.assign(new Error("Not a regular file."), { code: "EINVAL" });
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * A login file's text, checked and read through one descriptor; `TOO_LARGE`
 * past `MAX_FILE_BYTES`. Throws as `openSync` does (ENOENT when absent).
 */
function smallFileText(path: string): string | typeof TOO_LARGE {
  const fd = openRegularFile(path);
  try {
    if (fstatSync(fd).size > MAX_FILE_BYTES) return TOO_LARGE;
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** A JSON file's secrets; [] when it doesn't exist, null when it can't be read or parsed now. */
function jsonFileSecrets(path: string, wanted: (key: string) => boolean): SourceValues {
  try {
    const text = smallFileText(path);
    return text === TOO_LARGE ? TOO_LARGE : jsonSecrets(JSON.parse(text), wanted);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
}

const secretNamed = (key: string) => isSecretEnvName(key);

/** The secrets of a login kept as JSON, or its whole text when it isn't JSON. */
function loginSecrets(text: string): string[] {
  try {
    return jsonSecrets(JSON.parse(text), secretNamed);
  } catch {
    return text.length >= TRIPWIRE_WINDOW ? [text] : [];
  }
}

/** OpenCode names its secrets `key`, `access`, `refresh` and `token` (2.4.4, and its older auth.json). */
const openCodeSecret = (key: string) => key === "key" || key === "access" || key === "refresh" || key === "token";

/** Opens a database file that must exist, read-only, with a short busy timeout. */
export type ReadOnlySqlite = (path: string) => Database.Database;
const readOnlySqlite: ReadOnlySqlite = path => new BetterSqlite3(path, { readonly: true, fileMustExist: true, timeout: 250 });

/** "other" is anything but a regular file, or a file that can't be checked now. */
function fileKind(path: string): "absent" | "file" | "other" {
  try {
    return statSync(path).isFile() ? "file" : "other";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "other";
  }
}

function credentialRows(db: Database.Database): string[] {
  const rows = db.prepare("SELECT value FROM credential").pluck().all() as unknown[];
  return rows.flatMap(value => {
    if (typeof value !== "string") return [];
    try {
      return jsonSecrets(JSON.parse(value), openCodeSecret);
    } catch {
      return value.trim().length >= TRIPWIRE_WINDOW ? [value] : [];
    }
  });
}

/** Marks a copied WAL database as a rollback-journal one, so reading it needs no WAL or shared-memory file. */
function asRollbackJournal(copy: string): void {
  const fd = openSync(copy, "r+");
  try {
    const header = Buffer.alloc(2);
    if (readSync(fd, header, 0, 2, 18) === 2 && header[0] === 2 && header[1] === 2) writeSync(fd, Buffer.from([1, 1]), 0, 2, 18);
  } finally { closeSync(fd); }
}

const SCAN_FOLDER_PREFIX = "credential-scan-";

/**
 * Removes the copy folders a host stopped mid-read left in `scratch`. Only
 * real folders are removed (a link of that name is left alone, and the
 * recursive removal doesn't follow links inside one). The host profile lock
 * means no other running host reads into the same folder.
 */
function removeLeftoverCopies(scratch: string): void {
  let names: string[];
  try {
    names = readdirSync(scratch);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(SCAN_FOLDER_PREFIX)) continue;
    const entry = join(scratch, name);
    try {
      if (lstatSync(entry).isDirectory()) rmSync(entry, { recursive: true, force: true });
    } catch { /* gone already, or the next start tries again */ }
  }
}

/**
 * OpenCode 2.4.4 keeps logins in its database's `credential` table, one JSON
 * value per row. While OpenCode has it open (its WAL and shared-memory files
 * exist), it is opened read-only with a short busy timeout and closed straight
 * away: that creates no file and holds no lock OpenCode would wait on.
 * Otherwise every change is in the main file, and a read-only open would leave
 * new WAL and shared-memory files beside it. That file is copied into a new
 * private folder under `scratch`, off the event loop and by the kernel (a
 * clone where the file system can), rather than through this process's
 * memory; the copy is read and the folder removed with anything SQLite made
 * in it.
 */
function openCodeDatabaseSecrets(path: string, open: ReadOnlySqlite, scratch: string): SourceValues | Promise<SourceValues> {
  const [main, wal, shm] = [path, `${path}-wal`, `${path}-shm`].map(fileKind);
  if (main === "absent") return [];
  // SQLite and copyFile open these by name, and would wait on a FIFO for good: on the event loop, or holding a
  // threadpool thread with the read never settling.
  if (main === "other" || wal === "other" || shm === "other") return null;
  if (wal === "file" && shm === "file") {
    let db: Database.Database | undefined;
    try {
      db = open(path);
      return credentialRows(db);
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch { /* already closed */ }
    }
  }
  try {
    // Copied only when it changed (OpenCode keeps its sessions there too).
    if (statSync(path).size > MAX_DATABASE_COPY_BYTES) return TOO_LARGE;
  } catch {
    return null;
  }
  return copiedDatabaseSecrets(path, open, scratch);
}

async function copiedDatabaseSecrets(path: string, open: ReadOnlySqlite, scratch: string): Promise<SourceValues> {
  let db: Database.Database | undefined;
  let folder: string | undefined;
  try {
    folder = mkdtempSync(join(scratch, SCAN_FOLDER_PREFIX));
    const copy = join(folder, "opencode.db");
    // The folder is private (0700) and new; the copy is made exclusively, then readable by this account only.
    await copyFile(path, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    chmodSync(copy, 0o600);
    asRollbackJournal(copy);
    db = open(copy);
    return credentialRows(db);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
    if (folder) await rm(folder, { recursive: true, force: true });
  }
}

/**
 * Where the host account's provider logins live, as the pinned versions read
 * them: Claude Code 2.1.341 (`.credentials.json`, and an API key in
 * `.claude.json`), Codex 0.175.0 (`auth.json`), OpenCode 2.4.4 (its database,
 * and a leftover `auth.json` it would import), Cursor, Antigravity 1.5.23 and
 * the Gemini CLI 0.74.1 (`oauth_creds.json`, or its encrypted file).
 */
export function providerCredentialSources(
  env: NodeJS.ProcessEnv = process.env, home: string = homedir(), open: ReadOnlySqlite = readOnlySqlite,
): CredentialSource[] {
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const claudeConfig = env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(home, ".claude.json");
  const codexAuth = join(env.CODEX_HOME || join(home, ".codex"), "auth.json");
  const openCodeData = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode");
  const openCodeDb = env.OPENCODE_DB === ":memory:" ? null
    : env.OPENCODE_DB ? (isAbsolute(env.OPENCODE_DB) ? env.OPENCODE_DB : resolve(openCodeData, env.OPENCODE_DB))
    : join(openCodeData, "opencode.db");
  const legacy = join(openCodeData, "auth.json");
  // Where `Cursor.auth.login` saves the key it mints (SDK 1.5.6, on every platform), and the only file it writes.
  const cursorAuth = join(home, ".cursor", "sdk", "auth.json");
  // Where SDK 1.6.1 says Cursor's own command line keeps its sign-in.
  const cursorCli = [join(env.XDG_CONFIG_HOME || join(home, ".config"), "cursor", "auth.json"), join(home, ".cursor", "auth.json"),
    ...(env.APPDATA ? [join(env.APPDATA, "Cursor", "auth.json")] : [])];
  const antigravity = [join(home, ".gemini"), antigravityHostFolder(home)].map(antigravityHostTokenFile);
  const gemini = ["oauth_creds.json", "gemini-credentials.json"].map(file => join(env.GEMINI_CLI_HOME || home, ".gemini", file));
  return [
    { name: "Claude credentials file", watch: [join(claudeDir, ".credentials.json")],
      read: () => jsonFileSecrets(join(claudeDir, ".credentials.json"), secretNamed) },
    // That file holds settings and account details too: only its API key counts.
    { name: "Claude API key in .claude.json", watch: [claudeConfig], read: () => jsonFileSecrets(claudeConfig, key => key === "primaryApiKey") },
    { name: "Codex auth.json", watch: [codexAuth], read: () => jsonFileSecrets(codexAuth, secretNamed) },
    ...(openCodeDb ? [{ name: "OpenCode credential database", watch: [openCodeDb, `${openCodeDb}-wal`], read: (scratch: string) => openCodeDatabaseSecrets(openCodeDb, open, scratch) }] : []),
    { name: "OpenCode auth.json", watch: [legacy], read: () => jsonFileSecrets(legacy, openCodeSecret) },
    { name: "Cursor SDK auth.json", watch: [cursorAuth], read: () => jsonFileSecrets(cursorAuth, key => key === "apiKey") },
    { name: "Cursor sign-in", watch: cursorCli, read: () => everySecret(cursorCli.map(file => jsonFileSecrets(file, secretNamed))) },
    { name: "Antigravity sign-in", watch: antigravity, read: () => everySecret(antigravity.map(file => textFileSecrets(file, text => loginSecrets(text.trim())))) },
    { name: "Gemini CLI sign-in", watch: gemini, read: () => everySecret(gemini.map(file => textFileSecrets(file, text => loginSecrets(text.trim())))) },
  ];
}

/** What several files hold together: none of it while one can't be read. */
function everySecret(found: SourceValues[]): SourceValues {
  if (found.includes(null)) return null;
  return found.includes(TOO_LARGE) ? TOO_LARGE : found.flatMap(values => values as string[]);
}

/** What `found` picks out of a text file; [] when it doesn't exist, null when it can't be read now. */
function textFileSecrets(path: string, found: (text: string) => string[]): SourceValues {
  try {
    const text = smallFileText(path);
    return text === TOO_LARGE ? TOO_LARGE : found(text).filter(value => value.length >= TRIPWIRE_WINDOW);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
}

const matches = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map(match => match[1]!);
const passwordIn = (address: string) => {
  try { return [decodeURIComponent(new URL(address).password)]; } catch { return []; }
};

/** Where `gh` and Git keep this account's logins in files. One in the system's key store isn't covered. */
export function gitCredentialSources(env: NodeJS.ProcessEnv = process.env, home: string = homedir(), platform: NodeJS.Platform = process.platform): CredentialSource[] {
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  const gh = join(env.GH_CONFIG_DIR || (platform === "win32" && !env.XDG_CONFIG_HOME && env.APPDATA ? join(env.APPDATA, "GitHub CLI") : join(config, "gh")), "hosts.yml");
  const source = (name: string, file: string, found: (text: string) => string[]) => ({ name, watch: [file], read: () => textFileSecrets(file, found) });
  const addresses = (text: string) => text.split(/\r?\n/).flatMap(passwordIn);
  const passwords = (text: string) => matches(text, /(?:^|\s)password\s+"?([^\s"]+)/g);
  return [
    source("GitHub CLI login", gh, text => matches(text, /^\s*oauth_token:\s*["']?([^\s"']+)/gm)),
    source(".git-credentials", join(home, ".git-credentials"), addresses),
    source("Git credentials file", join(config, "git", "credentials"), addresses),
    source(".netrc", join(home, ".netrc"), passwords),
    ...(platform === "win32" ? [source("_netrc", join(home, "_netrc"), passwords)] : []),
  ];
}

/** Claude Code 2.1.341's login item in the macOS login Keychain. */
const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";

/** A login Keychain item's secret, read through `security`; null when there is none or it can't be read. */
export type KeychainRead = (service: string) => Promise<string | null>;

export const readKeychainItem: KeychainRead = service => new Promise(done => {
  execFile(SECURITY_PATH, ["find-generic-password", "-s", service, "-w"],
    { env: { HOME: homedir(), PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout: 30_000, maxBuffer: MAX_FILE_BYTES }, (error, stdout) =>
      done(error ? null : String(stdout).trim()));
});

/**
 * Claude's login in the macOS Keychain, read once. Claude Code writes it
 * through `security`, which reads it back without a prompt; an item that
 * would need one can't be read over SSH, and the tripwire says it isn't
 * covered.
 */
export function claudeKeychainSource(read: KeychainRead = readKeychainItem): CredentialSource {
  return { name: "Claude login in the macOS Keychain", watch: [], read: async () => {
    const text = await read(CLAUDE_KEYCHAIN_SERVICE);
    if (!text) return [];
    return loginSecrets(text);
  } };
}

/** Environment variables named like secrets whose values look random, by name. */
export function environmentSecrets(env: NodeJS.ProcessEnv = process.env): Array<{ name: string; value: string }> {
  return Object.entries(env).flatMap(([name, value]) => {
    const secret = value && isSecretEnvName(name) ? secretValueOf(value) : null;
    return secret ? [{ name: `environment variable ${name}`, value: secret }] : [];
  });
}

function stamp(path: string): string {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.ino}:${info.size}:${info.mtimeNs}`;
  } catch {
    return "absent";
  }
}

/**
 * A file's SHA-256, read in chunks up to `MAX_FILE_BYTES`: "large" past it,
 * "absent" when it doesn't exist, null when it can't be read now.
 */
function contentDigest(path: string): string | null {
  let fd: number;
  try {
    fd = openRegularFile(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : null;
  }
  try {
    if (fstatSync(fd).size > MAX_FILE_BYTES) return "large";
    const hash = createHash("sha256");
    const chunk = Buffer.alloc(64 * 1024);
    let total = 0;
    for (let count; (count = readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
      total += count;
      if (total > MAX_FILE_BYTES) return "large";
      hash.update(chunk.subarray(0, count));
    }
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The contents of a source's files, or null when one can't be read now. */
function digestOf(watch: string[]): string | null {
  const digests = watch.map(contentDigest);
  return digests.includes(null) ? null : digests.join("|");
}

/**
 * The tripwire a host's sessions use: the host's own secrets, registered by
 * its launch path, plus the host account's provider, Git and GitHub logins and environment.
 * Logins are read again at every turn start and, during a turn, when one of
 * their files changes (checked at most every five seconds).
 */
export class HostCredentialTripwire extends CredentialTripwire {
  private readonly stamps = new Map<string, string>();
  /** What each source's files held when it was last read, compared at a forced check. */
  private readonly digests = new Map<string, string>();
  private readonly logins: CredentialSource[];
  private checkedAt = -Infinity;
  private scratch: string | undefined;
  private own: string | undefined;
  /** Sources being read off the event loop; a source isn't read again until its read settles. */
  private readonly reading = new Map<string, Promise<void>>();

  constructor(
    sources: CredentialSource[] = [...providerCredentialSources(), ...gitCredentialSources()],
    env: NodeJS.ProcessEnv = process.env,
    log: (line: string) => void = line => console.error(line),
    platform: NodeJS.Platform = process.platform,
    private readonly now: () => number = Date.now,
    keychain: KeychainRead = readKeychainItem,
  ) {
    super(log);
    this.logins = [...sources, ...(platform === "darwin" ? [claudeKeychainSource(keychain)] : [])];
    for (const { name, value } of environmentSecrets(env)) this.add(name, value);
  }

  /** The unlock key, the invitation key and the host's device key, before the launch path zeroes its copies. */
  addHostKeys(keys: {
    unlock?: Buffer; invitationKey?: Buffer; store?: { load(): { export(options: { format: "der"; type: "pkcs8" }): Buffer } | null };
  }): void {
    if (keys.unlock) this.add("unlock key", keys.unlock);
    if (keys.invitationKey) this.add("invitation key", keys.invitationKey);
    let der: Buffer | undefined;
    try {
      der = keys.store?.load()?.export({ format: "der", type: "pkcs8" });
    } catch {
      // A store that can't be read fails the host's admission on its own.
      this.notCovered("host device key");
    }
    if (der) {
      this.add("host device key", der);
      der.fill(0);
    }
  }

  /**
   * The host profile's runtime folder: where a source copies a file to read
   * it (until set, a private one of its own), and where this run's admin
   * channel token is, which is covered from then on. Copies a stopped host
   * left there are removed first.
   */
  useRuntime(folder: string): void {
    if (this.scratch !== undefined) return;
    removeLeftoverCopies(folder);
    this.scratch = folder;
    const token = hostAdminPaths(folder).tokenFile;
    this.logins.push({ name: "host admin token", watch: [token], read: () => {
      try {
        const text = smallFileText(token);
        return text === TOO_LARGE ? TOO_LARGE : [text.trim()].filter(value => value.length >= TRIPWIRE_WINDOW);
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
      }
    } });
  }

  /** Reads every login source that changed since it was last read. `force` checks now rather than at most every five seconds. */
  override refresh(force = false): void {
    const now = this.now();
    if (!force && now - this.checkedAt < CREDENTIAL_RECHECK_MS) return;
    this.checkedAt = now;
    for (const source of this.logins) {
      if (this.reading.has(source.name)) continue;
      const current = source.watch.map(stamp).join("|");
      const unchanged = this.stamps.get(source.name) === current;
      if (unchanged && !force) continue;
      // NTFS moves a file's times only at each clock tick, so a file rewritten within one keeps its fingerprint; a
      // forced check also compares what the files hold.
      const digest = digestOf(source.watch);
      if (unchanged && digest !== null && this.digests.get(source.name) === digest) continue;
      const values = source.read(this.scratch ?? (this.own ??= createPrivateDirectory("logins-")));
      if (!(values instanceof Promise)) {
        this.apply(source.name, current, digest, values);
        continue;
      }
      // Until it settles, the last good fingerprints stay.
      this.reading.set(source.name, values.then(read => this.apply(source.name, current, digest, read), () => this.apply(source.name, current, digest, null))
        .finally(() => this.reading.delete(source.name)));
    }
  }

  /** Settles once every read in progress has; a turn start waits for it, so it is covered by the logins as they are. */
  async settled(): Promise<void> {
    await Promise.all(this.reading.values());
  }

  private apply(name: string, current: string, digest: string | null, values: SourceValues): void {
    // Unreadable now: the last good fingerprints stay, and the next check reads it again.
    if (values === null) {
      this.stamps.delete(name);
      this.digests.delete(name);
      return;
    }
    this.stamps.set(name, current);
    if (digest === null) this.digests.delete(name);
    else this.digests.set(name, digest);
    // Too large to read: logged once, by name; read again when it changes.
    if (values === TOO_LARGE) this.notCovered(name);
    else {
      if (!values.length) this.notCovered(name);
      this.setSource(name, values);
    }
  }
}
