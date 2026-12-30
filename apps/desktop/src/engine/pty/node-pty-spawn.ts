// Bun can load node-pty but does not deliver PTY I/O; the Node subprocess owns the native driver.

import {
  buildLoginArgs,
  buildOneShotArgs,
  buildPtyEnv,
  buildRepositoryScriptLaunch,
  configureInteractiveShell,
  pickShell,
} from "./shell-setup";
import { commandShellArgs } from "@zeros/protocol/terminal-command";
import { TerminalMirror } from "./mirror";
import { spawnPtyViaHost } from "./pty-host-client";
import type { PtyHandle, PtyMirrorFactory, PtySpawnRequest } from "./service";

export { disposePtyHost } from "./pty-host-client";

export function cloudHumanPtyLaunch(
  _request: Pick<
    PtySpawnRequest,
    "cloudWorkerIdentity" | "cloudWorkerSetprivPath" | "wrapSpawn"
  >,
  launch: { command: string; args: readonly string[] },
): { command: string; args: string[] } {
  // Preserve the engine identity and any supplied supervision wrapper; legacy Cloud worker metadata never selects a UID.
  return { command: launch.command, args: [...launch.args] };
}

export function createNodePtyShell(req: PtySpawnRequest): PtyHandle {
  // Interactive one-shots need the same startup environment as the terminal so Run can find the user's tools.
  const oneShot = typeof req.command === "string" && req.command.length > 0;
  const script = oneShot && req.repositoryScript === true
    ? buildRepositoryScriptLaunch(req.command as string, req.interactive === true, req.noInput === true)
    : null;
  const shell = script?.shell ?? pickShell();
  let args = script?.args ?? (oneShot
    ? buildOneShotArgs(shell, req.command as string, req.interactive === true, req.noInput === true)
    : buildLoginArgs());
  const env = req.env ? { ...req.env } : buildPtyEnv({ scrub: req.scrubEnv === true, cwd: req.cwd });
  if (!oneShot) configureInteractiveShell(shell, args, env);
  if (req.startCommand) {
    const starting = commandShellArgs(shell, args, req.startCommand.text, req.startCommand.token, { prompt: env.PROMPT_COMMAND });
    if (!starting) throw new Error("This shell can't start with a command.");
    args = starting;
  }
  const launch = req.wrapSpawn
    ? req.wrapSpawn({
        command: shell,
        args,
        cwd: req.cwd,
        env,
        stdio: "inherit",
      })
    : { command: shell, args, cwd: req.cwd, env, stdio: "inherit" as const };
  const hostLaunch = cloudHumanPtyLaunch(req, launch);
  return spawnPtyViaHost({
    shell: hostLaunch.command,
    args: hostLaunch.args,
    cwd: launch.cwd,
    cols: req.cols,
    rows: req.rows,
    // Do not merge in host variables: the launch environment must remain the set resolved by the caller or its wrapper.
    env: { ...launch.env },
    name: "xterm-256color",
    ...(launch.immediateParentPidArgIndex === undefined
      ? {}
      : { immediateParentPidArgIndex: launch.immediateParentPidArgIndex }),
  });
}

/** The pure-JS scrollback mirror stays in Bun; only the native driver runs in Node. */
export const createTerminalMirror: PtyMirrorFactory = (cols, rows, scrollbackBytes) =>
  new TerminalMirror(cols, rows, scrollbackBytes);
