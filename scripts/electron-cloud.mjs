#!/usr/bin/env node
// pnpm electron:cloud (also electron:dev) — this branch's cloud stack on one
// machine, headless: an isolated PostgreSQL with this branch's migrations, this
// branch's control plane, the auth web facade and a named Cloudflare tunnel
// that Boat VMs reach. No desktop app opens; agents drive it with gate0, and
// `pnpm electron:alpha` or `pnpm alpha:probe` cover deployed Alpha. Nothing is
// created in Railway or PlanetScale.
//
//   pnpm electron:cloud                      start the stack (--headless is accepted and implied)
//   pnpm electron:cloud --seed               seed a running stack's test organization
//   pnpm electron:cloud --stop | --doctor
//   pnpm electron:cloud --reset [--yes]      delete this checkout's VMs and data
//   pnpm electron:dev --env <slot>/<lease> [--instances N] [--fixture a[,b...]]
//                                            open N (1-4) Dev desktops against one
//                                            Zeros Dev preview; no local stack starts.
//                                            --fixture opens each copy signed in as
//                                            that fixture once its challenge is registered
//
// Startup resolves/builds the runtime by this checkout's worker source hash.
// --runtime and ZEROS_CLOUD_V2_RUNTIME_SHA256 remain explicit overrides.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_PREVIEW_INSTANCES, parsePreviewFixtures, parsePreviewTarget } from "./dev-preview-profile.mjs";

const MODES = { "--stop": "stop", "--doctor": "doctor", "--seed": "seed", "--reset": "archive" };
const SHA256 = /^[0-9a-f]{64}$/;

/** `--env` selects a hosted preview instead of this checkout's stack, so it
 * combines with nothing but --instances and --fixture. */
function previewCommand(argv) {
  let target, instances, fixtures;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--env" && target === undefined) { target = parsePreviewTarget(argv[++index]).value; continue; }
    if (arg === "--instances" && instances === undefined) {
      instances = argv[++index] ?? "";
      if (!new RegExp(`^[1-${MAX_PREVIEW_INSTANCES}]$`).test(instances)) throw new Error(`--instances needs a count from 1 to ${MAX_PREVIEW_INSTANCES}`);
      continue;
    }
    if (arg === "--fixture" && fixtures === undefined) { fixtures = argv[++index] ?? ""; continue; }
    throw new Error(`Unknown electron:dev --env option ${arg}`);
  }
  const args = [target, "--instances", instances ?? "1"];
  if (fixtures !== undefined) {
    parsePreviewFixtures(fixtures, Number(instances ?? "1"), parsePreviewTarget(target));
    args.push("--fixture", fixtures);
  }
  return { action: "preview", args, runtime: undefined };
}

/** Pure flag parsing; `defaultRuntime` is for tests and callers that pin one. */
export function electronCloudCommand(argv, env = process.env, defaultRuntime = undefined) {
  if (argv.includes("--env")) return previewCommand(argv);
  if (argv.includes("--instances")) throw new Error("--instances needs --env <slot>/<lease>");
  const modes = argv.filter(arg => Object.hasOwn(MODES, arg));
  if (modes.length > 1) throw new Error(`Use one of ${Object.keys(MODES).join(", ")}`);
  const action = modes.length ? MODES[modes[0]] : "start";
  const args = [];
  let runtime = env.ZEROS_CLOUD_V2_RUNTIME_SHA256 || defaultRuntime;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (Object.hasOwn(MODES, arg)) continue;
    if (arg === "--runtime") {
      runtime = argv[++index];
      if (!SHA256.test(runtime ?? "")) throw new Error("--runtime needs the published worker runtime's sha256");
      continue;
    }
    if (arg === "--run-only") { args.push(arg); continue; }
    if (arg === "--headless" && action === "start") continue;
    if (arg === "--yes" && action === "archive") { args.push(arg); continue; }
    throw new Error(`Unknown electron:cloud option ${arg}`);
  }
  if (!["start", "backend"].includes(action)) return { action, args, runtime: undefined };
  if (runtime !== undefined && !SHA256.test(runtime)) throw new Error("Invalid worker runtime override");
  return { action, args, runtime };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let command;
  try { command = electronCloudCommand(process.argv.slice(2)); }
  catch (error) { console.error(`[electron:cloud] ${error.message}`); process.exit(2); }
  const launcher = path.join(path.dirname(fileURLToPath(import.meta.url)), "dev-environment/launcher.mjs");
  const env = { ...process.env, ...(command.runtime ? { ZEROS_CLOUD_V2_RUNTIME_SHA256: command.runtime } : {}) };
  const child = spawn(process.execPath, [launcher, command.action, ...command.args], { stdio: "inherit", env });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.once("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
}
