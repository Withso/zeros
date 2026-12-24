import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  accountBundle,
  bundle,
  name,
  startStage,
  type AccountRun,
} from "./staging-worker";
import {
  checkBudget,
  concurrency,
  provision,
  rehearsal,
  runDuration,
  stagingTarget,
} from "./staging-run";
import { exercise } from "./staging-traffic";
import { rooms } from "../src/staging-proof";

type Access = { account: string; token: string };
const api = "https://api.cloudflare.com/client/v4";
const cli = fileURLToPath(
  new URL(
    "../../web/node_modules/wrangler/wrangler-dist/cli.js",
    import.meta.url,
  ),
);
export function credentials(env: NodeJS.ProcessEnv): Access {
  const account = env.RELAY_STAGING_ACCOUNT_ID,
    token = env.RELAY_STAGING_API_TOKEN;
  if (!account || !/^[0-9a-f]{32}$/.test(account) || !token)
    throw Error("missing staging access");
  return { account, token };
}

function plan(env: NodeJS.ProcessEnv) {
  const value = env.RELAY_STAGING_PLAN ?? "paid";
  if (value !== "paid" && value !== "free") throw Error("invalid plan");
  return value;
}

// Excess paid duration rounds up in million GB-second units. Even one unit
// exceeds this pilot's entire budget. Require a recent operator reading of
// unused included duration, net of other workloads and reporting lag.
export function checkDurationHeadroom(
  env: NodeJS.ProcessEnv,
  now = Date.now(),
) {
  const measured = Date.parse(env.RELAY_STAGING_MEASURED_AT ?? "");
  const remaining = Number(env.RELAY_STAGING_REMAINING_GBS);
  const fleet = rooms + Math.ceil(rooms / 3) + 1;
  // Reserve an additional full window for outstanding I/O. Free has a
  // hard daily quota. Never treat a monthly reading as daily headroom.
  const tier = plan(env);
  const required = (fleet * 0.128 * 2 * runDuration(tier)) / 1000;
  if (
    !Number.isFinite(measured) ||
    measured > now ||
    now - measured > 300_000 ||
    !Number.isSafeInteger(remaining) ||
    (tier === "free" && remaining > 13_000) ||
    remaining < Math.ceil(required)
  )
    throw Error("insufficient or unverified duration headroom");
}
type Settings = {
  bindings?: Array<{ name: string; type: string; text?: string }>;
  tail_consumers?: unknown[];
};
export function checkTarget(settings: Settings) {
  const allowed = new Set([
    "ENVIRONMENT",
    "ENABLED",
    "RUN_UNTIL",
    "RUN_KEY",
    "TICKET_PUBLIC_KEY",
    "ISSUER_KEY",
    "DIRECTORY",
    "ROOMS",
    "OWNERS",
    "ROOM_LIMIT",
    "PASS_LIMIT",
  ]);
  const bindings = settings.bindings;
  if (
    !Array.isArray(bindings) ||
    settings.tail_consumers?.length ||
    bindings.some((b) => !allowed.has(b.name) || b.type === "secret_text")
  )
    throw Error("unexpected bindings");
  if (
    bindings.length &&
    (!bindings.some((b) => b.name === "ENVIRONMENT" && b.text === "staging") ||
      !bindings.some((b) => b.name === "ENABLED" && b.text === "0"))
  )
    throw Error("worker occupied");
}

async function preflight(access: Access) {
  async function get<T>(path: string): Promise<T> {
    const response = await fetch(
      api + "/accounts/" + access.account + "/workers/" + path,
      {
        headers: { authorization: "Bearer " + access.token },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!response.ok) throw Error("preflight failed");
    const body = (await response.json()) as { success: boolean; result: T };
    if (body.success !== true || !body.result) throw Error("preflight failed");
    return body.result;
  }
  // A per-Worker token cannot read the account-wide workers.dev subdomain.
  const worker = await get<{
    name: string;
    subdomain?: { enabled?: boolean; url?: string };
    references?: { domains?: unknown[] };
  }>("workers/" + name);
  const url = worker.subdomain?.url;
  if (
    worker.name !== name ||
    worker.subdomain?.enabled !== true ||
    !url?.startsWith("https://") ||
    worker.references?.domains?.length !== 0
  )
    throw Error("missing isolated endpoint");
  const target = stagingTarget(url);
  const script = "scripts/" + name;
  checkTarget(await get<Settings>(script + "/settings"));
  const routes = await get<unknown[]>(script + "/routes");
  const { schedules } = await get<{ schedules: unknown[] }>(
    script + "/schedules",
  );
  if (
    !Array.isArray(routes) ||
    routes.length ||
    !Array.isArray(schedules) ||
    schedules.length
  )
    throw Error("unexpected traffic source");
  return target;
}

// No local credentials, Wrangler login state, inherited deploy target or
// external telemetry in the generated project. Never forward raw CLI output.
async function deploy(dir: string, access?: Access) {
  const args = [cli, "deploy", "--no-bundle"];
  if (!access) args.push("--dry-run");
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    PATH: process.env.PATH,
    CI: "1",
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_LOG_PATH: join(dir, "private.log"),
  };
  if (access) {
    env.CLOUDFLARE_API_TOKEN = access.token;
    env.CLOUDFLARE_ACCOUNT_ID = access.account;
  }
  try {
    await promisify(execFile)(process.execPath, args, {
      cwd: dir,
      env,
      timeout: 90_000,
      killSignal: "SIGKILL",
    });
  } catch {
    throw Error("deployment failed");
  }
}

// Disable even after an ambiguous publish failure or a failed cleanup.
export async function withDeployment<T>(
  publish: (mode: boolean | "drain") => Promise<void>,
  execute: (drain: () => Promise<void>) => Promise<T>,
) {
  try {
    await publish(true);
    return await execute(() => publish("drain"));
  } finally {
    await publish(false);
  }
}

export async function runStage(
  mode: "--dry-run" | "--live" | "--preflight" | "--local",
  env: NodeJS.ProcessEnv,
) {
  checkBudget(2000, 10000, 32 * 1024 * 1024);
  if (mode === "--local") {
    const keys = provision(plan(env));
    const local = await startStage(keys);
    try {
      return await exercise(rehearsal(local.origin, keys));
    } finally {
      await local.close();
    }
  }
  const access = mode === "--dry-run" ? undefined : credentials(env);
  if (mode === "--live") checkDurationHeadroom(env);
  const origin = access ? await preflight(access) : undefined;
  if (mode === "--preflight") return { ready: true };
  const keys = provision(plan(env));
  const worker = await bundle(keys);
  try {
    worker.enable(true);
    await deploy(worker.dir);
    if (!access || !origin) return { dryRun: true };
    checkDurationHeadroom(env);
    const started = new Date().toISOString();
    return await withDeployment(
      async (mode) => {
        worker.enable(mode);
        await deploy(worker.dir, access);
      },
      async (drain) => {
        const run = rehearsal(origin, keys);
        await run.ready("1");
        const report = await exercise(run, 100, async () => {
          await drain();
          await run.ready("drain");
        });
        return { started, ...report };
      },
    );
  } finally {
    worker.dispose();
  }
}

// An unsigned issuer request has no side effect. It is refused as
// unauthenticated only by an enabled ordinary entry with issuer keys.
export async function accountReady(origin: string, wait = delay) {
  stagingTarget(origin);
  const live = origin.startsWith("https:");
  // Not every edge answers with the new version within a minute.
  const end = performance.now() + (live ? 100000 : 20000);
  let consecutive = 0;
  do {
    const results = await Promise.all(
      Array.from({ length: live ? concurrency : 1 }, async () => {
        const response = await fetch(origin + "/issuer/reserve", {
          method: "POST",
          body: "{}",
          headers: { "Content-Type": "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        }).catch(() => undefined);
        await response?.body?.cancel();
        return response?.status === 401;
      }),
    );
    consecutive = results.every(Boolean) ? consecutive + 1 : 0;
    if (consecutive >= (live ? 3 : 1)) return;
    await wait(live ? 2000 : 200);
  } while (performance.now() < end);
  throw Error("staging version unavailable");
}

/**
 * Serves the ordinary entry with a Dev preview's public issuer keys while
 * `execute` runs, then publishes the disabled configuration even on failure.
 * Rooms expire at the run's deadline.
 */
export async function withAccountStage<T>(
  env: NodeJS.ProcessEnv,
  issuer: { request: string; ticket: string },
  execute: (origin: string, until: number) => Promise<T>,
) {
  const access = credentials(env);
  checkDurationHeadroom(env);
  const origin = await preflight(access);
  const tier = plan(env);
  const run: AccountRun = {
    plan: tier,
    issuer,
    until: Date.now() + runDuration(tier),
  };
  const worker = await accountBundle(run);
  try {
    worker.enable(true);
    await deploy(worker.dir);
    checkDurationHeadroom(env);
    return await withDeployment(
      async (mode) => {
        worker.enable(mode === true);
        await deploy(worker.dir, access);
      },
      async () => {
        await accountReady(origin);
        return execute(origin, run.until);
      },
    );
  } finally {
    worker.dispose();
  }
}
