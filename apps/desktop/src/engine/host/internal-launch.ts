import { scryptSync } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { HostWorkspaceBindings } from "./bindings";
import { hiddenLine } from "../../cli-vault";
import { runHostCli, type HostCliDeps } from "./cli";
import { RealHostEnginePort } from "./engine-port";
import { ensureHostIdentity, readHostIdentity } from "./host-db";
import { linuxWorkspaceShell } from "./linux-workspace-shell";
import { macWorkspaceShell } from "./mac-workspace-shell";
import { assertHostProfileIsolated, assertHostProfilePathsSafe, assertNoDesktopOverlap, canonicalHostPath,
  captureDesktopRoots, hostLedgerMarkerFile, hostProfileLayout, hostStateDbFile } from "./profile";
import { protectedHostKeys } from "./protected-host";
import { openHostProfile } from "./start";
import { HostTerminals } from "./terminals";
import { createPrivateWindowsProfile } from "./windows-profile";

type Options = HostCliDeps & { secret?: typeof hiddenLine };

function derive(phrase: string, profileId: string) {
  return scryptSync(phrase, "zeros.host.unlock.v1/" + profileId, 32, { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
}

function manageWorkspaces(args: readonly string[], deps: Options): number {
  const out = deps.io?.out ?? console.log;
  const err = deps.io?.err ?? console.error;
  const folder = z.string().min(1).refine(isAbsolute);
  const parsed = z.union([
    z.tuple([z.literal("list"), z.literal("--profile"), folder]),
    z.tuple([z.literal("retire"), z.uuid().lowercase(), z.literal("--generation"),
      z.string().regex(/^[1-9][0-9]*$/).refine(value => Number.isSafeInteger(Number(value))), z.literal("--profile"), folder]),
  ]).safeParse(args);
  if (!parsed.success) {
    err("Expected host workspaces list --profile <folder> or host workspaces retire <id> --generation <number> --profile <folder>.");
    return 2;
  }
  const command = parsed.data;
  const root = command[0] === "list" ? command[2] : command[5];
  try {
    const layout = hostProfileLayout(root);
    assertHostProfileIsolated(layout);
    assertNoDesktopOverlap(layout, captureDesktopRoots());
    if (canonicalHostPath(root) !== root) throw new Error();
    assertHostProfilePathsSafe(layout);
    if (!lstatSync(hostStateDbFile(layout)).isFile() || !lstatSync(hostLedgerMarkerFile(layout)).isFile()) throw new Error();
    // Taking the same exclusive profile lock as serveHost ensures there are no active turns or terminals.
    const profile = openHostProfile({ root }, { expectRoot: lstatSync(root, { bigint: true }) });
    try {
      const id = readHostIdentity(profile.hostDb);
      if (!id) throw new Error();
      const bindings = new HostWorkspaceBindings(profile.hostDb);
      if (command[0] === "list") {
        out(JSON.stringify({ workspaces: bindings.inventory(id.hostId, id.profileId) }));
      } else {
        const binding = bindings.get(command[1]);
        if (!binding || binding.hostId !== id.hostId || binding.profileId !== id.profileId ||
            binding.generation !== Number(command[3]) || !bindings.retire(binding)) {
          err("No matching active workspace. Check the profile, workspace ID and generation.");
          return 1;
        }
        out("Remote access permanently retired. The checkout, branch and history are retained.");
      }
      return 0;
    } finally { profile.release(); }
  } catch {
    err("Workspace administration unavailable. Stop the host and check the existing profile.");
    return 1;
  }
}

/** Only the standalone internal host can request protected-key provisioning. */
export async function runInternalHost(args: readonly string[], deps: Options = {}): Promise<number> {
  const [action, flag, root, extra] = args;
  if (action === "workspaces") return manageWorkspaces(args.slice(1), deps);
  if (action !== "init" && action !== "start") return runHostCli(args, deps);
  const err = deps.io?.err ?? console.error;
  const terminal = action === "start" && extra === "--terminal";
  if (!root || flag !== "--profile" || !isAbsolute(root) || args.length !== (terminal ? 4 : 3)) {
    err("Expected host init --profile <new-folder> or host start --profile <folder> [--terminal]");
    return 2;
  }
  try {
    const layout = hostProfileLayout(root);
    assertHostProfileIsolated(layout);
    assertNoDesktopOverlap(layout, captureDesktopRoots());
    if (canonicalHostPath(root) !== root) throw new Error();
    const ask = deps.secret ?? hiddenLine;
    if (action === "init") {
      const phrase = await ask("New host unlock phrase (at least 12 characters): ");
      if (phrase.length < 12 || phrase.length > 1024 || phrase !== await ask("Confirm host unlock phrase: ")) throw new Error();
      if (process.platform === "win32") createPrivateWindowsProfile(root);
      else mkdirSync(root, { mode: 0o700 });
      const created = lstatSync(root, { bigint: true });
      if (!created.isDirectory() || readdirSync(root).length) throw new Error();
      const profile = openHostProfile({ root }, { expectRoot: created });
      try {
        const { profileId } = ensureHostIdentity(profile.hostDb);
        const unlock = derive(phrase, profileId);
        try { protectedHostKeys(profile.hostDb, unlock, "provision").invitationKey.fill(0); }
        finally { unlock.fill(0); }
      } finally { profile.release(); }
      (deps.io?.out ?? console.log)("Protected host initialized.");
      return 0;
    }
    if (process.platform === "win32") {
      err("Direct SSH hosting requires macOS or Linux.");
      return 1;
    }
    const identity = lstatSync(root, { bigint: true });
    assertHostProfilePathsSafe(layout);
    if (!lstatSync(hostStateDbFile(layout)).isFile() || !lstatSync(hostLedgerMarkerFile(layout)).isFile()) throw new Error();
    const phrase = await ask("Host unlock phrase: ");
    if (phrase.length < 12 || phrase.length > 1024) throw new Error();
    return await runHostCli(args.slice(0, 3), {
      ...deps,
      launch: {
        expectRoot: identity,
        deviceAdmission(_, db) {
          const id = readHostIdentity(db);
          if (!id) throw new Error();
          const unlock = derive(phrase, id.profileId);
          try {
            const keys = protectedHostKeys(db, unlock, "resume");
            keys.invitationKey.fill(0);
            return { store: keys.store };
          } finally { unlock.fill(0); }
        },
        createPort(repos, emit) {
          const shell = terminal && (process.platform === "darwin" ? macWorkspaceShell()
            : process.platform === "linux" ? linuxWorkspaceShell("/usr/bin/bwrap") : undefined);
          if (terminal && !shell) throw new Error();
          return new RealHostEnginePort(repos, emit, Date.now, null, shell ? new HostTerminals(shell) : undefined);
        },
      },
    });
  } catch {
    err("Host unavailable. Check the private profile, platform and unlock phrase.");
    return 1;
  }
}
