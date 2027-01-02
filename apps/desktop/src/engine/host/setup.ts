// `zeros setup`: everything one's own computer needs to work with the Zeros app, one question at a time. It only runs
// what the other commands do, and finds out each time what is there, so running it again goes on where it stopped.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { RemoteDeviceNameSchema } from "@zeros/protocol/remote-pairing";
import { nameForSetup } from "./computer-name";
import { runCliAccount } from "../../cli-account";
import { addStartFile, commandHere, installedLauncher } from "../../cli-name";
import { appChannel, builtPlace, isPlace, wordsHere, type BuiltPlace } from "../../cli-place";
import { accountVault, openAccountVault, storedVaultKey } from "../../cli-vault";
import { appDataDir } from "../db/paths";
import { inspectProfileOwner } from "../profile-owner";
import { callHostAdmin, HostNotRunningError } from "./admin-channel";
import { agentsFound } from "./agent-cli";
import { agentSignedIn } from "./agent-inventory";
import { linuxBubblewrap } from "./bubblewrap-setting";
import { ClaudeLibraryError, claudeFromNpm, fetchClaudeLibrary } from "./claude-library";
import { runHostCli } from "./cli";
import { firstFolder, latest, there } from "./computer-here";
import { enrolledName } from "./enrolled-name";
import { enrollmentOf, runEnrollment } from "./enrollment-cli";
import { fileProblem } from "./file-problem";
import { readHostIdentity } from "./host-db";
import { runInternalHost } from "./internal-launch";
import { linuxTerminalReadiness } from "./linux-workspace-shell";
import { inviteMachine, PAIRING_ENDED } from "./machine-invite";
import { canonicalHostPath } from "./profile";
import { MAY_BE, runRelayHost, type RelayHostDeps } from "./relay-host";
import { HostRepositories } from "./repositories";
import { manageHostService, SERVICE_CONFIG_FILE } from "./service-cli";
import { SERVICE_EXIT } from "./service-exit";
import { keepRunning, withoutSystemd } from "./service-install";
import { clearServiceMarker, readServiceMarker } from "./service-marker";
import { checkoutAt, chosenRepository, copiesFolder, copyRepository, freeId, gitAuthorHere, gitHere } from "./setup-repository";
import { openHostProfile } from "./start";
import { storedUnlockFor } from "./unlock-cli";
import { storedHostUnlock, type HostUnlockStoreDeps } from "./unlock-store";
import { HostUpdatingError } from "./update-gate";

export const SETUP_USAGE = wordsHere("Usage: zeros setup --relay <origin> --preview <slot>/<lease> [--profile <folder>]");
const AGAIN = "Run zeros setup again to go on.";
const LOST = "This computer lost its key, so your devices can't reach it. Your repositories and the files of its workspaces stay. " +
  "Remove it in Zeros under Settings › Machines, then go on here to add it again.";
const KEY_FILE = "Zeros keeps this computer's key in a file. Whoever can read your files, or a backup of them, can use it.";
/** The service has just started: its host answers a few seconds later. */
const SERVING_MS = 60_000;
/** macOS names whoever signed the program that it starts, and shows that right when the service is registered. */
const background = (name: string | null) => `macOS may say that ${name ? `software from "${name}"` : "a program"} can run in the background. That is Zeros. Leave it on, or this Mac can't be reached after a restart.`;
/** An installation keeps the program that it began with, so an earlier one has another name in it. */
export const signerIn = (said: string): string | null => /^Authority=(?:Developer ID Application: )?(.+?)(?: \([A-Z0-9]{10}\))?$/m.exec(said)?.[1] ?? null;
const signer = (): string | null => signerIn(spawnSync("/usr/bin/codesign", ["-dv", "--verbose=2", process.execPath], { encoding: "utf8", timeout: 10_000 }).stderr ?? "");
const SIGNED_IN = "This computer is connected while you are signed in to Windows. Locking the screen is fine.";
const ALONE = "Zeros runs now, but it can't start by itself on this computer. After a restart or sleep, run zeros setup again.";
/** The same line brings a newer version, through the update that knows about running services. */
const INSTALL = `curl -fsSL ${builtPlace?.place === "production" ? "https://zeros.build" : "https://raw.githubusercontent.com/Withso/zeros/main"}/install.sh | sh`;
const GET_GIT: Partial<Record<NodeJS.Platform, string>> = { darwin: "Run xcode-select --install", win32: "Run winget install --id Git.Git --exact" };
const GIT_NAME = 'Your commits have no name yet. Connect GitHub in Zeros, or run: git config --global user.name "Your name"; git config --global user.email "you@example.com"';
const ONCE = "It works once, for ten minutes. Too late, or the window is closed? Run zeros setup again to get a new one.";
/** The app looks for a computer beside it every half minute. */
const APP_MS = 45_000;
const EXAMPLE = "for example https://github.com/owner/repository";
/** A host goes on trying for ever. Somebody who waits here wants to hear that it doesn't work. */
const CONNECTING_MS = 60_000;

/** Whether the Zeros app of this channel runs here now. */
export function appRuns(place: BuiltPlace["place"]): boolean {
  try { return inspectProfileOwner(appDataDir(appChannel(place))) !== null; } catch { return false; }
}

const steps = { signer, app: () => !!builtPlace && appRuns(builtPlace.place), account: runCliAccount, enroll: runEnrollment, relay: runRelayHost, service: manageHostService, invite: inviteMachine, admin: callHostAdmin,
  init: runInternalHost, repositories: runHostCli, copy: copyRepository, git: gitHere, author: gitAuthorHere, agents: agentsFound, signedIn: agentSignedIn, library: fetchClaudeLibrary, fromNpm: claudeFromNpm,
  terminals: async (root: string) => linuxTerminalReadiness((await linuxBubblewrap(root, () => {})).executable, true), alone: withoutSystemd, keep: keepRunning };
export type SetupSteps = typeof steps;
export type SetupDeps = Partial<SetupSteps> & {
  launcher?: string | null; out?: (line: string) => void; home?: string; cwd?: string; platform?: NodeJS.Platform;
  /** The person's typed line. Throws once they end it with Ctrl-C or Ctrl-D. */
  ask?: (question: string) => Promise<string>;
  store?: HostUnlockStoreDeps; connectingMs?: number; appMs?: number;
};
/** Ended with its reason. */
class Ended extends Error {}
/** A step already said why. */
class Said extends Error {}

async function typedLine(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
  try {
    return await new Promise<string>((resolve, reject) => {
      const stop = () => reject(new Ended(`Stopped. ${AGAIN}`));
      terminal.once("SIGINT", stop);
      terminal.once("close", stop);
      terminal.question(question).then(resolve, stop);
    });
  } finally { terminal.close(); }
}

function parse(args: readonly string[], home: string) {
  const given = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!, value = args[i + 1];
    if (!["--relay", "--preview", "--profile"].includes(flag) || !value || given.has(flag)) return null;
    given.set(flag, value);
  }
  const relay = given.get("--relay"), lease = given.get("--preview"), root = given.get("--profile") ?? firstFolder(home);
  return relay && lease && isPlace(lease) && root && isAbsolute(root) ? { relay, lease, root } : null;
}

export async function runSetup(args: readonly string[], deps: SetupDeps = {}): Promise<number> {
  const say = deps.out ?? (line => console.log(line)), home = deps.home ?? homedir(), platform = deps.platform ?? process.platform;
  const place = parse(args, home);
  if (!place) { say(SETUP_USAGE); return args[0] === "--help" ? 0 : 2; }
  if (!deps.ask && (!process.stdin.isTTY || !process.stdout.isTTY)) { say("zeros setup asks a few questions, so it needs a terminal."); return 2; }
  try {
    return await new Setup({ ...place, launcher: deps.launcher === undefined ? installedLauncher() : deps.launcher, say, home, platform, cwd: deps.cwd ?? process.cwd(), ask: deps.ask ?? typedLine, store: deps.store ?? {}, connectingMs: deps.connectingMs ?? CONNECTING_MS, appMs: deps.appMs ?? APP_MS }, { ...steps, ...deps }).run() ? 0 : 1;
  } catch (error) {
    if (error instanceof Said) say(`Not finished. ${AGAIN}`);
    else say(error instanceof Ended || error instanceof HostUpdatingError ? error.message : `${fileProblem(error) ?? "Something went wrong here."} ${AGAIN}`);
    return 1;
  }
}

type Place = { launcher: string | null; relay: string; lease: string; root: string; say: (line: string) => void; home: string; cwd: string; platform: NodeJS.Platform;
  ask: (question: string) => Promise<string>; store: HostUnlockStoreDeps; connectingMs: number; appMs: number };

class Setup {
  private root: string;
  /** Nobody types or sees these: the keys made from them are what the commands use later. */
  private readonly phrase = randomBytes(32).toString("base64url");
  private sleeps = false;

  constructor(private readonly at: Place, private readonly does: SetupSteps) { this.root = at.root; }

  /** Whether it is all done. */
  async run(): Promise<boolean> {
    const { say } = this.at;
    const running = await this.computer();
    await this.signIn();
    if (this.marker() === SERVICE_EXIT.ended) {
      if (await enrollmentOf(this.root)) await this.release();
      clearServiceMarker(this.root);
    }
    await this.enroll();
    const git = this.does.git();
    if (git) await this.repositories();
    // One that somebody runs in a terminal ends with it. The next step says so.
    const linux = this.at.platform === "linux", alone = linux && this.does.alone(), stays = !linux || alone || this.does.keep();
    const served = running && there(join(this.root, SERVICE_CONFIG_FILE)) || await this.serve();
    if (alone) say(ALONE);
    else if (linux && stays) say("This computer stays connected after you sign out.");
    if (served && git) {
      await this.app();
      if (!await this.devices() || await this.yes("Connect another device?")) await this.connect();
    }
    await this.claude();
    const notes = await this.notes(git, stays, alone);
    say(git ? "Done." : `Not finished: Git is missing. ${GET_GIT[this.at.platform] ?? "Install it from your system's packages"}, then run zeros setup again.`);
    this.name();
    if (notes.length) say(["Worth knowing:", ...notes.flatMap(note => note.split("\n")).map(line => `  ${line}`)].join("\n"));
    return git;
  }

  private async yes(question: string, otherwise = false) {
    const typed = (await this.at.ask(`${question} [${otherwise ? "Y/n" : "y/N"}] `)).trim().toLowerCase();
    return typed ? typed === "y" || typed === "yes" : otherwise;
  }
  private profile() { return ["--profile", this.root]; }
  private place() { return ["--preview", this.at.lease]; }
  /** Runs one of the other commands. What it reports on the way is only said when it fails. */
  private async quietly(run: (io: { out(line: string): void; err(line: string): void }) => Promise<number>): Promise<number> {
    const said: string[] = [], note = (line: string) => { said.push(line); };
    const code = await run({ out: note, err: note });
    if (code !== 0) for (const line of said) this.at.say(line);
    return code;
  }
  private async must(run: Parameters<Setup["quietly"]>[0]) { if (await this.quietly(run) !== 0) throw new Said(); }

  /** Whether this computer's host runs. Its folder and its key exist afterwards. */
  private async computer(): Promise<boolean> {
    const { say, store } = this.at, { root, next } = latest(this.root);
    this.root = root;
    if (!there(root)) { await this.create(); return false; }
    this.root = canonicalHostPath(root);
    if (await this.hosts()) { await this.ownOnly(); return true; }
    if (await this.opens()) { await this.ownOnly(); return false; }
    // One that was never added has nothing to keep.
    const added = await enrollmentOf(this.root).catch(() => null), kept = added ? this.kept() : [];
    if (added) {
      say(LOST);
      if (!await this.yes("Add it again?")) throw new Ended("Nothing was changed.");
      if (there(join(this.root, SERVICE_CONFIG_FILE))) await this.quietly(io => this.does.service(["disable", ...this.profile()], { io, store }));
    }
    this.root = next;
    await this.create();
    for (const { repositoryId, root: folder, github } of kept)
      await this.quietly(io => this.does.repositories(["repositories", "approve", repositoryId, folder, ...(github ? [github] : []), ...this.profile()], { io }));
    return false;
  }
  private async ownOnly() {
    if ((await enrollmentOf(this.root))?.kind === "organization") throw new Ended("This computer belongs to an organization. Its administrators choose who uses it, with zeros host people.");
  }
  private kept() {
    const profile = openHostProfile({ root: this.root });
    try {
      return new HostRepositories(profile.hostDb, { profileRoot: profile.layout.root, desktopRoots: profile.desktopRoots }).list().filter(row => row.state === "approved");
    } catch { return []; } finally { profile.release(); }
  }
  private async opens(): Promise<boolean> {
    const profile = openHostProfile({ root: this.root });
    try {
      if (!readHostIdentity(profile.hostDb)) return false;
      const loaded = await storedUnlockFor(profile, this.at.store);
      if (loaded.ok) { loaded.key.fill(0); return true; }
      // A key store that doesn't answer yet still has it.
      if (loaded.kind !== "permanent") throw new Ended(`${loaded.message} ${AGAIN}`);
      return false;
    } finally { profile.release(); }
  }
  private async create() {
    const { say, store, home, platform } = this.at;
    if (platform === "darwin" && builtPlace && there(join(home, builtPlace.place === "production" ? ".zeros" : `.zeros-${builtPlace.place}`))) say("The Zeros app on this Mac goes on as before. This computer then also stands there, under Settings › Machines.");
    if (!there(dirname(this.root))) mkdirSync(dirname(this.root), { recursive: true, mode: 0o700 });
    this.root = canonicalHostPath(this.root);
    await this.must(io => this.does.init(["init", ...this.profile()], { io, secret: async () => this.phrase, prompt: async () => "y", unlockStore: store }));
    const storage = storedHostUnlock(this.root, store);
    if (!storage) throw new Ended("This computer couldn't keep the key of its connection.");
    if (storage === "user-file") say(KEY_FILE);
  }

  private async signIn() {
    const { say, home, lease, store } = this.at, name = lease.replace("/", "-");
    const account = (words: string[]) => this.does.account([...words, ...this.place()], { home, out: say, secret: async () => this.phrase, store }, undefined, { storedKeys: true });
    const login = async () => {
      if (await account(["login"]) !== 0) throw new Said();
      await this.must(io => this.does.account(["login", "unlock-key", "store", ...this.place()], { home, out: io.out, secret: async () => this.phrase, store }));
    };
    const vault = await openAccountVault(home, name);
    let has: boolean;
    try { has = vault.exists(); } finally { vault.release(); }
    if (!has) return login();
    if (!storedVaultKey(home, name, store)) {
      say("You signed in here earlier with a phrase. To go on, sign in again. Copies of Cloud workspaces on this computer then stop until you connect them again.");
      if (!await this.yes("Sign in again?")) throw new Ended("Nothing was changed.");
      const held = accountVault(home, name);
      try { held.remove(); } finally { held.release(); }
      return login();
    }
    if (await this.quietly(io => this.does.account(["whoami", ...this.place()], { home, out: io.out, store }, undefined, { storedKeys: true })) === 0) return;
    // It removes a sign-in that has ended.
    const after = await openAccountVault(home, name);
    try { has = after.exists(); } finally { after.release(); }
    if (has) throw new Said();
    await login();
  }

  private async release() {
    this.at.say("This computer was removed in Zeros. It is added again.");
    await this.must(io => this.does.enroll(["release", "--this-computer-only", ...this.profile()], io));
  }
  private async enroll() {
    const { say, ask, home, store } = this.at, added = await enrollmentOf(this.root);
    if (added) {
      // Only devices of that account are let in, so a line to paste would lead nowhere.
      if (added.owner && await this.other(added.owner))
        throw new Ended("This computer was added with another Zeros account. Sign in with that one: run zeros logout, then zeros setup.");
      return;
    }
    say("This computer is added to your own account.");
    const own = nameForSetup(this.at.platform);
    for (;;) {
      const typed = (await ask(`What should this computer be called? [${own}] `)).trim() || own, name = RemoteDeviceNameSchema.safeParse(typed);
      if (!name.success || typed.startsWith("--")) { say("Use up to 64 letters, digits and spaces."); continue; }
      return this.must(io => this.does.enroll(["enroll", "--personal", "--name", name.data, ...this.place(), ...this.profile()],
        { ...io, unlockStore: store, storedKeys: true, account: { home, store } }));
    }
  }

  /** Whether somebody else is signed in here. Unsaid when Zeros doesn't answer. */
  private async other(owner: string): Promise<boolean> {
    const { home, store } = this.at;
    let mine: string | undefined;
    await this.does.account(["whoami", ...this.place()], { home, out: () => {}, store }, async account => { mine = account.accountId; return 0; }, { storedKeys: true }).catch(() => {});
    return !!mine && mine !== owner;
  }

  private async list() {
    const online = await this.does.admin(this.root, { op: "repositories.list" }).catch(error => { if (error instanceof HostNotRunningError) return null; throw error; });
    if (online) return online.ok && "repositories" in online ? online.repositories : [];
    const profile = openHostProfile({ root: this.root });
    try { return new HostRepositories(profile.hostDb, { profileRoot: profile.layout.root, desktopRoots: profile.desktopRoots }).list(); } finally { profile.release(); }
  }
  private async repositories() {
    const { say, ask, home, cwd } = this.at, parent = copiesFolder(home), copies = `copy into ~/${basename(parent)}`;
    for (;;) {
      const known = await this.list(), usable = known.filter(row => row.state === "approved"), here = checkoutAt(cwd);
      // A home folder under Git holds this computer's own folder too, and is refused.
      const suggested = here && !this.root.startsWith(here + sep) && !usable.some(row => row.root === here) ? here : null;
      if (usable.length) say(`Zeros uses ${usable.map(row => row.repositoryId).join(", ")} here.`);
      const typed = (await ask(usable.length ? `Another repository? A folder, an address to ${copies}, or Enter for none: `
        : `Which repository should Zeros use here?\nType a folder on this computer, or an address to copy, ${EXAMPLE}.\n${suggested ? `Press Enter for ${suggested}: ` : ""}`)).trim();
      if (!typed && usable.length) return;
      const chosen = chosenRepository(typed || suggested || "", home, cwd);
      if (chosen.kind === "neither") { say(typed ? `Give a folder on this computer or an address, ${EXAMPLE}.` : "It needs one repository to go on."); continue; }
      const folder = chosen.kind === "folder" ? chosen.folder : await this.copy(chosen.source, parent);
      if (!folder) continue;
      const repositoryId = freeId(folder, new Set(known.map(row => row.repositoryId))), notes: string[] = [];
      const code = await this.does.repositories(["repositories", "approve", repositoryId, folder, ...this.profile()], { io: { out: line => notes.push(line), err: say } });
      if (code !== 0) continue;
      const github = notes.map(line => / repositories github \S+ (\S+) --profile /.exec(line)?.[1]).find(Boolean);
      if (github && await this.yes(`Pushes and pull requests go to ${github} on GitHub?`, true))
        await this.quietly(io => this.does.repositories(["repositories", "github", repositoryId, github, ...this.profile()], { io }));
    }
  }
  private async copy(source: Parameters<typeof copyRepository>[0], parent: string): Promise<string | null> {
    const { say } = this.at;
    say(`Copying ${source.url} into ${parent}…`);
    const copied = await this.does.copy(source, parent);
    if (copied && "folder" in copied) return copied.folder;
    say(copied ? `There is already a folder ${copied.taken}, and nothing was written into it. Give that folder, or move it first.`
      : "It couldn't be copied, and nothing of it was left. If it is private, sign Git in on this computer first, or give its SSH address.");
    return null;
  }

  private async hosts() {
    const state = await this.does.admin(this.root, { op: "status" }).catch(error => { if (error instanceof HostNotRunningError) return null; throw error; });
    if (state?.ok && "status" in state && state.status.updating) throw new HostUpdatingError();
    return state?.ok && "status" in state && state.status.services.relay ? state.status : null;
  }
  private marker(): number | null {
    const profile = openHostProfileIfFree(this.root);
    if (!profile) return null;
    try { return readServiceMarker(this.root, readHostIdentity(profile.hostDb)!.profileId)?.code ?? null; } finally { profile.release(); }
  }

  /** Reserves the computer's place at the Relay and lets the system keep the host running. */
  private async serve(after?: "removal" | "room"): Promise<boolean> {
    const { say, relay, home, store, platform } = this.at;
    if (after !== "room") say("Connecting this computer to Zeros…");
    const online = new AbortController(), never: RelayHostDeps["lines"] = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };
    let reached = false, stopped = false;
    let retry: "removal" | "room" | undefined;
    const stop = () => { stopped = true; online.abort(); }, late = setTimeout(() => online.abort(), this.at.connectingMs);
    process.once("SIGINT", stop);
    const code = await this.quietly(async ({ err }) => {
      const ended = await this.does.relay(["--relay", relay, ...this.profile(), ...this.place()], {
        out: err, err, lines: never, signal: online.signal, storedKeys: true, unlockStore: store, account: { home, store },
        online: () => { reached = true; online.abort(); },
        sleeps: line => { if (!this.sleeps) say(line); this.sleeps = true; },
      });
      // Removal can cost the room too. Once Relay has marked it expired, a
      // fresh start with --preview can register it. Keep only the final error.
      if (ended === SERVICE_EXIT.ended && !after) retry = "removal";
      if (ended === SERVICE_EXIT.relayRoomGone && after !== "room") retry = "room";
      if (retry) return 0;
      return ended || (reached || stopped ? 0 : SERVICE_EXIT.retryLater);
    }).finally(() => { clearTimeout(late); process.off("SIGINT", stop); });
    if (stopped && !reached) throw new Ended(`Stopped. ${AGAIN}`);
    if (retry === "removal") {
      await this.release();
      await this.enroll();
    }
    if (retry) return this.serve(retry);
    if (!reached && online.signal.aborted) say(`It didn't connect within a minute. ${MAY_BE}`);
    if (code !== 0 || !reached) throw new Said();
    if (there(join(this.root, SERVICE_CONFIG_FILE))) await this.must(io => this.does.service(["start", ...this.profile()], { io, store }));
    else {
      await this.must(io => this.does.service(["enable", ...this.profile(), "--relay", relay, "--terminal"], { io, store }));
      if (platform === "darwin") say(background(this.does.signer()));
    }
    for (const from = performance.now(); performance.now() - from < SERVING_MS; await sleep(500)) if (await this.hosts()) return true;
    await this.does.service(["status", ...this.profile()], { io: { out: say, err: say }, store });
    throw new Said();
  }

  private async called(): Promise<string | undefined> {
    const { home, store, lease } = this.at, added = await enrollmentOf(this.root).catch(() => null);
    return enrolledName(added?.machineId, { home, store, place: lease, account: this.does.account });
  }
  /** Whether every device here has the full terminal, which is the system's own shell. */
  private async allFull(): Promise<boolean> {
    const said = await this.does.admin(this.root, { op: "grants.list" }).catch(() => null), now = Date.now();
    const devices = said?.ok && "grants" in said ? said.grants.filter(row => row.revokedAt === undefined && !(row.expiresAt !== undefined && row.expiresAt <= now)) : [];
    return devices.length > 0 && devices.every(row => row.fullTerminal);
  }
  private async devices(): Promise<number> { return (await this.hosts())?.controllers.active ?? 0; }
  /** The Zeros app on this Mac adds a computer that it finds beside it, without a line. */
  private async app() {
    const { say, platform, appMs } = this.at;
    if (platform !== "darwin" || !this.does.app() || await this.devices()) return;
    say("Waiting for the Zeros app on this Mac…");
    for (const from = performance.now(); performance.now() - from < appMs; await sleep(500)) if (await this.devices()) return say("The Zeros app on this Mac has it already.");
  }
  private async connect() {
    const { say, ask } = this.at;
    let unused = false;
    const name = await this.called();
    say(`On your Mac, open Zeros › Settings › Machines and press Add beside ${name ?? "this computer"}. Or press Add machine and paste this line:`);
    const code = await this.does.invite(this.profile(), { out: line => { say(line); say(ONCE); }, err: line => { if (line === PAIRING_ENDED) unused = true; else say(line); }, prompt: ask, everything: true, name });
    if (code === 0) return;
    if (code === SERVICE_EXIT.ended) throw new Ended(AGAIN);
    if (unused && await this.devices()) return say("Nobody used the line, but a device is connected already. For another one, run zeros setup again.");
    if (unused) say(PAIRING_ENDED);
    throw new Said();
  }

  private name() {
    const { say, home, launcher } = this.at;
    if (!launcher) return;
    if (addStartFile(launcher, { home })) say("From now on you can type zeros.");
    else if (commandHere(launcher, { home }) !== "zeros") say(`To use it again: ${commandHere(launcher, { home })}`);
  }
  private async claude() {
    const { say, home } = this.at;
    if (!this.does.fromNpm() || !(await this.does.agents(home)).includes("claude")) return;
    say("Loading Claude's library from npm, by Anthropic…");
    try { await this.does.library({ home }); } catch (error) { say(new ClaudeLibraryError(error).message); }
  }
  /** It works without these. */
  private async notes(git: boolean, stays: boolean, alone: boolean): Promise<string[]> {
    const { platform } = this.at, lines: string[] = [];
    if (git && !(await this.does.author(this.at.home))) lines.push(GIT_NAME);
    if (platform === "win32") {
      lines.push(SIGNED_IN);
      // The app can't open a sign-in there yet, and whoever sets it up sits before it now.
      if (!await this.does.signedIn(this.at.home).catch(() => true))
        lines.push(`No agent is signed in here yet. For Claude: ${(await this.does.agents(this.at.home)).includes("claude") ? "" : "zeros agents install claude, then "}zeros agents login claude`);
    }
    if (platform === "linux") {
      const terminals = await this.does.terminals(this.root);
      if (terminals && !await this.allFull()) lines.push(terminals);
      if (!stays) lines.push(`To stay connected after you sign out, and after a restart: sudo loginctl enable-linger ${userInfo().username}`);
      if (alone) lines.push(`Updates don't come by themselves here. To get them: ${INSTALL}`);
    }
    return lines;
  }
}

function openHostProfileIfFree(root: string) {
  if (!existsSync(root)) return null;
  try { return openHostProfile({ root }); } catch (error) { if (error instanceof HostUpdatingError) throw error; return null; }
}
