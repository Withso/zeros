// What agents leave in this person's real profile. On Windows some ask the system for it, whatever HOME and
// USERPROFILE say, so a made-up home alone proves nothing: this looks where they would really write.
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

const AGENT = /claude|anthropic|codex|openai|opencode|cursor/i;
/** The profile as the system names it, and as this process was told. */
const homes = () => [...new Set([userInfo().homedir, homedir()])];
const names = (folder: string) => { try { return readdirSync(folder); } catch { return []; } };

function places() {
  return homes().flatMap(home => [
    ...new Set([".codex", ".claude", ".claude.json", ".config", ".local", ...names(home).filter(name => AGENT.test(name))].map(name => join(home, name))),
    ...[".cache", join("AppData", "Roaming"), join("AppData", "Local"), join("Library", "Application Support"), join("Library", "Caches")]
      .flatMap(folder => names(join(home, folder)).filter(name => AGENT.test(name)).map(name => join(home, folder, name))),
  ]);
}

export type ProfileListing = Map<string, string>;
/** Every file and folder there, without following links. */
export function listRealProfile(): ProfileListing {
  const found: ProfileListing = new Map();
  const add = (path: string) => {
    let info; try { info = lstatSync(path); } catch { return; }
    found.set(path, info.isDirectory() ? "folder" : `${info.size} ${info.mtimeMs}`);
    if (info.isDirectory()) for (const name of names(path)) add(join(path, name));
  };
  places().forEach(add);
  return found;
}

/**
 * What is new or changed since, named. A new file that holds this run's key is deleted at once.
 * ZEROS_TEST_BUSY_PROFILE=1 is for a computer where a person's own agent works meanwhile, as where this test
 * is written: only what names this run counts there. It proves less, so never set it on a test computer.
 */
export function newInRealProfile(before: ProfileListing, keys: Buffer[], run: Buffer[]): string[] {
  const busy = process.env.ZEROS_TEST_BUSY_PROFILE === "1";
  return [...listRealProfile()].filter(([path, state]) => before.get(path) !== state).flatMap(([path, state]) => {
    let data = Buffer.alloc(0);
    if (state !== "folder") try { data = readFileSync(path); } catch { return [`${path} (unreadable)`]; }
    if (keys.some(key => data.includes(key))) {
      if (!before.has(path)) rmSync(path, { force: true });
      return [`${path} (HELD THE KEY, ${before.has(path) ? "was there before: look at it now" : "deleted"})`];
    }
    return busy && !run.some(mark => data.includes(mark)) ? [] : [path];
  }).sort((a, b) => Number(b.includes("HELD THE KEY")) - Number(a.includes("HELD THE KEY")));
}
