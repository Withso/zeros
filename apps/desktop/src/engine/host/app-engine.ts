import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SERVER_TITLE } from "../../cli-place";

const APP = `${SERVER_TITLE}.app`;
export const APP_ENGINE_USAGE = `Expected engine status|start|stop [--app <absolute path to ${APP}>]`;

export interface AppEngineDeps {
  out?: (line: string) => void;
  err?: (line: string) => void;
  platform?: NodeJS.Platform;
  home?: string;
  readyMs?: number;
}

/**
 * Manages the desktop app's own engine from a headless installation. The app
 * and this command run the same program against the app's profile, so a
 * machine that has the app never gets a second engine for that data. A
 * separate host is `zeros host`, on a profile of its own.
 */
export async function appEngineCli(args: readonly string[], deps: AppEngineDeps = {}): Promise<number> {
  const out = deps.out ?? console.log, err = deps.err ?? console.error;
  const [action, flag, chosen, ...rest] = args;
  if (!["status", "start", "stop"].includes(action ?? "") || rest.length || (flag !== undefined && (flag !== "--app" || !chosen || !isAbsolute(chosen)))) {
    err(APP_ENGINE_USAGE);
    return 2;
  }
  if ((deps.platform ?? process.platform) !== "darwin") {
    err("The Zeros app runs on macOS. Use zeros host to run Zeros on this computer.");
    return 1;
  }
  const engine = (chosen ? [chosen] : ["/Applications", join(deps.home ?? homedir(), "Applications")].map(dir => join(dir, APP)))
    .map(app => join(app, "Contents", "Resources", "zeros-engine")).find(file => existsSync(file));
  if (!engine) {
    err(`No Zeros app was found${chosen ? ` at ${chosen}` : ""}. Use zeros host to run Zeros without it.`);
    return 1;
  }
  const env = { ...process.env };
  // The app's build fixes its own channel and profile.
  for (const name of Object.keys(env)) if (name.startsWith("ZEROS_")) delete env[name];
  const run = (command: string) => new Promise<{ code: number; output: string }>(resolve => {
    execFile(engine, ["engine", command], { env, encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? 1 : 0, output: (error ? stderr || stdout : stdout).trim() }));
  });
  const report = ({ code, output }: { code: number; output: string }) => {
    if (output) (code ? err : out)(output);
    return code;
  };
  if (action !== "start") return report(await run(action!));
  const current = await run("status");
  if (current.code || current.output !== "Engine stopped") return report(current);
  // No pipe: the engine outlives this command, and writing to a closed one would end it.
  const child = spawn(engine, ["engine", "start"], { env, detached: true, stdio: "ignore" });
  let ended = false;
  child.once("error", () => { ended = true; });
  child.once("exit", () => { ended = true; });
  child.unref();
  for (const deadline = Date.now() + (deps.readyMs ?? 60_000); Date.now() < deadline;) {
    // Once it ended, one more look: another start may own the profile by now.
    const last = ended;
    const now = await run("status");
    if (now.code === 0 && now.output !== "Engine stopped") return report(now);
    if (last) break;
    await delay(250);
  }
  err("The Zeros app's engine did not start. Open the app once, then try again.");
  return 1;
}
