import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import type Database from "better-sqlite3";
import { isSecretEnvName } from "../settings/env-names";
import { CredentialTripwire, secretValueOf, TRIPWIRE_WINDOW } from "./credential-tripwire";

/** A file the host account's provider logins live in, read again whenever it changes. */
export interface CredentialSource {
  name: string;
  /** Files whose change means the source must be read again. */
  watch: string[];
  /** The values it holds; [] when it is gone; null when it can't be read now (the last good fingerprints stay). */
  read(): string[] | null;
}

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_DATABASE_COPY_BYTES = 256 * 1024 * 1024;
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

/** A JSON file's secrets; [] when it doesn't exist, null when it can't be read or parsed now. */
function jsonFileSecrets(path: string, wanted: (key: string) => boolean): string[] | null {
  try {
    if (statSync(path).size > MAX_FILE_BYTES) return null;
    return jsonSecrets(JSON.parse(readFileSync(path, "utf8")), wanted);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
}

const secretNamed = (key: string) => isSecretEnvName(key);
/** OpenCode names its secrets `key`, `access`, `refresh` and `token` (2.4.4, and its older auth.json). */
const openCodeSecret = (key: string) => key === "key" || key === "access" || key === "refresh" || key === "token";

type SqliteSource = string | Buffer;
/** Opens a database read-only: a file that must exist, or a copy held in memory. */
export type ReadOnlySqlite = (source: SqliteSource) => Database.Database;
const readOnlySqlite: ReadOnlySqlite = source => typeof source === "string"
  ? new BetterSqlite3(source, { readonly: true, fileMustExist: true, timeout: 250 })
  : new BetterSqlite3(source, { readonly: true });

const exists = (path: string) => {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * OpenCode 2.4.4 keeps logins in its database's `credential` table, one JSON
 * value per row. While OpenCode has it open (its WAL and shared-memory files
 * exist), it is opened read-only with a short busy timeout and closed straight
 * away: that creates no file and holds no lock OpenCode would wait on.
 * Otherwise every change is in the main file, which is read into memory
 * instead: a read-only open would leave new WAL and shared-memory files
 * beside it.
 */
function openCodeDatabaseSecrets(path: string, open: ReadOnlySqlite): string[] | null {
  if (!exists(path)) return [];
  let db: Database.Database | undefined;
  let copy: Buffer | undefined;
  try {
    if (exists(`${path}-wal`) && exists(`${path}-shm`)) db = open(path);
    else {
      // Read whole only when it changed (OpenCode keeps its sessions there too); one too large to copy keeps the last good values.
      if (statSync(path).size > MAX_DATABASE_COPY_BYTES) return null;
      copy = readFileSync(path);
      // A WAL database copied into memory reads as a rollback-journal one.
      if (copy.length >= 20 && copy[18] === 2 && copy[19] === 2) copy[18] = copy[19] = 1;
      db = open(copy);
    }
    const rows = db.prepare("SELECT value FROM credential").pluck().all() as unknown[];
    return rows.flatMap(value => {
      if (typeof value !== "string") return [];
      try {
        return jsonSecrets(JSON.parse(value), openCodeSecret);
      } catch {
        return value.trim().length >= TRIPWIRE_WINDOW ? [value] : [];
      }
    });
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
    copy?.fill(0);
  }
}

/**
 * Where the host account's Claude, Codex and OpenCode logins live, as the
 * pinned versions read them: Claude Code 2.1.341 (`.credentials.json`, and an
 * API key in `.claude.json`), Codex 0.175.0 (`auth.json`) and OpenCode 2.4.4
 * (its database, and a leftover `auth.json` it would import).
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
  return [
    { name: "Claude credentials file", watch: [join(claudeDir, ".credentials.json")],
      read: () => jsonFileSecrets(join(claudeDir, ".credentials.json"), secretNamed) },
    // That file holds settings and account details too: only its API key counts.
    { name: "Claude API key in .claude.json", watch: [claudeConfig], read: () => jsonFileSecrets(claudeConfig, key => key === "primaryApiKey") },
    { name: "Codex auth.json", watch: [codexAuth], read: () => jsonFileSecrets(codexAuth, secretNamed) },
    ...(openCodeDb ? [{ name: "OpenCode credential database", watch: [openCodeDb, `${openCodeDb}-wal`], read: () => openCodeDatabaseSecrets(openCodeDb, open) }] : []),
    { name: "OpenCode auth.json", watch: [legacy], read: () => jsonFileSecrets(legacy, openCodeSecret) },
  ];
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
 * The tripwire a host's sessions use: the host's own secrets, registered by
 * its launch path, plus the host account's provider logins and environment.
 * Logins are read again at every turn start and, during a turn, when one of
 * their files changes (checked at most every five seconds).
 */
export class HostCredentialTripwire extends CredentialTripwire {
  private readonly stamps = new Map<string, string>();
  private checkedAt = -Infinity;

  constructor(
    private readonly providerSources: CredentialSource[] = providerCredentialSources(),
    env: NodeJS.ProcessEnv = process.env,
    log: (line: string) => void = line => console.error(line),
    platform: NodeJS.Platform = process.platform,
    private readonly now: () => number = Date.now,
  ) {
    super(log);
    for (const { name, value } of environmentSecrets(env)) this.add(name, value);
    // Reading it could show a Keychain dialog someone might allow for good; over SSH it can't ask at all.
    if (platform === "darwin") this.notCovered("Claude login in the macOS Keychain");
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

  /** Reads every login source that changed since it was last read. `force` checks now rather than at most every five seconds. */
  override refresh(force = false): void {
    const now = this.now();
    if (!force && now - this.checkedAt < CREDENTIAL_RECHECK_MS) return;
    this.checkedAt = now;
    for (const source of this.providerSources) {
      const current = source.watch.map(stamp).join("|");
      if (this.stamps.get(source.name) === current) continue;
      const values = source.read();
      // Unreadable now: the last good fingerprints stay, and the next check reads it again.
      if (values === null) {
        this.stamps.delete(source.name);
        continue;
      }
      this.stamps.set(source.name, current);
      if (!values.length) this.notCovered(source.name);
      this.setSource(source.name, values);
    }
  }
}
