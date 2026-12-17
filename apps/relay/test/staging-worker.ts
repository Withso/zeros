import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { launchLocalWorker } from "./wrangler";
import { encode, validKey } from "../src/ticket";
import { rehearsal, type Plan, type provision } from "./staging-run";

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
  const classes = {
    DIRECTORY: "Directory",
    ROOMS: "Room",
    OWNERS: "OwnerRooms",
  };
  return {
    name,
    main: "src/worker.mjs",
    compatibility_date: "2026-10-23",
    workers_dev: true,
    preview_urls: false,
    observability: { enabled: false },
    logpush: false,
    ...(keys.plan === "free" ? {} : { limits: { cpu_ms: 100 } }),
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
        simple: { limit: 30, period: 60 },
      },
      {
        name: "PASS_LIMIT",
        namespace_id: "41002",
        simple: { limit: 10, period: 60 },
      },
    ],
  };
}
export async function bundle(keys: PublicRun) {
  const dir = mkdtempSync(join(tmpdir(), "relay-run-"));
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  const enable = (active: boolean | "drain") =>
    writeFileSync(
      join(dir, "wrangler.json"),
      JSON.stringify(config(keys, active)),
    );
  try {
    await build({
      entryPoints: [
        fileURLToPath(new URL("../src/staging.ts", import.meta.url)),
      ],
      bundle: true,
      format: "esm",
      platform: "browser",
      external: ["cloudflare:workers"],
      outfile: join(dir, "src/worker.mjs"),
    });
    enable(false);
    return { dir, enable, dispose };
  } catch (e) {
    dispose();
    throw e;
  }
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
