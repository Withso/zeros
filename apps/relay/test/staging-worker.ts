import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { launchLocalWorker } from "./wrangler";
import { encode, validKey } from "../src/ticket";
import { rehearsal, type Plan, type provision } from "./staging-run";

const classes = {
  DIRECTORY: "Directory",
  ROOMS: "Room",
  OWNERS: "OwnerRooms",
};
// Both entries export these classes, so a Worker can switch between them
// without touching its namespaces.
function worker(plan: Plan) {
  return {
    name,
    main: "src/worker.mjs",
    compatibility_date: "2026-10-23",
    workers_dev: true,
    preview_urls: false,
    observability: { enabled: false },
    logpush: false,
    ...(plan === "free" ? {} : { limits: { cpu_ms: 100 } }),
    durable_objects: {
      code_update_strategy: { mode: "immediate" },
      bindings: Object.entries(classes).map(([name, class_name]) => ({
        name,
        class_name,
      })),
    },
    migrations: [{ tag: "v1", new_sqlite_classes: Object.values(classes) }],
    ratelimits: [
      {
        name: "ROOM_LIMIT",
        namespace_id: "41001",
        simple: { limit: 120, period: 60 },
      },
      {
        name: "PASS_LIMIT",
        namespace_id: "41002",
        simple: { limit: 10, period: 60 },
      },
    ],
  };
}

export const name = "zeros-relay-staging";
export type PublicRun = {
  plan: Plan;
  issuer: { publicKey: Uint8Array };
  operator: { publicKey: Uint8Array };
  until: number;
  participants?: { host: string; controller: string };
};
export function config(keys: PublicRun, enabled: boolean | "drain") {
  const participants = keys.participants;
  if (participants) {
    const all = [
      participants.host,
      participants.controller,
      encode(keys.issuer.publicKey),
      encode(keys.operator.publicKey),
    ];
    if (!all.every(validKey) || new Set(all).size !== all.length)
      throw Error("independent staging keys required");
  }
  return {
    ...worker(keys.plan),
    vars: {
      ...(participants && enabled === true
        ? {
            PROOF_HOST: participants.host,
            PROOF_CONTROLLER: participants.controller,
          }
        : {}),
      ENVIRONMENT: "staging",
      ENABLED: enabled === "drain" ? "drain" : enabled ? "1" : "0",
      RUN_UNTIL: String(keys.until),
      TICKET_PUBLIC_KEY: encode(keys.issuer.publicKey),
      RUN_KEY: encode(keys.operator.publicKey),
    },
  };
}

/** A Dev preview's public issuer keys, served by the ordinary entry until the run's deadline. */
export type AccountRun = {
  plan: Plan;
  issuer: { request: string; ticket: string };
  until: number;
};
export function accountConfig(run: AccountRun, enabled: boolean) {
  const { request, ticket } = run.issuer;
  if (!validKey(request) || !validKey(ticket) || request === ticket)
    throw Error("independent issuer keys required");
  return {
    ...worker(run.plan),
    vars: {
      ENVIRONMENT: "staging",
      ENABLED: enabled ? "1" : "0",
      RUN_UNTIL: String(run.until),
      TICKET_PUBLIC_KEY: ticket,
      ISSUER_KEY: request,
    },
  };
}
export function accountBundle(run: AccountRun) {
  accountConfig(run, false);
  return packaged("../src/index.ts", (active: boolean) =>
    accountConfig(run, active),
  );
}

async function packaged<Mode extends boolean | "drain">(
  entry: string,
  settings: (mode: Mode) => object,
) {
  const dir = mkdtempSync(join(tmpdir(), "relay-run-"));
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  const enable = (mode: Mode) =>
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify(settings(mode)));
  try {
    await build({
      entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
      bundle: true,
      format: "esm",
      platform: "browser",
      external: ["cloudflare:workers"],
      outfile: join(dir, "src/worker.mjs"),
    });
    enable(false as Mode);
    return { dir, enable, dispose };
  } catch (e) {
    dispose();
    throw e;
  }
}
export function bundle(keys: PublicRun) {
  return packaged("../src/staging.ts", (mode: boolean | "drain") =>
    config(keys, mode),
  );
}
export async function startStage(
  keys: ReturnType<typeof provision>,
  mode: true | "drain" = true,
) {
  const b = await bundle(keys);
  try {
    b.enable(mode);
    const { port, stop } = await launchLocalWorker(b.dir);
    const origin = "http://127.0.0.1:" + port;
    try {
      await rehearsal(origin, keys).ready(mode === "drain" ? "drain" : "1");
    } catch (e) {
      await stop();
      throw e;
    }
    return {
      origin,
      async close() {
        try {
          await stop();
        } finally {
          b.dispose();
        }
      },
    };
  } catch (e) {
    b.dispose();
    throw e;
  }
}
