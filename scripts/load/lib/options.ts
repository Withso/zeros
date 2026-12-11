// Command line and target database handling for the cloud v2 load harness.
// The database URL is a credential: it is read from LOAD_DATABASE_URL or from
// a private file, handed only to child environments, and never printed,
// logged, written to a report or placed in argv.
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

export type LoadOptions = {
  users: number;
  /** Share of users whose agent is busy (one open workspace each). */
  busyFraction: number;
  /** Stop-then-wake cycles started per minute across all workspaces. */
  wakesPerMinute: number;
  durationMs: number;
  warmupMs: number;
  /** Average turn and gap between turns of a busy agent. */
  turnMs: number;
  turnGapMs: number;
  /** Minutes between a busy workspace's GitHub credential requests (the worker's hold). */
  githubTokenEveryMs: number;
  migrate: boolean;
  /** cgroup v2 directory holding a local Postgres (cpu.stat), for DB CPU per transaction. */
  dbCgroup: string | null;
  out: string;
  /** Inline the CP's per-minute `[database] timing` lines into the report. */
  keepTimingLines: boolean;
  databaseUrlFile: string | null;
  label: string;
  /** Fraction of busy users whose busy chat is on screen (Run 11: one person drove 5 agents, so 0.2). */
  viewing: number;
  /** The control plane's API pool (DATABASE_POOL_MAX, default 6). Only to offset a distant target's round trip. */
  poolMax: number | null;
  /** Hold each chunk this long each way between the control plane and a loopback Postgres (round trip ≈ 2×). */
  dbDelayMs: number;
  phases: PhaseName[];
  /** A non-loopback target must be named as disposable. */
  allowRemote: boolean;
  /** Seed and migrate even though the target holds users the harness did not create. */
  disposableOverride: boolean;
};

export const PHASES = ["empty", "idle", "wake", "busy"] as const;
export type PhaseName = typeof PHASES[number];

const DEFAULTS: LoadOptions = {
  users: 10, busyFraction: 0.5, wakesPerMinute: 0, durationMs: 10 * 60_000, warmupMs: 2 * 60_000,
  turnMs: 4 * 60_000, turnGapMs: 60_000, githubTokenEveryMs: 15 * 60_000, migrate: false, dbCgroup: null,
  out: "cloud-v2-load-report.json", keepTimingLines: false, databaseUrlFile: null, label: "run",
  viewing: 1, poolMax: null, dbDelayMs: 0, phases: [...PHASES], allowRemote: false, disposableOverride: false,
};

export function parseDuration(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(value.trim());
  if (!match) throw new Error(`Invalid duration: ${value}`);
  const scale = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[(match[2] ?? "s") as "ms" | "s" | "m" | "h"];
  return Math.round(Number(match[1]) * scale);
}

export function parseOptions(argv: readonly string[]): LoadOptions {
  const options = { ...DEFAULTS };
  const number = (name: string, raw: string | undefined, min: number, max: number) => {
    const value = Number(raw);
    if (raw === undefined || !Number.isFinite(value) || value < min || value > max) throw new Error(`--${name} must be a number from ${min} to ${max}`);
    return value;
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!, next = () => argv[++index];
    switch (flag) {
      case "--users": options.users = Math.round(number("users", next(), 1, 20_000)); break;
      case "--busy": options.busyFraction = number("busy", next(), 0, 1); break;
      case "--viewing": options.viewing = number("viewing", next(), 0, 1); break;
      case "--db-delay-ms": options.dbDelayMs = number("db-delay-ms", next(), 0, 1_000); break;
      case "--pool-max": options.poolMax = Math.round(number("pool-max", next(), 1, 20)); break;
      case "--wakes-per-min": options.wakesPerMinute = number("wakes-per-min", next(), 0, 600); break;
      case "--duration": options.durationMs = parseDuration(next() ?? ""); break;
      case "--warmup": options.warmupMs = parseDuration(next() ?? ""); break;
      case "--turn": options.turnMs = parseDuration(next() ?? ""); break;
      case "--turn-gap": options.turnGapMs = parseDuration(next() ?? ""); break;
      case "--github-token-every": options.githubTokenEveryMs = parseDuration(next() ?? ""); break;
      case "--migrate": options.migrate = true; break;
      case "--db-cgroup": options.dbCgroup = next() ?? null; break;
      case "--out": options.out = next() ?? options.out; break;
      case "--keep-timing-lines": options.keepTimingLines = true; break;
      case "--database-url-file": options.databaseUrlFile = next() ?? null; break;
      case "--allow-remote": options.allowRemote = true; break;
      case "--i-know-this-db-is-disposable": options.disposableOverride = true; break;
      case "--phases": {
        const phases = (next() ?? "").split(",").map(value => value.trim()).filter(Boolean);
        if (!phases.length || phases.some(phase => !(PHASES as readonly string[]).includes(phase))) throw new Error(`--phases takes a comma list of ${PHASES.join(", ")}`);
        options.phases = phases as PhaseName[];
        break;
      }
      case "--label": options.label = (next() ?? "run").replace(/[^\w.-]/g, "_").slice(0, 64); break;
      default:
        // A credential never belongs in argv; refuse anything that looks like one.
        if (/^postgres(ql)?:\/\//i.test(flag)) throw new Error("Pass the database URL through LOAD_DATABASE_URL or --database-url-file, never argv");
        throw new Error(`Unknown option ${flag.replace(/[^\w-]/g, "?").slice(0, 40)}`);
    }
  }
  if (options.durationMs < 10_000) throw new Error("--duration must be at least 10s");
  if (options.turnMs < 5_000) throw new Error("--turn must be at least 5s");
  if (options.githubTokenEveryMs < 10_000) throw new Error("--github-token-every must be at least 10s");
  return options;
}

/** Reads the target URL. A file must be a regular file private to its owner (0600 or stricter). */
export function readDatabaseUrl(options: Pick<LoadOptions, "databaseUrlFile">, env: NodeJS.ProcessEnv = process.env): string {
  let raw: string | undefined;
  if (options.databaseUrlFile) {
    // Check and read the same open descriptor, so the file cannot be swapped between the two.
    const fd = openSync(options.databaseUrlFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    let text: string;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error("--database-url-file must name a regular file");
      if ((stat.mode & 0o077) !== 0) throw new Error("--database-url-file must not be readable by group or others (chmod 600)");
      if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("--database-url-file must be owned by the current user");
      text = readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
    raw = text.split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith("#"));
    // A bare URL, or one `NAME=value` line (an env file).
    const assignment = raw ? /^(?:export\s+)?[A-Z][A-Z0-9_]*=(.*)$/.exec(raw) : null;
    if (assignment) raw = assignment[1]!.trim().replace(/^['"]|['"]$/g, "");
  } else raw = env.LOAD_DATABASE_URL?.trim();
  if (!raw) throw new Error("Set LOAD_DATABASE_URL or pass --database-url-file <0600 file>");
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("The database URL is not a valid URL"); }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Error("The database URL must be postgres://");
  return raw;
}

/** libpq's `sslrootcert=system` (PlanetScale's copied URL) means the system trust store; node-postgres would open a file
 * named "system", and the control plane refuses the parameter for PlanetScale (database-target.ts). Without it, the
 * driver still verifies with Node's bundled CAs under `sslmode=verify-full`. */
export function driverDatabaseUrl(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  if (url.searchParams.get("sslrootcert") !== "system") return databaseUrl;
  url.searchParams.delete("sslrootcert");
  return url.toString();
}

/** Query parameters node-postgres may read from the URL that cannot change where it connects or as whom. pg copies every
 * other parameter into its config, so `?host=`, `?hostaddr=`, `?port=` or `?database=` would override the URL. */
const SAFE_URL_PARAMETERS = new Set(["sslmode", "sslrootcert", "application_name", "connect_timeout"]);

/** What may be said about a target: its host class and database name, never credentials. Refuses a URL whose effective
 * host could differ from its authority, so the loopback check holds for the seed and observer pools too. */
export function describeTarget(databaseUrl: string): { host: string; loopback: boolean; database: string } {
  const url = new URL(databaseUrl);
  const unsafe = [...url.searchParams.keys()].filter(key => !SAFE_URL_PARAMETERS.has(key));
  if (unsafe.length) throw new Error(`The database URL may only carry ${[...SAFE_URL_PARAMETERS].join(", ")} parameters`);
  if (!url.hostname || url.hostname.includes("%") || url.hostname.includes(",")) throw new Error("The database URL must name one TCP host");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  return { host, loopback, database: decodeURIComponent(url.pathname.replace(/^\//, "")) || "(default)" };
}

/** The seed's users are `load-<run>-<n>@example.test`. A database holding anyone else is not disposable: the seed writes
 * permanent rows and `--migrate` changes its schema. */
export const HARNESS_EMAIL_PATTERN = "load-%@example.test";
export function assertDisposable(foreignUsers: number, override: boolean): void {
  if (foreignUsers > 0 && !override)
    throw new Error(`The target holds ${foreignUsers} user(s) the harness did not create. Use a fresh database, or pass --i-know-this-db-is-disposable`);
}

/** Replaces anything URL- or secret-shaped before a line reaches the console or a report. */
export function redact(line: string): string {
  return line
    .replace(/postgres(ql)?:\/\/[^\s"']+/gi, "postgres://[redacted]")
    .replace(/(authorization)(["'\s:=]+)(?:(?:bearer|basic)\s+)?[^\s"',}]+/gi, "$1$2[redacted]")
    .replace(/(bearer|token|password|secret)(["'\s:=]+)[^\s"',}]+/gi, "$1$2[redacted]")
    .replace(/zw2[a-z]_[A-Za-z0-9_-]{20,}/g, "[redacted-token]");
}
