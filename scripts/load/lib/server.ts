// Starts the real control plane (apps/control-plane/src/index.ts) as one
// `combined` process, as Alpha runs it, with Alpha's documented flags, the
// harness's synthetic identity, Boat and storage settings, and the egress
// guard preloaded. The database URL reaches only this child's environment.
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { redact } from "./options.ts";

/** Alpha's control-plane flags as documented on 2026-12-10 (Run 11 handoff, run10-expectations.md, orchestrator).
 * `inferred` marks values with no record, taken from data or config defaults. */
export const ALPHA_FLAGS: Readonly<Record<string, string>> = {
  CLOUD_V2_RUNTIME_LIVE_UPDATES: "off", CLOUD_V2_GITHUB_TOKEN_HOLD_ENABLED: "true", CLOUD_V2_HISTORY_CADENCE: "conductor",
  CLOUD_V2_HISTORY_TAIL_RANGE: "true", CLOUD_V2_HISTORY_GZIP_ENABLED: "true", CLOUD_V2_SILENT_WORKER_STOP_ENABLED: "true",
  CLOUD_V2_ACCOUNT_STREAM_ENABLED: "true", CLOUD_V2_ACCOUNT_STREAM_LIVE_ENABLED: "true", CLOUD_V2_ACCOUNT_STREAM_RENEW_ENABLED: "true",
  CLOUD_V2_ACCOUNT_STREAM_REAUTH_ENABLED: "true", CLOUD_V2_ACCOUNT_STREAM_TOPICS_ENABLED: "true", CLOUD_V2_ACCOUNT_STREAM_WAKES: "on",
  CLOUD_V2_AUTHORITY_REVISION_CACHE: "on", CLOUD_V2_WORKER_SESSION_CACHE: "on", CLOUD_V2_APP_ACCESS_CACHE: "on",
  CLOUD_V2_DIRECT_READS_ENABLED: "true", CLOUD_V2_DIRECT_TERMINALS_ENABLED: "true", CLOUD_V2_DIRECT_GITHUB_ENABLED: "true",
  CLOUD_V2_DIRECT_GRANT_LIFE_ENABLED: "true", CLOUD_V2_DEVICE_TOPIC_ENABLED: "true", CLOUD_V2_DEVICE_TOPIC_HEARTBEAT: "on",
  CLOUD_V2_DEVICE_TOKEN_HANDOFF: "on", CLOUD_V2_DEVICE_SYNC_HINTS: "on", CLOUD_V2_DEVICE_PRESENCE_LEASE: "on",
  CLOUD_V2_DEVICE_HELD_HEARTBEAT: "on", CLOUD_V2_DEVICE_EVENTS_PUSH: "on", CLOUD_V2_ENVIRONMENT_RELOAD_QUIET_ENABLED: "true",
  CLOUD_V2_CHECKOUT_UPSTREAM_ENABLED: "true", CLOUD_V2_TEAM_DETAIL_ONE_TRANSACTION: "true", CLOUD_V2_TEAM_CHANGE_PARTS: "true",
  CLOUD_V2_DEPLOY_DRAIN_ENABLED: "true", CONTROL_PLANE_DRAIN_SECONDS: "25",
  AUTH_EVENTS_PUSH: "on", AUTH_EVENTS_TOPIC: "on", AUTH_EVENTS_TOPIC_QUIET_RENEWAL: "on", AUTH_SESSION_VERDICTS: "on",
  SECURITY_EVENT_SCOPED_WAKES: "on", WORKER_EVENT_SCHEDULING: "on",
  // inferred: the outbox is live on Alpha (250 rows in 3 days); sign-in verdicts belong to Stage 1.
  CLOUD_V2_PROMPT_OUTBOX_ENABLED: "true", AUTH_SIGN_IN_CACHE: "on",
};
/** Differences from Alpha the harness needs, and why. */
export const HARNESS_ONLY: Readonly<Record<string, string>> = {
  // No shared-base builds: Boat is simulated, and Alpha's base already exists.
  CLOUD_V2_SHARED_BASE_SNAPSHOT: "off",
  // Token keys are served over loopback HTTP, which the config accepts outside production.
  NODE_ENV: "development",
};

/** `timing`: every `[database] timing` line, the per-flow source. `errors`: the latest error lines. Other output is not kept,
 * so a long, large run holds bounded memory. */
export type ServerHandle = { port: number; child: ChildProcess; publicKeys: string[]; timing: string[]; errors: string[]; errorLines: number;
  stop(): Promise<void>; exited: Promise<number | null> };

export const PUBLIC_HOST = "cp.load.test";

/** Sends the control plane's public origin to its loopback listener, as Railway's edge would. */
export function publicToLoopback(url: string, port: number): string {
  return url.replace(/^(https|wss):\/\/cp\.load\.test(?=[/?]|$)/, (_match, scheme: string) => `${scheme === "wss" ? "ws" : "http"}://127.0.0.1:${port}`);
}

export async function startControlPlane(input: { databaseUrl: string; allowedHosts: string[]; harnessUrl: string; routePort: number; jwksUrl: string;
  port: number; flags?: Record<string, string>; onLine?(line: string): void }): Promise<ServerHandle> {
  const signing = generateKeyPairSync("ed25519");
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  // Production requires an https/wss public origin in worker config; the harness maps it back to loopback in its own clients.
  const api = `https://${PUBLIC_HOST}`;
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8", TZ: "UTC",
    DATABASE_URL: input.databaseUrl, DATABASE_MIGRATIONS_ON_BOOT: "false", PORT: String(input.port), HOST: "127.0.0.1",
    CONTROL_PLANE_PROCESS_ROLE: "combined", RAILWAY_ENVIRONMENT_NAME: "alpha",
    APP_ORIGIN: "https://app.example.test", AUTH_ISSUER: "https://identity.example.test/user_management/client_web",
    AUTH_JWKS_URL: input.jwksUrl, AUTH_AUDIENCE: "https://api.example.test", AUTH_WEB_CLIENT_ID: "client_web", AUTH_DESKTOP_CLIENT_ID: "client_desktop",
    WORKOS_API_KEY: "sk_test_synthetic_load_harness", WORKOS_COOKIE_PASSWORD: randomBytes(32).toString("hex"), WORKOS_WEBHOOK_SECRET: randomBytes(16).toString("hex"),
    CLOUD_V2_ENABLED: "true", BOAT_API_KEY: "synthetic-load-harness", CLOUD_V2_API_URL: api, CLOUD_V2_REALTIME_URL: `wss://${PUBLIC_HOST}`,
    CLOUD_V2_RUNTIME_SHA256: "b".repeat(64), CLOUD_V2_RUNTIME_STORE_ENDPOINT: "https://store.example.test", CLOUD_V2_RUNTIME_STORE_BUCKET: "load",
    CLOUD_V2_RUNTIME_STORE_ACCESS_KEY_ID: "load", CLOUD_V2_RUNTIME_STORE_SECRET_ACCESS_KEY: "load",
    CLOUD_V2_WORKER_SIGNING_KEY: signing.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    CLOUD_WORKSPACE_SECRET_KEY_V1: CREDENTIAL_KEY,
    ...ALPHA_FLAGS, ...HARNESS_ONLY, ...input.flags,
    LOAD_HARNESS_URL: input.harnessUrl, LOAD_ROUTE_PORT: String(input.routePort), LOAD_ALLOWED_HOSTS: input.allowedHosts.join(","),
  };
  const child = spawn(process.execPath, ["--import", "tsx", "--import", fileURLToPath(new URL("./egress-guard.mjs", import.meta.url)),
    "apps/control-plane/src/index.ts"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  const timing: string[] = [], errors: string[] = [], tail: string[] = [];
  const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  const handle = handleFor(input.port, child, exited, timing, errors, signing.publicKey.export({ type: "spki", format: "pem" }).toString());
  let ready: () => void;
  const listening = new Promise<void>(resolve => { ready = resolve; });
  for (const stream of [child.stdout!, child.stderr!]) createInterface({ input: stream }).on("line", raw => {
    const line = redact(raw);
    tail.push(line); if (tail.length > 8) tail.shift();
    if (line.includes("[database] timing ")) timing.push(line);
    else if (line.includes("[http] requests ")) { /* Per-minute request counts; their status classes are not errors. */ }
    else if (/\b(ERROR|error|FATAL|unhandled)\b/.test(line)) { handle.errorLines++; errors.push(line.slice(0, 600)); if (errors.length > 40) errors.shift(); }
    if (line.includes("[control-plane] listening on")) ready();
    input.onLine?.(line);
  });
  await Promise.race([listening, exited.then(code => { throw new Error(`control plane exited during start (code ${code}): ${tail.join(" | ")}`); }),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`control plane did not start: ${tail.join(" | ")}`)), 120_000).unref())]);
  return handle;
}

function handleFor(port: number, child: ChildProcess, exited: Promise<number | null>, timing: string[], errors: string[], publicKey: string): ServerHandle {
  return { port, child, timing, errors, errorLines: 0, exited, publicKeys: [publicKey],
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 40_000); timer.unref();
      await exited; clearTimeout(timer);
    } };
}

/** The harness's own credential keyring (not a secret: it encrypts only synthetic fixture credentials). */
export const CREDENTIAL_KEY = Buffer.alloc(32, 41).toString("base64url");
export const CREDENTIAL_KEYS = { currentKeyVersion: 1, keys: { 1: CREDENTIAL_KEY } };
