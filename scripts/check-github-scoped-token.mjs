#!/usr/bin/env node
// Checks with the real GitHub that a person's push can run on a token of its
// own: limited to one repository, revoked on demand, and separate from the
// token their Mac and Cloud share. Uses a Dev GitHub App and a test account.
//
//   GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET   the Dev App's
//   GITHUB_USER_TOKEN     a test person's App user token (ghu_), not a PAT
//   GITHUB_REPOSITORY     owner/name both may push to
//   GITHUB_OTHER          a second, private repository of that owner the person can read
//
// By default the push is a dry run. With --workflow on a disposable test
// repository, create and remove a temporary branch with a manual-only workflow.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

const { fetch, AbortSignal } = globalThis;
const need = name => {
  const value = process.env[name];
  if (!value) { console.error(`Set ${name}.`); process.exit(2); }
  return value;
};
const id = need("GITHUB_APP_CLIENT_ID"), secret = need("GITHUB_APP_CLIENT_SECRET"), user = need("GITHUB_USER_TOKEN");
const repository = need("GITHUB_REPOSITORY"), other = need("GITHUB_OTHER");
const api = process.env.GITHUB_API_URL ?? "https://api.github.com", web = process.env.GITHUB_WEB_URL ?? "https://github.com";
const [owner, name] = repository.split("/");
const basic = "Basic " + Buffer.from(`${id}:${secret}`).toString("base64");
const call = (path, authorization, init = {}) => fetch(api + path, {
  ...init, redirect: "error", signal: AbortSignal.timeout(15_000),
  headers: { accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "zeros-control-plane", authorization },
});
const status = async reply => { await reply.body?.cancel(); return reply.status; };
/** Only GitHub's own refusal means no access. An outage or a rate limit looks the same as a limited token, so it ends the check. */
async function reads(token, target) {
  const reply = await call(`/repos/${target}`, "Bearer " + token);
  if ([200, 401, 404].includes(reply.status)) return (await status(reply)) === 200;
  const limited = reply.headers.get("x-ratelimit-remaining") === "0" || reply.headers.has("retry-after") || /rate limit/i.test(await reply.text());
  if (reply.status === 403 && !limited) return false;
  throw new Error(`can't tell: GitHub answered ${reply.status}`);
}
const revoke = async token => (await status(await call(`/applications/${id}/token`, basic,
  { method: "DELETE", body: JSON.stringify({ access_token: token }) }))) === 204;
async function canWriteWorkflows() {
  for (let page = 1; page <= 100; page++) {
    const response = await call("/user/installations?per_page=100&page=" + page, "Bearer " + user);
    if (response.status !== 200) throw new Error("Cannot verify App permissions");
    const { installations, total_count } = await response.json();
    const match = installations.find(entry => entry.account?.login?.toLowerCase() === owner.toLowerCase());
    if (match) return match.permissions?.workflows === "write";
    if (page * 100 >= total_count) return false;
  }
  throw new Error("Cannot verify App permissions");
}
async function scoped() {
  const reply = await call(`/applications/${id}/token/scoped`, basic, { method: "POST",
    body: JSON.stringify({ access_token: user, target: owner, repositories: [name], permissions: { metadata: "read", contents: "write", ...(report.workflows && { workflows: "write" }) } }) });
  if (reply.status !== 200) throw new Error("scoped token refused: " + await status(reply));
  const { token, expires_at } = await reply.json();
  return { token, expiresAt: expires_at };
}
/** The path a push takes: whether Git may open the repository for writing. */
async function git(token, workflow = false) {
  const header = "Authorization: Basic " + Buffer.from("x-access-token:" + token).toString("base64");
  const env = { PATH: process.env.PATH, HOME: "/nonexistent", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: header, GIT_CONFIG_KEY_1: "credential.helper", GIT_CONFIG_VALUE_1: "" };
  if (workflow) {
    const cwd = mkdtempSync(join(tmpdir(), "zeros-workflow-test-"));
    const ref = "refs/heads/zeros-token-check-" + randomUUID();
    const url = web + "/" + repository + ".git";
    const run = (...args) => promisify(execFile)("git", ["-c", "http.followRedirects=false", ...args], { env, cwd, timeout: 30_000 });
    try {
      await run("init", "--template=", "-q");
      mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
      writeFileSync(join(cwd, ".github/workflows/permission.yml"),
        "name: Permission test\non: workflow_dispatch\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo test\n");
      await run("add", ".github/workflows/permission.yml");
      await run("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Check workflow access");
      const head = (await run("rev-parse", "HEAD")).stdout.trim();
      try {
        await run("push", "--force-with-lease=" + ref + ":", "--", url, "HEAD:" + ref);
      } finally {
        const remote = (await run("ls-remote", "--refs", "--", url, ref)).stdout.trim();
        if (remote === head + "\t" + ref) await run("push", "--force-with-lease=" + ref + ":" + head, "--", url, ":" + ref);
      }
      return true;
    } catch { throw new Error("Workflow push or cleanup failed for " + ref); }
    finally { rmSync(cwd, { recursive: true, force: true }); }
  }
  try { await promisify(execFile)("git", ["push", "--dry-run", `${web}/${repository}.git`, "HEAD:refs/heads/zeros-token-check"], { env, timeout: 30_000 }); return true; }
  catch (error) {
    if (/Authentication failed|could not read Username|Invalid username or token|returned error: 40[134]|Repository not found/i.test(String(error?.stderr))) return false;
    throw new Error("can't tell: Git got no answer about access");
  }
}

const report = {}, live = [];
try {
  if (!await reads(user, other)) throw new Error("this person can't read GITHUB_OTHER, so it proves nothing about the limited token");
  report.workflows = await canWriteWorkflows();
  const first = await scoped();
  live.push(first.token);
  report.separateToken = first.token !== user;
  report.lifetimeMinutes = first.expiresAt ? Math.round((Date.parse(first.expiresAt) - Date.now()) / 60_000) : null;
  report.readsItsRepository = await reads(first.token, repository);
  report.readsAnotherRepository = await reads(first.token, other);
  report.mayPush = await git(first.token);
  if (process.argv.includes("--workflow")) {
    if (!report.workflows || !report.separateToken || !report.mayPush || report.readsAnotherRepository)
      throw new Error("Workflow test requires a scoped token with workflow write permission");
    report.workflowPush = await git(first.token, true);
  }
  // GitHub drops a person's oldest tokens past a limit. The shared one must outlast many pushes.
  for (let i = 0; i < 12; i++) live.push((await scoped()).token);
  report.sharedTokenAfterTwelveMore = await reads(user, repository);
  report.firstTokenAfterTwelveMore = await reads(first.token, repository);
  const at = Date.now();
  report.revoked = await revoke(live.shift());
  while (await reads(first.token, repository) && Date.now() - at < 30_000) await sleep(500);
  report.refusedAfterMs = await reads(first.token, repository) ? null : Date.now() - at;
  report.mayPushAfter = await git(first.token);
  report.sharedTokenAfterRevoke = await reads(user, repository);
} catch (error) {
  report.failed = error instanceof Error ? error.message.replace(/gh[a-z]_\w+/g, "[token]") : "unknown";
} finally {
  await Promise.all(live.map(token => revoke(token).catch(() => false)));
}
report.ok = !report.failed && report.separateToken && report.readsItsRepository && !report.readsAnotherRepository && report.mayPush &&
  report.sharedTokenAfterTwelveMore && report.revoked && report.refusedAfterMs !== null && !report.mayPushAfter && report.sharedTokenAfterRevoke;
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
