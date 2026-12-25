import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { callHostAdmin, HOST_ADMIN_REMOVAL_TIMEOUT_MS, HostAdminChannelError, HostNotRunningError, type HostAdminOp } from "./admin-channel";
import { HostWorkspaceBindings } from "./bindings";
import { hiddenLine } from "../../cli-vault";
import { runHostCli, type HostCliDeps } from "./cli";
import { RealHostEnginePort } from "./engine-port";
import { hostAgentInventory, hostPrivateRoots } from "./agent-inventory";
import { hostSessions, HostPackageIncompleteError } from "./agent-gateway";
import { HostSignIns } from "./agent-sign-in";
import { EnrolledHost } from "./enrollment";
import { HostRepositories } from "./repositories";
import { endEarlierCommands } from "./session-marks";
import { ensureHostIdentity, readHostIdentity } from "./host-db";
import { linuxBubblewrap, manageBubblewrap } from "./bubblewrap-setting";
import { manageSpaces, profileSpaces } from "./spaces-setting";
import { MachineRemovedError } from "./named-room";
import { linuxWorkspaceShell } from "./linux-workspace-shell";
import { macWorkspaceShell } from "./mac-workspace-shell";
import { assertHostProfileIsolated, assertHostProfilePathsSafe, assertHostRealPath, assertNoDesktopOverlap, HostProfileRealPathError,
  captureDesktopRoots, hostLedgerMarkerFile, hostProfileLayout, hostStateDbFile } from "./profile";
import { HostProfileBusyError } from "./profile-lock";
import { protectedHostKeys } from "./protected-host";
import { manageHostService } from "./service-cli";
import { SERVICE_EXIT } from "./service-exit";
import { openHostProfile } from "./start";
import { HostTerminals } from "./terminals";
import { manageUnlockKey, offerToStoreUnlock, storedStartExit, storedUnlockFor, unlockExitCode, visibleLine } from "./unlock-cli";
import { hostUnlockKey, type HostUnlockStoreDeps } from "./unlock-store";
import { fileProblem } from "./file-problem";
import { HostUpdatingError } from "./update-gate";
import { waitForUpdate } from "./update-wait";
import { createPrivateWindowsProfile } from "./windows-profile";
import { HostWorkspaceAdmin, type WorkspaceRemovalOutcome } from "./workspace-removal";

type Options = HostCliDeps & {
  secret?: typeof hiddenLine; unlockStore?: HostUnlockStoreDeps;
  /** Linux terminals' Bubblewrap when the profile sets none; /usr/bin/bwrap outside tests. */
  bubblewrap?: string;
};

export { hostUnlockKey } from "./unlock-store";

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
  "not-retired": "No matching retired workspace. Retire it first, then check the profile, workspace ID and generation.",
  "already-removed": "This workspace's checkout was already removed.",
  "options-changed": "An earlier removal of this workspace is unfinished. Rerun it with the same options.",
  absent: "This host no longer records a checkout for this workspace. Nothing was removed.",
  busy: "A turn, terminal or another removal is still using this workspace. Nothing was removed. Try again once it ends.",
  dirty: "The checkout has uncommitted or untracked changes. Nothing was removed. Copy or commit them, or rerun with --discard-changes.",
  unmerged: "The workspace branch has commits that no other branch, tag or remote-tracking branch contains. Nothing was removed. " +
    "Keep the branch by omitting --delete-branch, or merge it first.",
  unproven: "The checkout could not be verified as this workspace's managed checkout. Nothing was removed.",
  incomplete: "Removal started but could not be confirmed. Rerun the same command to finish it.",
} as const satisfies Record<Exclude<WorkspaceRemovalOutcome["state"], "removed">, string>;

/** The engine's lifecycle logs name native workspace ids and paths, which this owner command never prints. */
async function withoutEngineLogs<T>(work: () => Promise<T>): Promise<T> {
  const { log, info, warn, debug } = console;
  const quiet = () => {};
  Object.assign(console, { log: quiet, info: quiet, warn: quiet, debug: quiet });
  try { return await work(); }
  finally { Object.assign(console, { log, info, warn, debug }); }
}

type WorkspaceAnswer =
  | { verb: "list"; workspaces: ReturnType<HostWorkspaceAdmin["list"]> }
  | { verb: "retire"; retired: boolean }
  | { verb: "remove"; removal: WorkspaceRemovalOutcome };

/** Asks the host running this profile, or null when none is. */
async function askRunningHost(command: WorkspaceCommand): Promise<WorkspaceAnswer | null> {
  const request: HostAdminOp = command.verb === "list" ? { op: "workspaces.list" }
    : command.verb === "retire" ? { op: "workspaces.retire", workspaceId: command.workspaceId, generation: command.generation }
    : { op: "workspaces.remove", workspaceId: command.workspaceId, generation: command.generation,
      deleteBranch: command.deleteBranch, discardChanges: command.discardChanges };
  let result;
  try {
    result = await callHostAdmin(command.root, request, command.verb === "remove" ? HOST_ADMIN_REMOVAL_TIMEOUT_MS : undefined);
  } catch (error) {
    if (error instanceof HostNotRunningError) return null;
    throw error;
  }
  if (command.verb === "list" && result.ok && "workspaces" in result) return { verb: "list", workspaces: result.workspaces };
  if (command.verb === "retire" && result.ok && "retired" in result) return { verb: "retire", retired: result.retired };
  if (command.verb === "remove" && result.ok && "removal" in result) return { verb: "remove", removal: result.removal };
  throw new Error();
}

/** With the profile held by this command: no host is running, so no turn or terminal can use a workspace. */
async function answerOffline(command: WorkspaceCommand): Promise<WorkspaceAnswer> {
  const { root } = command;
  const profile = openHostProfile({ root }, { expectRoot: lstatSync(root, { bigint: true }) });
  try {
    const identity = readHostIdentity(profile.hostDb);
    if (!identity) throw new Error();
    const repositories = new HostRepositories(profile.hostDb, { profileRoot: profile.layout.root, desktopRoots: profile.desktopRoots });
    const admin = new HostWorkspaceAdmin({
      bindings: new HostWorkspaceBindings(profile.hostDb), identity, port: new RealHostEnginePort(repositories, () => {}, Date.now, null),
    });
    if (command.verb === "list") return { verb: "list", workspaces: admin.list() };
    if (command.verb === "retire") return { verb: "retire", retired: admin.retire(command.workspaceId, command.generation) };
    const options = { deleteBranch: command.deleteBranch, discardChanges: command.discardChanges };
    // Agents' commands can outlive a host that was ended hard.
    await endEarlierCommands(identity.profileId, profile.layout.runtimeDir);
    return { verb: "remove", removal: await withoutEngineLogs(() => admin.remove(command.workspaceId, command.generation, options)) };
  } finally { profile.release(); }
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
  let answer: WorkspaceAnswer;
  try {
    const layout = hostProfileLayout(root);
    assertHostProfileIsolated(layout);
    assertNoDesktopOverlap(layout, captureDesktopRoots());
    assertHostRealPath(root);
    assertHostProfilePathsSafe(layout);
    if (!lstatSync(hostStateDbFile(layout)).isFile() || !lstatSync(hostLedgerMarkerFile(layout)).isFile()) throw new Error();
    answer = await askRunningHost(command) ?? await answerOffline(command);
  } catch (error) {
    err(error instanceof HostProfileRealPathError || error instanceof HostUpdatingError ? error.message : error instanceof HostProfileBusyError
      ? "Another host process holds this profile without an admin channel, such as an older Relay host. Stop it, then rerun this command."
      : error instanceof HostAdminChannelError
        ? "The running host did not accept this command. Update it, or stop it and rerun this command."
        : "Workspace administration unavailable. Check the existing profile.");
    return 1;
  }
  if (answer.verb === "list") {
    out(JSON.stringify({ workspaces: answer.workspaces }));
    return 0;
  }
  if (answer.verb === "retire") {
    if (!answer.retired) {
      err("No matching active workspace. Check the profile, workspace ID and generation.");
      return 1;
    }
    out("Remote access permanently retired. The checkout, branch and history are retained.");
    return 0;
  }
  const { removal } = answer;
  if (removal.state !== "removed") {
    err(REMOVAL_REFUSALS[removal.state]);
    return 1;
  }
  const branch = removal.branchRemoved === null ? "" : ` The branch was ${removal.branchRemoved ? "deleted" : "kept"}.`;
  out(`Checkout removed.${branch} Receipts, transcripts and the retired workspace ID remain on this host.`);
  return 0;
}

/** Only the standalone internal host can request protected-key provisioning. */
export async function runInternalHost(args: readonly string[], deps: Options = {}): Promise<number> {
  const [action, flag, root, ...extra] = args;
  if (action === "workspaces") return manageWorkspaces(args.slice(1), deps);
  if (action === "unlock-key") return manageUnlockKey(args.slice(1), { ...deps, store: deps.unlockStore });
  if (action === "service") return manageHostService(args.slice(1), { io: deps.io, store: deps.unlockStore });
  if (action === "spaces") return manageSpaces(args.slice(1), deps.io ?? { out: console.log, err: console.error });
  if (action === "bubblewrap") return manageBubblewrap(args.slice(1), { io: deps.io });
  if (action !== "init" && action !== "start") return runHostCli(args, deps);
  const err = deps.io?.err ?? console.error;
  const terminal = action === "start" && extra.includes("--terminal");
  // Unattended: the stored unlock key, never a prompt, and the service exit codes.
  const stored = action === "start" && extra.includes("--stored-unlock");
  if (!root || flag !== "--profile" || !isAbsolute(root) || extra.length !== Number(terminal) + Number(stored)) {
    err("Expected host init --profile <new-folder> or host start --profile <folder> [--terminal] [--stored-unlock]");
    return 2;
  }
  let held: Buffer | undefined;
  const over = new AbortController();
  try {
    const layout = hostProfileLayout(root);
    assertHostProfileIsolated(layout);
    assertNoDesktopOverlap(layout, captureDesktopRoots());
    assertHostRealPath(root);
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
        try {
          protectedHostKeys(profile.hostDb, unlock, "provision").invitationKey.fill(0);
          (deps.io?.out ?? console.log)("Protected host initialized.");
          // Still held: storing the key is optional, and its failure leaves the profile initialized.
          const visible = deps.prompt ?? (process.stdin.isTTY ? visibleLine : undefined);
          await offerToStoreUnlock(profile, profileId, unlock, visible, { out: deps.io?.out ?? console.log, err }, deps.unlockStore);
        } finally { unlock.fill(0); }
      } finally { profile.release(); }
      return 0;
    }
    if (process.platform === "win32") {
      err("Direct SSH hosting requires macOS or Linux.");
      return stored ? SERVICE_EXIT.usage : 1;
    }
    if (!await waitForUpdate(root, { say: err })) return SERVICE_EXIT.stopped;
    // Before the unlock: a host that can't run agents says so, and asks for nothing.
    const sessions = hostSessions();
    const identity = lstatSync(root, { bigint: true });
    assertHostProfilePathsSafe(layout);
    if (!lstatSync(hostStateDbFile(layout)).isFile() || !lstatSync(hostLedgerMarkerFile(layout)).isFile()) throw new Error();
    let unlockFor: (profileId: string) => Buffer;
    if (stored) {
      // Read and confirmed under the profile lock, which the host takes again to serve.
      const profile = openHostProfile({ root }, { expectRoot: identity });
      let loaded;
      try { loaded = await storedUnlockFor(profile, deps.unlockStore); } finally { profile.release(); }
      if (!loaded.ok) {
        err(loaded.message);
        return unlockExitCode(loaded);
      }
      const key = held = loaded.key;
      // A copy each time: admission clears what it is given.
      unlockFor = () => Buffer.from(key);
    } else {
      const phrase = await ask("Host unlock phrase: ");
      if (phrase.length < 12 || phrase.length > 1024) throw new Error();
      unlockFor = profileId => hostUnlockKey(phrase, profileId);
    }
    let endRemoved!: () => void;
    const removed = new Promise<void>(resolve => { endRemoved = resolve; });
    const enrolled = new EnrolledHost({ signal: over.signal, say: err, removed: endRemoved });
    // Confirmed once the host holds its profile; only its owner reads why terminals can't start.
    const bubblewrap = terminal && process.platform === "linux" ? await linuxBubblewrap(root, err, deps.bubblewrap) : undefined;
    return await runHostCli(args.slice(0, 3), {
      ...deps,
      removed,
      // Another start can take the profile between reading the key and serving.
      ...(stored && { busyExit: SERVICE_EXIT.retryLater }),
      launch: {
        expectRoot: identity,
        directory: enrolled.directory, handovers: enrolled.handovers,
        deviceAdmission(_, db) {
          const id = readHostIdentity(db);
          if (!id) throw new Error();
          const unlock = unlockFor(id.profileId);
          try {
            const { store, invitationKey } = protectedHostKeys(db, unlock, "resume");
            sessions.tripwire.addHostKeys({ unlock, store });
            invitationKey.fill(0);
            enrolled.open(db, store, null);
            return { store };
          } finally { unlock.fill(0); }
        },
        // A personal computer's list never expires, so one removed while it was off would let its old devices in.
        async mayAdmit() { if (await enrolled.tell() === "removed") throw new MachineRemovedError(); },
        createPort(repos, emit) {
          const binary = terminal ? bubblewrap?.confirm() : undefined;
          const shell = terminal && (process.platform === "darwin" ? macWorkspaceShell() : binary ? linuxWorkspaceShell(binary) : undefined);
          if (terminal && !shell) throw new Error();
          const agents = hostAgentInventory(hostPrivateRoots(repos));
          const port = new RealHostEnginePort(repos, emit, Date.now, null, shell ? new HostTerminals(shell) : undefined,
            undefined, undefined, agents, sessions, new HostSignIns(agents), binary && profileSpaces(root, binary));
          port.keepAgentsCurrent();
          return port;
        },
      },
    });
  } catch (error) {
    if (error instanceof HostUpdatingError) {
      err(error.message);
      return stored ? SERVICE_EXIT.retryLater : 1;
    }
    err(error instanceof HostProfileRealPathError || error instanceof HostPackageIncompleteError ||
      (stored && error instanceof HostProfileBusyError) ? error.message
      : fileProblem(error) ?? "Host unavailable. Check the private profile, platform and unlock phrase.");
    // Unattended, only a failure that can clear on its own is worth restarting.
    return stored ? storedStartExit(root, error) : 1;
  } finally {
    over.abort();
    held?.fill(0);
  }
}
