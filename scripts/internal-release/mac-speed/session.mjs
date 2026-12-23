import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build, makeRepository, revisions } from "./build.mjs";

const file = "zeros-mac-speed.json";

export async function assemble(commits, stage, signal) {
  const dir = mkdtempSync(join(realpathSync("/tmp"), "zspeed-"));
  try {
    mkdirSync(join(dir, "schemas"));
    makeRepository(join(dir, "notes"), join(dir, "git-home"));
    const builds = {};
    for (const [name, sha] of Object.entries(commits)) {
      signal.throwIfAborted();
      builds[name] = await build(name, sha, dir, step => stage(name + " " + step), signal);
    }
    writeFileSync(join(dir, file), JSON.stringify({ dir, commits, builds }), { flag: "wx", mode: 0o600 });
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}

export function loadSession(dir) {
  const stat = lstatSync(dir);
  if (realpathSync(dir) !== dir || !stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw new Error("Not an owned comparison session");
  const path = join(dir, file);
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw new Error("Missing build receipt");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  if (manifest.dir !== dir || JSON.stringify(revisions(manifest.commits.C)) !== JSON.stringify(manifest.commits))
    throw new Error("Unexpected comparison builds");
  return manifest;
}
