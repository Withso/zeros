import { createPrivateDirectory } from "../env/private-directory";
import { RemoteGithubProjectSchema } from "@zeros/protocol/remote-github";
import { execFile } from "node:child_process";
import { lstatSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { RemotePrincipalSchema } from "@zeros/protocol/remote-host";
import type { CheckoutWrite } from "../../../shared/remote-checkout-contract";
import { runGit, runGitRead } from "../git/git-exec";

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

const exec = promisify(execFile);
const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
const refused = () => new Error("Git transfer unavailable");
const oid = /^[0-9a-f]{40}$/;

function identify(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || realpathSync.native(path) !== path) throw refused();
  return stat.dev + ":" + stat.ino;
}

export function approvedScope(binding: PublishBinding, current: PublishBinding["scope"]) {
  return scope.keyof().options.every(key => binding.scope[key] === current[key]);
}

// Transport runs in a fresh bare repository so checkout config, hooks and URL
// rewrites cannot select a different peer or helper. Ordinary host Git stays offline.
export async function exchangeBranch(
  binding: PublishBinding, current: PublishBinding["scope"] & { enrolled?: boolean }, root: string, checkout: string,
  change: Transfer, authorized: () => boolean, beforeMutation: () => void,
) {
  if (!approvedScope(binding, current)) return null;
  const { target } = binding;
  const project = target.kind === "github" ? target.owner + "/" + target.name : "test/published";
  if (change.operation === "git.push" && project !== change.params.project) return null;
  const url = target.kind === "github" ? "https://github.com/" + project + ".git"
    : "http://127.0.0.1:" + target.port + "/published.git";
  const branch = "zeros/" + current.workspaceId;
  const ref = "refs/heads/" + branch;
  const tracking = "refs/remotes/" + branch;
  const objects = join(root, ".git", "objects");
  const identity = identify(objects);
  function check() {
    if (!authorized() || identify(objects) !== identity) throw refused();
    for (const name of ["info", "pack"]) {
      const child = join(objects, name);
      if (lstatSync(child, { throwIfNoEntry: false })) identify(child);
    }
    // Claude's sandbox on Linux leaves an empty one behind, as a place to mount over. Only a path in it lends objects.
    const lends = lstatSync(join(objects, "info", "alternates"), { throwIfNoEntry: false });
    if (lends && !(lends.isFile() && lends.size === 0)) throw refused();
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
    const launch = { ...env };
    if (network) launch.GIT_ALLOW_PROTOCOL = target.kind === "github" ? "https" : "http";
    if (network && target.kind === "github") {
      const auth = Buffer.concat([Buffer.from("x-access-token:"), target.token]);
      launch.GIT_CONFIG_COUNT = "1";
      launch.GIT_CONFIG_KEY_0 = "http." + url + ".extraHeader";
      launch.GIT_CONFIG_VALUE_0 = "Authorization: Basic " + auth.toString("base64");
      auth.fill(0);
    }
    check();
    if (mutating) beforeMutation();
    const { stdout } = await exec(bin, [
      // Avoid replay of a receive-pack POST after a reused socket loses its response.
      "-c", `core.hooksPath=${nullDevice}`, "-c", "http.version=HTTP/1.1", "-c", "http.extraHeader=Connection: close",
      "-c", "http.followRedirects=false", "-c", "credential.helper=", "-c", "fetch.fsckObjects=true", "-c", "fetch.unpackLimit=1",
      "-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args,
    ], { env: launch, cwd: home, timeout: 45_000, maxBuffer: 64 * 1024, windowsHide: true });
    check();
    return stdout.trim();
  }
  async function remoteHead() {
    const deadline = performance.now() + 10_000;
    for (;;) {
      try {
        return await git(["ls-remote", "--refs", "--", url, ref], true);
      } catch (error) {
        const stderr = (error as { stderr?: string }).stderr ?? "";
        const denied = /Authentication failed|terminal prompts disabled|requested URL returned error: (401|403|404)|repository .*not found/i.test(stderr);
        const remaining = deadline - performance.now();
        if (!current.enrolled || !denied || remaining <= 0) throw refused();
        check();
        await delay(Math.min(1_000, Math.ceil(remaining)));
      }
    }
  }
  try {
    await git(["init", "--bare", "--quiet", "--template=", "--object-format=sha1", "."]);
    env.GIT_OBJECT_DIRECTORY = objects;
    const remote = await remoteHead();
    const sha = remote ? remote.split("\t")[0]! : null;
    if (remote && (!sha || !oid.test(sha) || remote !== sha + "\t" + ref)) throw refused();
    const report = { project, branch, sha };
    if (change.operation === "git.fetch" && !sha) return { ...report, state: "missing" };
    const old = (await runGitRead(checkout, ["for-each-ref", "--format=%(objectname) %(refname) %(symref)", tracking])).stdout.trim();
    if (old && (!oid.test(old.slice(0, 40)) || old.slice(40) !== " " + tracking)) return null;
    const track = (commit: string) => runGit(checkout, ["update-ref", "--no-deref", tracking, commit, old ? old.slice(0, 40) : "0".repeat(40)], {
      beforeSpawn: () => { check(); beforeMutation(); }, timeoutMs: 10_000,
    });
    if (change.operation === "git.fetch") {
      await git(["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", url, ref + ":refs/heads/incoming"], true);
      if (await git(["rev-parse", "--verify", "refs/heads/incoming^{commit}"]) !== sha) return null;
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
      try {
        await git(["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "--force-with-lease=" + ref + ":" + (sha ?? ""),
          "--", url, expectedHead + ":" + ref], true, true);
      } catch (error) {
        const output = (error as { stdout?: string }).stdout;
        const rejected = "!\t" + expectedHead + ":" + ref + "\t[remote rejected]";
        if (output?.split("\n").some(line => line.startsWith(rejected))) return { branch, project, state: "rejected" };
        throw refused();
      }
    }
    await track(expectedHead);
    return { project, branch, sha: expectedHead, state: "published" };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
