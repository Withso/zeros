import { createPrivateDirectory } from "../env/private-directory";
import { RemoteGithubProjectSchema } from "@zeros/protocol/remote-github";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, existsSync, lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { chmod, copyFile, mkdir, open, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { RemotePrincipalSchema } from "@zeros/protocol/remote-host";
import type { CheckoutWrite } from "../../../shared/remote-checkout-contract";
import { runGit, runGitRead } from "../git/git-exec";
import type { OwnSignIn } from "./own-git";
import { killTree } from "./process-tree";
import { workspaceBranch, type PublishedBranch } from "./published-branch";

const scope = RemotePrincipalSchema.extend({
  repositoryId: z.string().min(1).max(256),
  workspaceId: z.uuid().refine(id => id === id.toLowerCase()),
  bindingGeneration: z.int().positive(),
});
export type PublishScope = Omit<z.infer<typeof scope>, "repositoryId">;
export const publishBinding = z.strictObject({
  scope,
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("loopback"), port: z.int().min(1024).max(65535) }),
    z.strictObject({
      kind: z.literal("github"),
      owner: z.string().refine(owner => RemoteGithubProjectSchema.safeParse(owner + "/repo").success),
      name: z.string().refine(name => RemoteGithubProjectSchema.safeParse("owner/" + name).success),
      token: z.instanceof(Buffer).refine(key => key.length > 0 && key.length <= 4096),
    }),
  ]),
});
export type PublishBinding = z.infer<typeof publishBinding>;
type Transfer = Extract<CheckoutWrite, { operation: "git.fetch" | "git.push" }>;

const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
const oid = /^[0-9a-f]{40}$/;

/** Where a transfer was: looking at the repository, asking GitHub for the branch, fetching, pushing, or recording what GitHub has. */
export type TransferStep = "check" | "connect" | "fetch" | "push" | "track";
export type TransferStop = "access-changed" | "git-folder-refused" | "github-denied" | "github-unreachable" | "git-stopped" | "publish-refused" | "host-operation-failed";

/**
 * Why a transfer stopped, at which step, and in `detail` one closed word for how Git ended. None of it carries the access, a
 * URL, a name or Git's own text, so the computer's log may name all three. `nothingSent`: GitHub refused the push itself.
 */
export class TransferStopped extends Error {
  constructor(readonly reason: TransferStop, readonly step: TransferStep, readonly detail?: string, readonly nothingSent = false) {
    super("Git transfer unavailable");
  }
}

const DENIED = /Authentication failed|terminal prompts disabled|unable to get password|requested URL returned error: (401|403|404)|repository .*not found|Permission denied \(/i;
// Checked before the ones that blame the connection: a certificate this computer can't check isn't the internet's fault.
const CERTIFICATE = /error adding trust anchors|server certificate verification failed|SSL certificate problem/i;
const UNREACHABLE: ReadonlyArray<readonly [RegExp, string]> = [
  [/Could not resolve host/i, "no host"], [/Failed to connect to|Connection refused|No route to host|Network is unreachable/i, "refused"],
  [/Empty reply from server|Connection (?:reset|closed) by/i, "broken off"],
];
const UNKNOWN_HOST = /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i;

/** How a Git command ended, in closed words. Its own text stays here. */
export function gitEnding(error: unknown, step: TransferStep): unknown {
  if (error instanceof TransferStopped || typeof (error as { stderr?: unknown } | null)?.stderr !== "string") return error;
  const { stderr, code, killed } = error as { stderr: string; code?: unknown; killed?: boolean };
  const http = /requested URL returned error: (\d{3})/i.exec(stderr)?.[1], status = http ? "http " + http : undefined;
  // Before "connect" Git uses only this computer's own disk: a hang there isn't GitHub's.
  if (killed && code == null) return new TransferStopped(step === "check" ? "git-stopped" : "github-unreachable", step, "timeout");
  if (DENIED.test(stderr)) return new TransferStopped("github-denied", step, status);
  if (CERTIFICATE.test(stderr)) return new TransferStopped("git-stopped", step, "certificate");
  if (UNKNOWN_HOST.test(stderr)) return new TransferStopped("git-stopped", step, "unknown host");
  if (http?.startsWith("5")) return new TransferStopped("github-unreachable", step, status);
  const unreachable = UNREACHABLE.find(([pattern]) => pattern.test(stderr));
  if (unreachable) return new TransferStopped("github-unreachable", step, unreachable[1]);
  return new TransferStopped("git-stopped", step, typeof code === "number" ? "exit " + code : undefined);
}

const OUTPUT = 64 * 1024;
/** A helper that still loads would keep Git's end from coming, so at the limit they end together. */
function runGroup(bin: string, args: string[], { env, cwd, timeout }: { env: NodeJS.ProcessEnv; cwd: string; timeout: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    let stdout = "", stderr = "", killed = false;
    child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout = (stdout + text).slice(-OUTPUT); });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr = (stderr + text).slice(-OUTPUT); });
    const limit = setTimeout(() => { killed = true; killTree(child, "SIGKILL"); }, timeout);
    child.once("error", error => { clearTimeout(limit); reject(error); });
    child.once("close", code => {
      clearTimeout(limit);
      if (code === 0) resolve(stdout.trim());
      else reject(Object.assign(new Error("Git ended"), { code: killed ? null : code, killed, stdout, stderr }));
    });
  });
}

/** On the disk, as Git leaves a pack that it loads itself. Otherwise a power cut could keep the ref and lose what it names. */
async function flushed(path: string): Promise<void> {
  // A pack can't be written to by anybody, and Windows flushes only a file that can.
  if (process.platform === "win32") await chmod(path, 0o666);
  const file = await open(path, process.platform === "win32" ? "r+" : "r");
  try { await file.sync(); } finally { await file.close(); }
}

/** Adds the packs that arrived to the repository, each index last: only with it does Git see a pack. */
async function addPacks(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  const names = readdirSync(from);
  for (const kind of [".pack", ".rev", ".idx"]) for (const name of names.filter(each => each.endsWith(kind) && !existsSync(join(to, each)))) {
    // Copied, not moved: a shared repository gives its files to its own group. Git clears away an old file with this name by itself.
    const partial = join(to, "tmp_pack_" + randomUUID());
    try {
      await copyFile(join(from, name), partial, constants.COPYFILE_FICLONE);
      await flushed(partial);
      await rename(partial, join(to, name));
    } finally { rmSync(partial, { force: true }); }
  }
}

/** Its identity, or null when it isn't a folder at its own real path. */
function identify(path: string) {
  const stat = lstatSync(path, { bigint: true });
  return stat.isDirectory() && realpathSync.native(path) === path ? stat.dev + ":" + stat.ino : null;
}

export function approvedScope(binding: PublishBinding, current: PublishBinding["scope"]) {
  return scope.keyof().options.every(key => binding.scope[key] === current[key]);
}

export async function exchangeBranch(
  binding: PublishBinding, current: PublishBinding["scope"] & { enrolled?: boolean }, root: string, checkout: string,
  change: Transfer, authorized: () => boolean, beforeMutation: () => void, published: PublishedBranch = workspaceBranch(current.workspaceId),
) {
  return approvedScope(binding, current) ? exchange(binding.target, !!current.enrolled, root, checkout, change, authorized, beforeMutation, published) : null;
}

/** Brings what GitHub, or the server of the person's own sign-in, has of one branch into the repository itself, for no workspace in
 * particular. Somebody waits: it ends at `until`. */
export function fetchBranch(target: PublishBinding["target"] | OwnSignIn, root: string, branch: PublishedBranch, authorized: () => boolean, until: number) {
  return exchange(target, target.kind !== "own", root, root, { operation: "git.fetch", params: {} }, authorized, () => {}, branch, until);
}

// Transport runs in a fresh bare repository so checkout config, hooks and URL
// rewrites cannot select a different peer or helper. Ordinary host Git stays offline.
async function exchange(
  target: PublishBinding["target"] | OwnSignIn, enrolled: boolean, root: string, checkout: string,
  change: Transfer, authorized: () => boolean, beforeMutation: () => void, published: PublishedBranch, until?: number,
) {
  const own = target.kind === "own" ? target : null;
  const project = target.kind === "github" ? target.owner + "/" + target.name : own ? "" : "test/published";
  if (change.operation === "git.push" && project !== change.params.project) return null;
  const url = target.kind === "own" ? target.url : target.kind === "github" ? "https://github.com/" + project + ".git"
    : "http://127.0.0.1:" + target.port + "/published.git";
  const { name: branch, tracking, follows } = published;
  const ref = "refs/heads/" + branch;
  const objects = join(root, ".git", "objects");
  let step: TransferStep = "check";
  const stop = (reason: TransferStop, detail?: string) => new TransferStopped(reason, step, detail);
  const identity = identify(objects);
  if (identity === null) throw stop("git-folder-refused");
  function check() {
    if (!authorized()) throw stop("access-changed");
    if (identify(objects) !== identity) throw stop("git-folder-refused");
    for (const name of ["info", "pack"]) {
      const child = join(objects, name);
      if (lstatSync(child, { throwIfNoEntry: false }) && identify(child) === null) throw stop("git-folder-refused");
    }
    // Claude's sandbox on Linux leaves an empty one behind, as a place to mount over. Only a path in it lends objects.
    const lends = lstatSync(join(objects, "info", "alternates"), { throwIfNoEntry: false });
    if (lends && !(lends.isFile() && lends.size === 0)) throw stop("git-folder-refused");
  }
  check();
  const bin = process.platform === "win32"
    ? join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "cmd", "git.exe")
    : "/usr/bin/git";
  const home = createPrivateDirectory("transfer-");
  const env: NodeJS.ProcessEnv = {
    HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: nullDevice,
    PATH: process.platform === "win32" ? dirname(bin) + ";" + process.env.SystemRoot + "\\System32" : "/usr/bin:/bin",
    ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot, TEMP: home, TMP: home, USERPROFILE: home }),
    LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
  };
  async function git(args: string[], network = false, mutating = false) {
    const launch = { ...env, ...(network && own?.env) };
    if (network && !own) launch.GIT_ALLOW_PROTOCOL = target.kind === "github" ? "https" : "http";
    if (network && target.kind === "github") {
      const auth = Buffer.concat([Buffer.from("x-access-token:"), target.token]);
      launch.GIT_CONFIG_COUNT = "1";
      launch.GIT_CONFIG_KEY_0 = "http." + url + ".extraHeader";
      launch.GIT_CONFIG_VALUE_0 = "Authorization: Basic " + auth.toString("base64");
      auth.fill(0);
    }
    check();
    let timeout = 45_000;
    if (until !== undefined) {
      timeout = Math.min(step === "connect" ? 10_000 : timeout, until - Date.now());
      if (timeout <= 0) throw stop("github-unreachable", "timeout");
    }
    if (mutating) beforeMutation();
    return runGroup(network && own ? own.bin : bin, [
      "-c", `core.hooksPath=${nullDevice}`,
      // Avoid replay of a receive-pack POST after a reused socket loses its response.
      ...(own ? [] : ["-c", "http.version=HTTP/1.1", "-c", "http.extraHeader=Connection: close", "-c", "http.followRedirects=false", "-c", "credential.helper="]),
      "-c", "fetch.fsckObjects=true", "-c", "fetch.unpackLimit=1",
      "-c", "maintenance.auto=false", "-c", "gc.auto=0",
      // Else Git reads the refs, and with them the configuration, of the repository that lends its objects.
      "-c", "core.alternateRefsCommand=true", ...args,
    ], { env: launch, cwd: home, timeout }).then(stdout => { check(); return stdout; });
  }
  async function remoteHead() {
    const deadline = performance.now() + 10_000;
    for (;;) {
      try {
        return await git(["ls-remote", "--refs", "--", url, ref], true);
      } catch (error) {
        const stderr = (error as { stderr?: string }).stderr ?? "";
        const denied = DENIED.test(stderr);
        const remaining = deadline - performance.now();
        if (!enrolled || !denied || remaining <= 0) throw gitEnding(error, step);
        check();
        await delay(Math.min(1_000, Math.ceil(remaining)));
      }
    }
  }
  try {
    await git(["init", "--bare", "--quiet", "--template=", "--object-format=sha1", "."]).catch(error => { throw gitEnding(error, step); });
    // What a fetch loads joins the repository only once it is whole.
    if (change.operation === "git.fetch") env.GIT_ALTERNATE_OBJECT_DIRECTORIES = `"${objects.replace(/["\\]/g, "\\$&")}"`;
    else env.GIT_OBJECT_DIRECTORY = objects;
    step = "connect";
    const remote = await remoteHead();
    const sha = remote ? remote.split("\t")[0]! : null;
    if (remote && (!sha || !oid.test(sha) || remote !== sha + "\t" + ref)) throw stop("git-stopped");
    const report = { project, branch, sha };
    if (change.operation === "git.fetch" && !sha) return { ...report, state: "missing" };
    const old = (await runGitRead(checkout, ["for-each-ref", "--format=%(objectname) %(refname) %(symref)", tracking])).stdout.trim();
    if (old && (!oid.test(old.slice(0, 40)) || old.slice(40) !== " " + tracking)) return null;
    const track = (commit: string) => runGit(checkout, ["update-ref", "--no-deref", tracking, commit, old ? old.slice(0, 40) : "0".repeat(40)], {
      beforeSpawn: () => { check(); beforeMutation(); }, timeoutMs: 10_000,
    });
    if (change.operation === "git.fetch") {
      if (old.slice(0, 40) === sha) return { ...report, state: "fetched" };
      step = "fetch";
      // Without a commit that both have, GitHub would send the whole history again. One whose own history isn't all here can't be named.
      const packs = join(objects, "pack");
      if (!existsSync(join(root, ".git", "shallow")) && !(existsSync(packs) ? readdirSync(packs) : []).some(name => name.endsWith(".promisor"))) {
        const head = await runGitRead(checkout, ["rev-parse", "--verify", "HEAD"]).catch(() => null);
        for (const [index, commit] of [old.slice(0, 40), head?.stdout.trim() ?? ""].entries())
          if (oid.test(commit)) await git(["update-ref", `refs/heads/here-${index}`, commit]);
      }
      await git(["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", url, ref + ":refs/heads/incoming"], true)
        .catch(error => { throw gitEnding(error, step); });
      if (await git(["rev-parse", "--verify", "refs/heads/incoming^{commit}"]) !== sha) return null;
      step = "track";
      await addPacks(join(home, "objects", "pack"), packs);
      await track(sha!);
      return { ...report, state: "fetched" };
    }

    const { expectedHead, expectedRemote } = change.params;
    const conflict = { ...report, state: "conflict" };
    if (expectedRemote !== sha) return conflict;
    if (!oid.test(expectedHead)) return null;
    if (sha && sha !== expectedHead) {
      // An explicit lease alone would permit rewriting history. Prove
      // ancestry independently, without consulting the checkout's grafts.
      try { await git(["merge-base", "--is-ancestor", sha, expectedHead]); }
      catch { check(); return conflict; }
    }
    const head = await runGitRead(checkout, ["rev-parse", "--verify", "HEAD"]);
    if (head.stdout.trim() !== expectedHead) return null;
    if (sha !== expectedHead) {
      step = "push";
      try {
        await git(["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "--force-with-lease=" + ref + ":" + (sha ?? ""),
          "--", url, expectedHead + ":" + ref], true, true);
      } catch (error) {
        const output = (error as { stdout?: string }).stdout;
        const rejected = "!\t" + expectedHead + ":" + ref + "\t[remote rejected]";
        if (output?.split("\n").some(line => line.startsWith(rejected))) return { branch, project, state: "rejected" };
        const ended = gitEnding(error, step);
        // GitHub refused the push itself for this access, so nothing arrived. After anything else it may have arrived all the same.
        if (ended instanceof TransferStopped && ended.reason === "github-denied") throw new TransferStopped("publish-refused", step, ended.detail, true);
        throw ended;
      }
    }
    step = "track";
    await track(expectedHead);
    // The push is done, also when this isn't.
    if (follows) for (const [key, value] of [["remote", follows.remote], ["merge", ref]] as const)
      await runGit(checkout, ["config", `branch.${follows.branch}.${key}`, value], { beforeSpawn: () => { check(); beforeMutation(); }, timeoutMs: 10_000 }).catch(() => undefined);
    return { project, branch, sha: expectedHead, state: "published" };
  } catch (error) {
    throw error instanceof TransferStopped ? error : new TransferStopped("host-operation-failed", step);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
