// Puts up the Relay of Alpha or of Production, or switches it off. Only relay-alpha.yml and relay-production.yml run
// this, started by hand: each has the token of its own Worker, which can change that one and create none. The keys in
// alpha.json and production.json are the public halves of that place's issuer.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { validKey } from "../src/ticket";

export const RELAYS = {
  alpha: { name: "zeros-relay-alpha", title: "Alpha", token: "RELAY_ALPHA_API_TOKEN", limits: ["42001", "42002"], domain: null },
  // A domain of ours, given to its Worker by hand: the token can't. It stays with the Worker, whatever is deployed.
  production: { name: "zeros-relay", title: "Production", token: "RELAY_PRODUCTION_API_TOKEN", limits: ["43001", "43002"], domain: /^https:\/\/[a-z0-9-]+\.zeros\.build$/ },
} as const;
export type Place = keyof typeof RELAYS;
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const classes = { DIRECTORY: "Directory", ROOMS: "Room", OWNERS: "OwnerRooms" };
/** `origin`: the address that the place's app and packages have built in. Alpha's is empty until its Relay is up for the first time. */
export interface Keys {
  issuer: string; ticket: string; origin?: string;
  /** Both halves of the next secret. First they stand here and the Relay has them, then the server signs with it. Ten
   * minutes after the last older one has ended they may take the place of the two above. */
  next?: { issuer: string; ticket: string };
}

export function config(place: Place, { issuer, ticket, next }: Keys, on: boolean, manyDevices = false, manyPasses = false) {
  const { name, title, limits, domain } = RELAYS[place];
  const all = [issuer, ticket, ...next ? [next.issuer, next.ticket] : []];
  if (!all.every(validKey) || new Set(all).size !== all.length) throw new Error(`${place}.json needs both public keys of ${title}'s issuer`);
  return {
    name, main: "worker.mjs", compatibility_date: "2026-10-23", workers_dev: !domain, preview_urls: false,
    observability: { enabled: false }, logpush: false,
    // At once, so a room in use ends its connections with the update. A sleeping one keeps them until the next message, which
    // wakes it with the new setting and ends them too: nothing passes a Relay that is off.
    durable_objects: { code_update_strategy: { mode: "immediate" }, bindings: Object.entries(classes).map(([name, class_name]) => ({ name, class_name })) },
    migrations: [{ tag: "v1", new_sqlite_classes: Object.values(classes) }],
    ratelimits: [
      { name: "ROOM_LIMIT", namespace_id: limits[0], simple: { limit: manyDevices ? 120 : 30, period: 60 } },
      { name: "PASS_LIMIT", namespace_id: limits[1], simple: { limit: 10, period: 60 } },
    ],
    vars: { ENVIRONMENT: place, SLOW_AFTER_DAILY: "0", MANY_PASSES: manyPasses ? "1" : "0", MANY_DEVICES: manyDevices ? "1" : "0", ENABLED: on ? "1" : "0", TICKET_PUBLIC_KEY: ticket, ISSUER_KEY: issuer,
      ...next && { NEXT_TICKET_PUBLIC_KEY: next.ticket, NEXT_ISSUER_KEY: next.issuer } },
  };
}

interface Settings { bindings?: { name: string; type: string; text?: string }[]; tail_consumers?: unknown[] | null }
/** Only the empty Worker made for this, or the Relay that this script put there. */
export function checkTarget(place: Place, { bindings = [], tail_consumers }: Settings) {
  const known = new Set([...Object.keys(classes), "ROOM_LIMIT", "PASS_LIMIT", "ENVIRONMENT", "ENABLED", "SLOW_AFTER_DAILY", "MANY_DEVICES", "MANY_PASSES", "TICKET_PUBLIC_KEY", "ISSUER_KEY", "NEXT_TICKET_PUBLIC_KEY", "NEXT_ISSUER_KEY"]);
  if (tail_consumers?.length || bindings.some(({ name, type }) => !known.has(name) || type === "secret_text") ||
      (bindings.length > 0 && !bindings.some(({ name, text }) => name === "ENVIRONMENT" && text === place)))
    throw new Error(`This Worker is not ${RELAYS[place].title}'s Relay`);
}

export interface Deps { fetch: typeof fetch; deploy(dir: string, env: NodeJS.ProcessEnv): Promise<void>; pause(ms: number): Promise<unknown> }
const wrangler = async (dir: string, env: NodeJS.ProcessEnv) => {
  // Its words can name the account, so none of them reach the public log.
  try { await promisify(execFile)(process.execPath, [here("../../web/node_modules/wrangler/wrangler-dist/cli.js"), "deploy", "--no-bundle"], { cwd: dir, env, timeout: 120_000, killSignal: "SIGKILL" }); }
  catch { throw new Error("Cloudflare did not take the deployment"); }
};

export async function switchRelay(place: Place, on: boolean, keys: Keys, env: NodeJS.ProcessEnv, deps: Deps = { fetch, deploy: wrangler, pause: sleep }): Promise<string> {
  const { name, domain, token: named } = RELAYS[place], token = env[named], settings = config(place, keys, on);
  if (!token) throw new Error(`${named} is missing`);
  if (domain && !domain.test(keys.origin ?? "")) throw new Error(`${place}.json has no address of its Relay yet`);
  const read = async <T>(path: string): Promise<T> => {
    const response = await deps.fetch("https://api.cloudflare.com/client/v4/accounts" + path,
      { headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Cloudflare answered ${response.status}`);
    return ((await response.json()) as { result: T }).result;
  };
  const accounts = await read<{ id: string }[]>("");
  if (accounts.length !== 1) throw new Error("This token must belong to one account");
  const account = accounts[0].id, worker = `/${account}/workers/`;
  let origin = keys.origin ?? "";
  if (!domain) {
    const { subdomain } = await read<{ subdomain?: { enabled?: boolean; url?: string } }>(worker + "workers/" + name);
    origin = new URL(subdomain?.url ?? "https://missing.invalid").origin;
    if (subdomain?.enabled !== true || !new RegExp(`^https://${name}\\.[a-z0-9-]+\\.workers\\.dev$`).test(origin)) throw new Error("This Worker has no workers.dev address");
    if (on && keys.origin && keys.origin !== origin) throw new Error(`${place}.json names another address than this Worker's`);
  }
  checkTarget(place, await read<Settings>(`${worker}scripts/${name}/settings`));
  const dir = mkdtempSync(join(tmpdir(), `relay-${place}-`));
  try {
    await build({ entryPoints: [here("../src/index.ts")], bundle: true, format: "esm", platform: "browser", external: ["cloudflare:workers"], outfile: join(dir, "worker.mjs") });
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify(settings));
    await deps.deploy(dir, { HOME: dir, PATH: env.PATH, CI: "1", WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: join(dir, "private.log"),
      CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // On: it turns away whoever has no pass. Off: it does nothing at all. Fifteen times in a row, since a new version reaches some places later.
  for (let same = 0, tries = 0; same < 15; tries++) {
    if (tries === 200) throw new Error(`The Relay was deployed, but doesn't answer as ${on ? "on" : "off"}`);
    const status = await deps.fetch(origin + "/certificate", { redirect: "manual", signal: AbortSignal.timeout(5_000) }).then(response => response.status, () => 0);
    same = status === (on ? 401 : 503) ? same + 1 : 0;
    await deps.pause(400);
  }
  return origin;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [place, mode] = process.argv.slice(2);
  if (place !== "alpha" && place !== "production" || mode !== "on" && mode !== "off") throw new Error("Usage: relay.ts alpha|production on|off");
  const keys = JSON.parse(readFileSync(here(`./${place}.json`), "utf8")) as Keys;
  console.log(`${RELAYS[place].title}'s Relay is ${mode}: ${await switchRelay(place, mode === "on", keys, process.env)}`);
}
