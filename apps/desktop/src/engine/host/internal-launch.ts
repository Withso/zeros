import { scryptSync } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { HostWorkspaceBindings } from "./bindings";
import { hiddenLine } from "../../cli-vault";
import { runHostCli, type HostCliDeps } from "./cli";
import { RealHostEnginePort } from "./engine-port";
import { hostAgentInventory } from "./agent-inventory";
import { HostRepositories } from "./repositories";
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

/** The profile's unlock key: the direct host and the Relay parent both derive it from the owner's phrase. */
export function hostUnlockKey(phrase: string, profileId: string) {
  return scryptSync(phrase, "zeros.host.unlock.v1/" + profileId, 32, { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
}

const WORKSPACES_USAGE = "Expected host workspaces list --profile <folder>, host workspaces retire <id> --generation <number> --profile <folder> " +
  "or host workspaces remove <id> --generation <number> [--delete-branch] [--discard-changes] --profile <folder>.";

type WorkspaceCommand =
  | { verb: "list"; root: string }
  | { verb: "retire"; root: string; workspaceId: string; generation: number }
  | { verb: "remove"; root: string; workspaceId: string; generation: number; deleteBranch: boolean; discardChanges: boolean };

function parseWorkspaces(args: readonly string[]): WorkspaceCommand | null {
  const folder = z.string().min(1).refine(isAbsolute);
  const generation = z.string().regex(/^[1-9][0-9]*$/).refine(value => Number.isSafeInteger(Number(value))).transform(Number);
  const id = z.uuid().lowercase();
  const [verb, ...rest] = args;
  const profile = rest.length >= 2 && rest.at(-2) === "--profile" ? folder.safeParse(rest.at(-1)) : null;
  if (!profile?.success) return null;
  const root = profile.data;
  if (verb === "list") return rest.length === 2 ? { verb, root } : null;
  if (verb !== "retire" && verb !== "remove") return null;
  const [workspace, flag, value, ...options] = rest.slice(0, -2);
  const parsed = z.tuple([id, z.literal("--generation"), generation]).safeParse([workspace, flag, value]);
  if (!parsed.success) return null;
  const [workspaceId, , number] = parsed.data;
  if (verb === "retire") return options.length ? null : { verb, root, workspaceId, generation: number };
  if (new Set(options).size !== options.length || options.some(option => option !== "--delete-branch" && option !== "--discard-changes"))
    return null;
  return {
    verb, root, workspaceId, generation: number,
    deleteBranch: options.includes("--delete-branch"), discardChanges: options.includes("--discard-changes"),
  };
}

const REMOVAL_REFUSALS = {
  dirty: "The checkout has uncommitted or untracked changes. Nothing was removed. Copy or commit them, or rerun with --discard-changes.",
  unmerged: "The workspace branch has commits that no other branch, tag or remote-tracking branch contains. Nothing was removed. " +
    "Keep the branch by omitting --delete-branch, or merge it first.",
  unproven: "The checkout could not be verified as this workspace's managed checkout. Nothing was removed.",
  incomplete: "Removal started but could not be confirmed. Rerun the same command to finish it.",
} as const;

/** The engine's lifecycle logs name native workspace ids and paths, which this owner command never prints. */
async function withoutEngineLogs<T>(work: () => Promise<T>): Promise<T> {
  const { log, info, warn, debug } = console;
  const quiet = () => {};
  Object.assign(console, { log: quiet, info: quiet, warn: quiet, debug: quiet });
  try { return await work(); }
  finally { Object.assign(console, { log, info, warn, debug }); }
}

async function manageWorkspaces(args: readonly string[], deps: Options): Promise<number> {
  const out = deps.io?.out ?? console.log;
  const err = deps.io?.err ?? console.error;
  const command = parseWorkspaces(args);
  if (!command) {
    err(WORKSPACES_USAGE);
    return 2;
  }
  const { root } = command;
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
      if (command.verb === "list") {
        out(JSON.stringify({ workspaces: bindings.inventory(id.hostId, id.profileId) }));
        return 0;
      }
      if (command.verb === "retire") {
        const binding = bindings.get(command.workspaceId);
        if (!binding || binding.hostId !== id.hostId || binding.profileId !== id.profileId ||
            binding.generation !== command.generation || !bindings.retire(binding)) {
          err("No matching active workspace. Check the profile, workspace ID and generation.");
          return 1;
        }
        out("Remote access permanently retired. The checkout, branch and history are retained.");
        return 0;
      }
      const binding = bindings.retired(command.workspaceId);
      if (!binding || binding.hostId !== id.hostId || binding.profileId !== id.profileId || binding.generation !== command.generation) {
        err("No matching retired workspace. Retire it first, then check the profile, workspace ID and generation.");
        return 1;
      }
      const options = { deleteBranch: command.deleteBranch, discardChanges: command.discardChanges };
      const earlier = bindings.removal(binding.workspaceId);
      if (earlier?.state === "removed") {
        err("This workspace's checkout was already removed.");
        return 1;
      }
      if (earlier && (earlier.deleteBranch !== options.deleteBranch || earlier.discardChanges !== options.discardChanges)) {
        err("An earlier removal of this workspace is unfinished. Rerun it with the same options.");
        return 1;
      }
      let recorded = !!earlier;
      const begin = () => recorded ||= bindings.beginRemoval(binding, options);
      const repositories = new HostRepositories(profile.hostDb, { profileRoot: profile.layout.root, desktopRoots: profile.desktopRoots });
      const port = new RealHostEnginePort(repositories, () => {}, Date.now, null);
      const outcome = await withoutEngineLogs(() => port.removeRetiredCheckout(binding.nativeWorkspaceId, binding.repositoryId, options, begin));
      if (outcome.state === "absent") {
        // Only this command's own recorded intent explains a missing engine record.
        if (!earlier) {
          err("This host no longer records a checkout for this workspace. Nothing was removed.");
          return 1;
        }
        if (!(await withoutEngineLogs(() => port.reclaimStagedCheckouts()))) {
          err(REMOVAL_REFUSALS.incomplete);
          return 1;
        }
      } else if (outcome.state !== "removed") {
        err(REMOVAL_REFUSALS[outcome.state]);
        return 1;
      }
      if (!begin() || !bindings.finishRemoval(binding.workspaceId, outcome.state === "removed" ? outcome.branchRemoved : null)) throw new Error();
      const branch = outcome.state === "removed" ? ` The branch was ${outcome.branchRemoved ? "deleted" : "kept"}.` : "";
      out(`Checkout removed.${branch} Receipts, transcripts and the retired workspace ID remain on this host.`);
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
        const unlock = hostUnlockKey(phrase, profileId);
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
          const unlock = hostUnlockKey(phrase, id.profileId);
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
          return new RealHostEnginePort(repos, emit, Date.now, null, shell ? new HostTerminals(shell) : undefined,
            undefined, undefined, hostAgentInventory());
        },
      },
    });
  } catch {
    err("Host unavailable. Check the private profile, platform and unlock phrase.");
    return 1;
  }
}
