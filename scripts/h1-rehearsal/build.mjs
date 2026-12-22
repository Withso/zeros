import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, symlinkSync, renameSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
const root = process.cwd();
const { packagingPlan } = await import(join(root, "scripts/electron-builder-run.mjs"));
const plan = await packagingPlan(["--dev-dir", "--env", process.env.TARGET], { ...process.env, ZEROS_CHANNEL: "dev", ZEROS_INTERNAL_RELAY_ORIGIN: process.env.RELAY });
for (const args of plan.commands.slice(0, -1)) {
  const r = spawnSync("pnpm", ["--config.verify-deps-before-run=false", ...args], { cwd: root, env: plan.env, stdio: "inherit" });
  if (r.status) process.exit(r.status);
}
const out = join(root, ".tmp/linux/Zeros Dev"); rmSync(out, { recursive: true, force: true }); mkdirSync(dirname(out), { recursive: true });
cpSync(join(dirname(createRequire(join(root,"package.json")).resolve("electron/package.json")), "dist"), out, { recursive: true });
renameSync(join(out, "electron"), join(out, "zeros-dev"));
const res = join(out, "resources"); rmSync(join(res, "default_app.asar"), { force: true });
const app = join(res, "app"); mkdirSync(app);
for (const n of ["dist", "dist-electron", "package.json"]) cpSync(join(root, n), join(app, n), { recursive: true });
symlinkSync(join(root, "node_modules"), join(app, "node_modules"));
const e = "apps/desktop/src/engine/";
for (const [from, to] of [["binaries/zeros-engine-x86_64-apple-darwin", "zeros-engine"], [e + "pty/pty-host.cjs", "pty-host.cjs"], [e + "git/watch-host.cjs", "watch-host.cjs"], [e + "design/sass-host.cjs", "sass-host.cjs"],
  ["apps/desktop/resources/zeros-design-skill", "zeros-design-skill"], ["apps/desktop/resources/bin", "bin"], ["apps/desktop/resources/zeros-local-cli-skill", "zeros-local-cli-skill"],
  [e + "agents/adapters/cursor-sdk/host/cursor-host.cjs", "cursor-host.cjs"], [e + "agents/containment/host-process-supervisor.mjs", "host-process-supervisor.mjs"], ["binaries/rg", "rg"]])
  if (existsSync(join(root, from))) cpSync(join(root, from), join(res, to), { recursive: true }); else console.log("missing", from);
symlinkSync(join(root, "node_modules/node-pty"), join(res, "node-pty"));
console.log("PACKED", out);
