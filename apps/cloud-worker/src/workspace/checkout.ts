import { spawn } from "node:child_process";
import { lstat, mkdir, readdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { workerChildEnvironment, mergeGitEnvironment } from "../drivers/shared/agent-environment";
import { WorkspaceError, type WorkerConfig } from "./scope";
import { measureStartup, recordStartupTiming, type StartupTimingObserver } from "../startup-timings";
import { operationEnvironment } from "../sharing/operation-environment";
import { CloudV2CheckoutFailureSchema, type CloudV2CheckoutFailure } from "@zeros/protocol/cloud-v2-relay";

export interface CheckoutRefresh {
  readonly mayFastForward: boolean;
  readonly runtimeBusy?: boolean;
  start(): Promise<void>;
  /** Refuse future automatic moves; join one already admitted before work starts. */
  touch(): Promise<void>;
  /** Stop must join Git and its children before the VM disk is checkpointed. */
  dispose(): Promise<void>;
}
/** keptBranch: HEAD stayed on another branch holding work (an agent's switch); the worker reports the real branch. */
export type CheckoutResult = { createdBranch: boolean; keptBranch?: true; unborn?: boolean; refresh?: CheckoutRefresh };
type Git = (args: string[], signal?: AbortSignal) => Promise<string>;

/** Closed values only: the step is the Git subcommand, the reason a class read from Git's stderr, never its text. */
export type CheckoutFailure = CloudV2CheckoutFailure;
type CheckoutStep = CheckoutFailure["step"];
type CheckoutReason = CheckoutFailure["reason"];
const GIT_STEPS: readonly string[] = CloudV2CheckoutFailureSchema.shape.step.options.filter(step => step !== "other" && step !== "prepare");

const REASONS: ReadonlyArray<readonly [CheckoutReason, RegExp]> = [
  ["local_changes", /local changes to the following files would be overwritten|commit your changes or stash them/i],
  ["untracked_files", /untracked working tree files would be (?:overwritten|removed)/i],
  ["unmerged_index", /resolve your current index first|you have unmerged paths|needs merge/i],
  ["index_locked", /\.lock'?: File exists|index\.lock/i],
  ["already_exists", /already exists/i],
  ["auth_failed", /authentication failed|could not read (?:username|password)|terminal prompts disabled|permission denied|returned error: 40[13]/i],
  ["remote_unreachable", /could not resolve host|unable to access|failed to connect|connection (?:refused|timed out|reset)|does not appear to be a git repository|repository .{0,200} not found/i],
  ["missing_ref", /invalid reference|not a commit|unknown revision|couldn't find remote ref|did not match any|not a valid object name|needed a single revision|invalid upstream/i],
];
const classify = (stderr: string): CheckoutReason => REASONS.find(([, pattern]) => pattern.test(stderr))?.[0] ?? "unknown";
const gitStep = (args: string[]): CheckoutStep => GIT_STEPS.includes(args[0] ?? "") ? args[0] as CheckoutStep : "other";

/** The closed cause a failed checkout step carries, or `prepare`/`invalid_state` for the worker's own refusals. */
export function checkoutFailureOf(error: unknown): CheckoutFailure {
  const value = (error as { checkoutFailure?: CheckoutFailure } | undefined)?.checkoutFailure;
  return value ?? { step: "prepare", reason: "invalid_state" };
}
const checkoutError = (code: string, message: string, error: unknown) =>
  Object.assign(new WorkspaceError(code, message), { checkoutFailure: checkoutFailureOf(error) });

/** No shell or stderr in errors: stderr is read, bounded, only to name a closed reason. Background Git owns a
 * process group so a cancelled fetch cannot leave a remote helper writing the checkout at Stop. */
export function checkoutGit(cwd: string, environment: NodeJS.ProcessEnv, timeoutMs = 120_000, options: { credentials?: false } = {}): Git {
  // Activated: the bootstrap lease's person and context (team sharing); none otherwise.
  const operation = operationEnvironment.getStore();
  const env = operation ? workerChildEnvironment(undefined, mergeGitEnvironment(environment, operation.git), {}, operation.zeros) : workerChildEnvironment(undefined, environment);
  if (options.credentials === false) withoutCredentials(env);
  return (args, signal) => new Promise((resolve, reject) => {
    const step = gitStep(args);
    const failure = (code: number, reason: CheckoutReason) =>
      Object.assign(new Error("Git command failed."), { code, checkoutFailure: { step, reason } satisfies CheckoutFailure });
    if (signal?.aborted) { reject(failure(-1, "cancelled")); return; }
    const child = spawn("git", args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let failed: CheckoutReason | undefined, bytes = 0, stderr = "", escalation: ReturnType<typeof setTimeout> | undefined;
    const chunks: Buffer[] = [];
    const kill = (value: NodeJS.Signals) => { if (child.pid) { try { process.kill(-child.pid, value); } catch { /* Already exited. */ } } };
    const cancel = (reason: CheckoutReason) => {
      failed ??= reason; kill("SIGTERM");
      escalation ??= setTimeout(() => kill("SIGKILL"), 2000); escalation.unref();
    };
    const timeout = setTimeout(() => cancel("timeout"), timeoutMs); timeout.unref();
    const aborted = () => cancel("cancelled");
    signal?.addEventListener("abort", aborted, { once: true });
    if (signal?.aborted) aborted();
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) cancel("output_limit");
      else chunks.push(chunk);
    });
    // Drained to the end so Git never blocks on a full pipe; only the first 8 KiB is classified.
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 8192) stderr += chunk.toString("utf8", 0, 8192 - stderr.length); });
    child.once("error", () => { failed ??= "spawn_failed"; });
    child.once("close", code => {
      if (failed) kill("SIGKILL");
      clearTimeout(timeout); clearTimeout(escalation); signal?.removeEventListener("abort", aborted);
      if (failed || code !== 0) reject(failure(code ?? -1, failed ?? classify(stderr)));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

/** A child that can't ask for a credential: no askpass, no broker socket, no configured helper and no prompt. */
function withoutCredentials(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) if (/^(GIT_ASKPASS|SSH_ASKPASS|GH_ZEROS_BROKER_SOCKET|GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+))$/.test(name)) delete env[name];
  env.GIT_TERMINAL_PROMPT = "0";
}

class BackgroundRefresh implements CheckoutRefresh {
  private readonly controller = new AbortController();
  private operation?: Promise<void>;
  private updating?: Promise<void>;
  private touched = false;
  private running = false;
  get runtimeBusy(): boolean { return this.running; }

  constructor(readonly mayFastForward: boolean, private readonly run: Git,
    private readonly branch: string, private readonly follow: string, private readonly startCommit: string | undefined,
    private readonly timing?: StartupTimingObserver) {}

  start(): Promise<void> {
    // Refresh failure is never a workspace/configuration failure.
    if (this.operation) return this.operation;
    this.running = true;
    return this.operation = this.refresh().catch(() => {}).finally(() => { this.running = false; });
  }

  touch(): Promise<void> {
    this.touched = true;
    // The network step never holds up work. Only a local move already admitted
    // before this activity must finish before a tool can touch the checkout.
    return this.updating?.catch(() => {}) ?? Promise.resolve();
  }

  async dispose(): Promise<void> {
    this.touched = true; this.controller.abort(); await this.operation;
  }

  private async refresh(): Promise<void> {
    const started = performance.now();
    // Auto-maintenance may detach its own process after fetch exits. Keep all
    // refresh work within the process group Stop can cancel and join.
    try { await this.run(["fetch", "--no-auto-maintenance", "origin"], this.controller.signal); }
    finally { recordStartupTiming("worker_checkout_fetch", started, this.timing); }
    if (!this.mayFastForward || this.touched || this.controller.signal.aborted) return;
    this.updating = this.fastForward();
    try { await this.updating; } finally { this.updating = undefined; }
  }

  private async fastForward(): Promise<void> {
    const run = (args: string[]) => this.run(args, this.controller.signal);
    if ((await run(["symbolic-ref", "--quiet", "HEAD"])).trim() !== `refs/heads/${this.branch}`) return;
    if ((await run(["rev-parse", "HEAD"])).trim() !== this.startCommit) return;
    const target = (await run(["rev-parse", "--verify", `refs/remotes/origin/${this.follow}^{commit}`])).trim();
    if (target === this.startCommit || (await run(["status", "--porcelain", "--untracked-files=no"])).trim()) return;
    await run(["merge-base", "--is-ancestor", this.startCommit!, target]);
    if (this.touched || this.controller.signal.aborted) return;
    // Git also refuses an untracked-file collision or a non-fast-forward.
    await run(["merge", "--ff-only", "--no-edit", target]);
  }
}

/** Run only for the first config in a worker process. Existing branches and
 * dirty files remain owned by the user; Git refuses an unsafe switch itself. */
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
/** Generous for a large repository; Stop still cancels it through the process group. */
const CLONE_TIMEOUT_MS = 15 * 60_000;

/**
 * A repository after the first of a workspace of several that is not on disk
 * yet, cloned into its folder. That happens when a shared-execution create (or
 * one from a Cloud Computer that holds only the first repository) had no
 * project build to fork. Git asks the broker for this repository's own token by
 * name (credential.useHttpPath); activated, it runs as the starter, from the
 * bootstrap lease. An existing checkout is left alone, and a folder that holds
 * anything else is never cloned over. True when it cloned.
 */
export function fixtureGitEnvironment(base: NodeJS.ProcessEnv, repository: string,
  fixture: NonNullable<WorkerConfig["workspace"]["devFixture"]>, author = true): NodeJS.ProcessEnv {
  const settings = [
    [`url.${fixture.url}.insteadOf`, `https://github.com/${repository}.git`],
    [`http.${fixture.url}/.extraHeader`, `Authorization: Bearer ${fixture.capability}`],
    [`http.${fixture.url}/.followRedirects`, "false"],
    ...(author ? [["user.name", "Zeros Dev Fixture"], ["user.email", "fixture@zeros.example"]] : []),
  ];
  const env: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(settings.length) };
  settings.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return mergeGitEnvironment(base, env);
}

export async function cloneMissingCheckout(workspace: WorkerConfig["workspace"], repository: string, gitEnvironment: NodeJS.ProcessEnv = {},
  origin = `https://github.com/${repository}.git`): Promise<boolean> {
  if (!REPOSITORY.test(repository)) throw new WorkspaceError("VALIDATION_FAILED", "Invalid repository.");
  const present = await lstat(`${workspace.checkoutPath}/.git`).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (present) return false;
  const contents = await readdir(workspace.checkoutPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (contents.length) throw new WorkspaceError("WORKSPACE_UNAVAILABLE", "This repository's folder already holds other files.");
  const parent = dirname(workspace.checkoutPath);
  await mkdir(parent, { recursive: true });
  try {
    await checkoutGit(parent, gitEnvironment, CLONE_TIMEOUT_MS)(
      ["clone", "--quiet", "--no-recurse-submodules", "--template=", "--origin", "origin", "--", origin, workspace.checkoutPath]);
  } catch (error) { throw checkoutError("WORKSPACE_UNAVAILABLE", "This repository could not be cloned. Check that its GitHub connection can read it.", error); }
  return true;
}

/** `owned`: this disk may hold saved worker state (absent: treated as owned); only a first boot may move an existing
 * continued branch. `resumed`: that state names this workspace, the only case where HEAD's branch is kept over a
 * missing stored branch, and `false` never keeps it. */
export async function prepareCheckout(workspace: WorkerConfig["workspace"], gitEnvironment: NodeJS.ProcessEnv = {}, timing?: StartupTimingObserver,
  options: { owned?: boolean; resumed?: boolean } = {}): Promise<CheckoutResult> {
  const run = checkoutGit(workspace.checkoutPath, gitEnvironment), { branch, baseBranch, baseCommit, sourceExisting } = workspace;
  // Every Git command below runs in the checkout; without it each fails, which read as an invalid branch name.
  if (!await stat(workspace.checkoutPath).then(found => found.isDirectory(), () => false))
    throw new WorkspaceError("CHECKOUT_MISSING", "The workspace's repository checkout is missing.");
  for (const name of [branch, baseBranch]) {
    if (name.startsWith("-")) throw new WorkspaceError("VALIDATION_FAILED", "Invalid workspace branch.");
    try { await run(["check-ref-format", `refs/heads/${name}`]); }
    catch { throw new WorkspaceError("VALIDATION_FAILED", "Invalid workspace branch."); }
  }
  if (baseCommit !== undefined && !/^[0-9a-f]{40}$/.test(baseCommit)) throw new WorkspaceError("VALIDATION_FAILED", "Invalid workspace base commit.");
  try {
    const exists = await run(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, (error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === 1) return false;
      throw error;
    });
    const branchRef = `refs/heads/${branch}`;
    const current = await run(["symbolic-ref", "-q", "HEAD"]).then(value => value.trim(), () => "");
    const unborn = !exists && current && !await run(["rev-parse", "--verify", "--quiet", "HEAD"]).then(() => true, () => false);
    if (!exists && !current) {
      const archivedRef = `refs/zeros/archived/${branch}`;
      const restoredRef = "refs/zeros/restored-head";
      const refs = await run(["for-each-ref", "--format=%(refname) %(objectname)", archivedRef, restoredRef]);
      const anchors = refs.trim().split("\n").map(line => line.split(" "))
        .filter(([ref]) => ref === archivedRef || ref === restoredRef);
      if (anchors.length) {
        const head = (await run(["rev-parse", "--verify", "HEAD"])).trim();
        const matching = anchors.filter(([, oid]) => oid === head);
        if (!matching.length) throw new Error("Detached checkout no longer matches its saved head.");
        await run(["switch", "--no-track", "-c", branch, head]);
        for (const [ref] of matching) await run(["update-ref", "--no-deref", "-d", ref!, head]);
        return { createdBranch: false };
      }
    }
    if (unborn) {
      if (current === branchRef) {
        // A resumed empty workspace owns its index and worktree even if origin now has commits.
        return { createdBranch: false, unborn: true, refresh: new BackgroundRefresh(false, run, branch, baseBranch, undefined, timing) };
      }
      if (baseCommit === undefined && !(await run(["ls-remote", "--refs", "origin"])).trim()) {
        await measureStartup("worker_checkout_switch", () => run(["symbolic-ref", "HEAD", branchRef]), timing);
        return { createdBranch: true, unborn: true };
      }
    }
    if (current.startsWith("refs/heads/") && current !== branchRef && !unborn && options.owned !== false && options.resumed !== false && (exists || options.resumed === true)
      && await holdsWork(run, exists ? branchRef : `refs/remotes/origin/${sourceExisting ? branch : baseBranch}`))
      return { createdBranch: false, keptBranch: true, refresh: new BackgroundRefresh(false, run, branch, sourceExisting ? branch : baseBranch, undefined, timing) };
    let pinned = false, startCommit: string | undefined;
    if (sourceExisting) return await continueSource(run, { branch, branchRef, baseCommit, exists, current, owned: options.owned !== false }, timing);
    if (!exists) {
      const baseRef = `refs/remotes/origin/${baseBranch}`;
      const hasPinned = () => baseCommit !== undefined
        ? run(["cat-file", "-e", `${baseCommit}^{commit}`]).then(() => true, () => false)
        : Promise.resolve(false);
      const readBase = () => run(["rev-parse", "--verify", `${baseRef}^{commit}`]).then(value => value.trim(), () => undefined);
      pinned = await hasPinned();
      startCommit = pinned ? baseCommit : await readBase();
      if (!startCommit) {
        await measureStartup("worker_checkout_fetch", () => run(["fetch", "--no-auto-maintenance", "--no-tags", "origin",
          `+refs/heads/${baseBranch}:${baseRef}`]), timing);
        pinned = await hasPinned();
        startCommit = pinned ? baseCommit : await readBase();
      }
      if (!startCommit) throw new Error("Missing workspace base.");
    }
    // A resumed disk already has its branch checked out. A no-op switch would
    // still refresh the whole index, which is slow on a freshly restored disk.
    await measureStartup("worker_checkout_switch", () => !exists
      ? run(["switch", "--no-track", "-c", branch, startCommit!])
      : current === branchRef ? Promise.resolve("") : run(["switch", "--", branch]), timing);
    return { createdBranch: !exists, refresh: new BackgroundRefresh(!exists && !pinned, run, branch, baseBranch, startCommit, timing) };
  } catch (error) { throw checkoutError("WORKSPACE_UNAVAILABLE", "Could not prepare the workspace branch. Existing work has been retained.", error); }
}

/** HEAD carries work a switch would hide or refuse over: changed tracked files, or commits `against` lacks. Only a
 * disk holding this workspace's own state reaches here; a build's or another workspace's checkout is still moved, so
 * an install step's edit never keeps a new workspace on the default branch. */
async function holdsWork(run: Git, against: string): Promise<boolean> {
  if ((await run(["status", "--porcelain", "--untracked-files=no"])).trim()) return true;
  return !await run(["merge-base", "--is-ancestor", "HEAD", against]).then(() => true, () => false);
}

/** An existing GitHub branch (a picked branch or pull request head), continued under its own name and following
 * origin/<branch>, never the base. A missing branch starts from the recorded head (baseCommit) only when that is at
 * or ahead of a freshly read origin/<branch>: a pin an older control plane took from the target is ignored. A branch the disk
 * already holds is moved only on this workspace's first boot there (a Cloud Computer build or a rebuild left it),
 * and only when it is clean and fully published; otherwise only a missing upstream is put back. */
async function continueSource(run: Git, input: { branch: string; branchRef: string; baseCommit: string | undefined; exists: boolean; current: string; owned: boolean },
  timing?: StartupTimingObserver): Promise<CheckoutResult> {
  const { branch, branchRef, baseCommit, exists, current, owned } = input;
  const remoteRef = `refs/remotes/origin/${branch}`;
  const read = (ref: string) => run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).then(value => value.trim() || undefined, () => undefined);
  const ancestor = (older: string, newer: string) => run(["merge-base", "--is-ancestor", older, newer]).then(() => true, () => false);
  const fetch = () => measureStartup("worker_checkout_fetch", () => run(["fetch", "--no-auto-maintenance", "--no-tags", "origin",
    `+${branchRef}:${remoteRef}`]), timing);
  const track = async (always: boolean) => {
    if (!always && await run(["config", "--get", `branch.${branch}.merge`]).then(() => true, () => false)) return;
    await run(["config", `branch.${branch}.remote`, "origin"]);
    await run(["config", `branch.${branch}.merge`, branchRef]);
  };
  let start: string | undefined;
  if (!exists) {
    let remote = await read(remoteRef), pin = baseCommit !== undefined ? await read(baseCommit) : undefined;
    // The cached ref settles the start only with no recorded head or one at or ahead of it. Otherwise GitHub may have
    // moved either way (a push, or a rewind behind the cached tip), or the pin is the target's: read the branch again.
    if (!remote || (baseCommit !== undefined && !(pin && await ancestor(remote, pin)))) {
      await fetch().catch((error: unknown) => { if (!remote) throw error; });
      remote = await read(remoteRef); pin = baseCommit !== undefined ? await read(baseCommit) : undefined;
    }
    start = pin && remote && await ancestor(remote, pin) ? pin : remote;
    if (!start) throw new Error("Missing workspace source.");
    await measureStartup("worker_checkout_switch", () => run(["switch", "--no-track", "-c", branch, start!]), timing);
    await track(true);
    return { createdBranch: true, refresh: new BackgroundRefresh(true, run, branch, branch, start, timing) };
  }
  if (!owned) {
    await fetch().catch(() => {});
    const [target, tip] = await Promise.all([read(remoteRef), read(branchRef)]);
    const clean = !(await run(["status", "--porcelain", "--untracked-files=no"])).trim();
    const published = !!tip && !!(await run(["for-each-ref", "--count=1", "--contains", tip, "--format=%(refname)", "refs/remotes"])).trim();
    if (target && tip && clean && published) {
      if (target !== tip || current !== branchRef)
        await measureStartup("worker_checkout_switch", () => run(["switch", "--no-track", "-C", branch, target]), timing);
      await track(true);
      return { createdBranch: true, refresh: new BackgroundRefresh(true, run, branch, branch, target, timing) };
    }
  }
  await measureStartup("worker_checkout_switch", () => current === branchRef ? Promise.resolve("") : run(["switch", "--", branch]), timing);
  await track(false);
  return { createdBranch: false, refresh: new BackgroundRefresh(false, run, branch, branch, undefined, timing) };
}
