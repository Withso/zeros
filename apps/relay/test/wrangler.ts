// Disposable R3 proof only. No deployable config and no account credentials.
// The loopback-only wrapper reserves one synthetic owner's room through the
// same Durable Object as the private issuer. The signing key stays in Node.
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { build } from "esbuild";
import { ed25519 } from "@noble/curves/ed25519.js";
import { issueHostTicket, type ReservationResult } from "../src/issuer";
import { encode } from "../src/ticket";

export async function localWrangler(roomId: string, roomKey: string) {
  const dir = mkdtempSync(join(tmpdir(), "zeros-wrangler-"));
  let stop = async () => {};
  const close = async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const issuer = ed25519.keygen();
    const owner = encode(randomBytes(32));
    const token = encode(randomBytes(32));
    await build({
      stdin: {
        resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
        contents: `
          import worker from "./index";
          export {Room,OwnerRooms,Directory} from "./index";
          export default {
            async fetch(req,env,ctx) {
              if (req.method === "POST" && new URL(req.url).pathname === "/_fixture" &&
                  req.headers.get("authorization") === "Bearer ${token}") {
                const [owner, room, key] = await req.json();
                const instance = env.OWNERS.get(env.OWNERS.idFromName(owner));
                return Response.json(await instance.reserve(owner, room, key));
              }
              return worker.fetch(req,env,ctx);
            }
          };
        `,
      },
      bundle: true, format: "esm", platform: "browser", external: ["cloudflare:workers"],
      outfile: join(dir, "src/worker.mjs"),
    });
    const classes = { DIRECTORY: "Directory", ROOMS: "Room", OWNERS: "OwnerRooms" };
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify({
      name: "local-relay-proof", main: "src/worker.mjs", compatibility_date: "2026-10-23",
      vars: { ENABLED: "1", ENVIRONMENT: "dev", TICKET_PUBLIC_KEY: encode(issuer.publicKey) },
      durable_objects: { bindings: Object.entries(classes).map(([name, class_name]) => ({ name, class_name })) },
      migrations: [{ tag: "v1", new_sqlite_classes: Object.values(classes) }],
      ratelimits: [
        { name: "ROOM_LIMIT", namespace_id: "1", simple: { limit: 120, period: 60 } },
        { name: "PASS_LIMIT", namespace_id: "2", simple: { limit: 10, period: 60 } },
      ],
    }));
    const local = await launchLocalWorker(dir);
    const { port } = local;
    stop = local.stop;
    const ticket = await issueHostTicket({
      environment: "dev", currentHost: () => ({ owner, session: "fixture" }),
      async reserve(...args) {
        const response = await fetch("http://127.0.0.1:" + port + "/_fixture", {
          method: "POST", body: JSON.stringify(args), redirect: "error", signal: AbortSignal.timeout(15000),
          headers: { authorization: "Bearer " + token },
        });
        if (!response.ok) throw new Error("fixture reservation failed");
        return await response.json() as ReservationResult;
      },
      sign: bytes => ed25519.sign(bytes, issuer.secretKey),
    }, roomId, roomKey);
    if (ticket.status !== "issued") throw new Error("fixture ticket refused");
    return { close, port: port as number, ticket: ticket.ticket, slot: ticket.slot };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function launchLocalWorker(dir: string) {
  const cli = fileURLToPath(new URL("../../web/node_modules/wrangler/wrangler-dist/cli.js", import.meta.url));
  const child = fork(cli, [
    "dev", "--local", "--ip", "127.0.0.1", "--port", "0", "--inspector-port", "0", "--no-bundle",
    "--persist-to", join(dir, "state"), "--no-show-interactive-dev-session",
  ], {
    cwd: dir, detached: true, silent: true, execArgv: [],
    env: { HOME: dir, PATH: process.env.PATH, WRANGLER_SEND_METRICS: "false", WRANGLER_REGISTRY_PATH: join(dir, "registry"), CI: "1" },
  });
  child.stdout?.resume();
  child.stderr?.resume();
  const exited = once(child, "exit");
  const stop = async () => {
    if (!child.pid || child.exitCode !== null || child.signalCode) return;
    const kill = (signal: NodeJS.Signals) => {
      try { process.kill(-child.pid!, signal); } catch { /* group already exited */ }
    };
    kill("SIGTERM");
    const limit = setTimeout(() => kill("SIGKILL"), 3500);
    try { await exited; } finally { clearTimeout(limit); }
  };
  try {
    const [message] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(20_000) }),
      exited.then(() => { throw new Error("local wrangler did not start"); }),
    ]);
    const { event, ip, port } = JSON.parse(String(message));
    if (event !== "DEV_SERVER_READY" || ip !== "127.0.0.1" || !Number.isInteger(port) || port <= 0 || port > 65535)
      throw new Error("unexpected development endpoint");
    return {port: port as number, stop};
  } catch (error) {
    await stop();
    throw error;
  }
}
