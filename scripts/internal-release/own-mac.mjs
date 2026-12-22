import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const stages = ["profile", "sign-in", "model", "chat", "confirm", "waiting", "pair", "open", "remote", "local", "kill", "survival", "again", "cleanup", "complete"];

export function observeProof(report) {
  let tail = "", step = "not available";
  const seen = new Set();
  return {
    read(chunk) {
      const lines = (tail + chunk).split(/\r?\n/);
      tail = lines.pop().slice(-128);
      for (const line of lines) {
        const name = /^zeros-own-mac-step ([a-z-]+)$/.exec(line)?.[1];
        if (!stages.includes(name) || seen.has(name)) continue;
        step = name;
        seen.add(name);
        if (name === "confirm") report("Click Allow in the Zeros question on this Mac.");
        if (name === "waiting") report("ready for Relay");
      }
    },
    finish(code) {
      const ok = code === 0 && step === "complete" && seen.size === stages.length;
      return { ok, step, singleWriter: seen.has("complete"), paired: seen.has("open"),
        sentOnce: seen.has("kill"), sameReply: seen.has("kill"), localAfterKill: seen.has("again"), reachableAfterKill: seen.has("cleanup"),
        cleaned: code === 0 && seen.has("complete") };
    },
  };
}

async function run() {
  process.umask(0o077);
  const proof = observeProof(text => process.stderr.write(text + "\n"));
  const assignment = process.env.ZEROS_DEV_SESSION_ASSIGNMENT;
  if (process.platform !== "darwin" || process.arch !== "arm64" || !assignment || !isAbsolute(assignment))
    return proof.finish(1);
  const stat = lstatSync(assignment);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077)) return proof.finish(1);
  const app = resolve(".tmp/dev-desktop/mac-arm64/Zeros Dev.app");
  if (!lstatSync(app).isDirectory()) return proof.finish(1);
  const child = spawn("pnpm", ["exec", "vitest", "run", "--config", "vitest.config.ts",
    "apps/desktop/electron/remote-hosts/__tests__/installed-desktop.test.ts", "-t", "sends once through the installed Mac window"],
  { stdio: ["ignore", "pipe", "pipe"], env: {
    HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, PATH: process.env.PATH, LANG: "en_US.UTF-8",
    ZEROS_DEV_SESSION_ASSIGNMENT: assignment, ZEROS_TEST_OWN_MAC: "1", ZEROS_TEST_INSTALLED_APP: app, NO_COLOR: "1",
  } });
  const result = new Promise(resolve => {
    child.once("error", () => resolve(1));
    child.once("close", code => resolve(code));
  });
  for (const input of [child.stdout, child.stderr]) {
    const lines = createInterface({ input });
    lines.on("line", line => proof.read(line + "\n"));
  }
  return proof.finish(await result);
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = await run().catch(() => ({ ok: false, step: "not available" }));
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
