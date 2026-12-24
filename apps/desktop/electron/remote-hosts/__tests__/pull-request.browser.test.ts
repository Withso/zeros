// An agent on another computer opens a pull request, by clicks in the app's
// window: a new one with Commit, Push and Create PR, one more commit on it, and
// one with nothing to open.
//
// On a real Dev preview, with a real repository on GitHub:
//   ZEROS_TEST_PULL_REQUEST=<private folder> ZEROS_TEST_PREVIEW=<slot>/<lease> ZEROS_TEST_RELAY=<origin>
//   ZEROS_TEST_PROJECT=<owner/name> ZEROS_TEST_CLONE=<a clone of it> [ZEROS_TEST_BWRAP=<file>]
//   npx vitest run apps/desktop/electron/remote-hosts/__tests__/pull-request.browser.test.ts
// The computer is the person's own. With ZEROS_TEST_ORGANIZATION=<id> it is that
// organization's, which they administer: its commits carry their GitHub name.
//
// It hands over sign-in-app.json and sign-in-computer.json in that folder, each
// with an address and a code. Everything slow comes before the Relay: it says
// READY, and asks the Relay for nothing until go.json (any JSON, 0600) is there.
// It ends only its own two sign-ins, and leaves GitHub as it is.
//
// Without a preview it rehearses against a local one (TEST_DATABASE_URL), the
// local Relay, and a bare repository in place of github.com. Any
// ZEROS_TEST_ORGANIZATION then stands for the one there.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";
import { githubQuestionText } from "../../../shared/remote-github-confirmation";
import { runCliAccount } from "../../../src/cli-account";
import { appWindow } from "./fixtures/app-window";
import { livePreview } from "./fixtures/live-preview";
import { peer } from "./live-shared-peer";
import { picturesOf, turnOnRemote } from "./live-shared-window";
import { machineClicks, TITLE } from "./machine-clicks";
import { localRelay } from "./recovery-fixture";
import { handover, PULL, type Answered, type Confirmed, type Pasted } from "./relay-journey-handover";
import { promptFor } from "./scripted-opencode-model";

const { ZEROS_TEST_PULL_REQUEST: FOLDER, ZEROS_TEST_PREVIEW: LIVE, ZEROS_TEST_ORGANIZATION: ORGANIZATION, TEST_DATABASE_URL: DATABASE } = process.env;
const LEASE = LIVE ?? "zd-1/0123456789ab", PRELOAD = join(__dirname, "fixtures/preview-fetch.mjs"), NAME = "computer";
const say = (line: string) => console.log(`[pull-request] ${line}`);
interface Summary { ok: boolean; step: string; reason?: string; room: string; released?: boolean; signedOut: boolean; cleaned: boolean; published: { people: string[] } | null }

/** GitHub and Zeros' answers for it, over a bare repository. */
function rehearsedGithub(root: string, project: string) {
  const bare = join(root, "github.git"), clone = join(root, "clone"), opened = new Map<string, number>();
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "clone", "-q", bare, clone);
  writeFileSync(join(clone, "README.md"), "original\n");
  git(clone, "add", "README.md");
  git(clone, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "seed");
  git(clone, "push", "-q", "origin", "HEAD:main", "HEAD:release");
  return { bare, clone, opened, look(asked: string): object {
    const { head } = JSON.parse(asked) as { head: string }, number = opened.get(head);
    return { pullRequest: number ? { number, state: "open" } : null };
  }, access(signed: string): object {
    const request = JSON.parse((JSON.parse(signed) as { payload: string }).payload) as { intent: { payload: string }; pullRequest?: { head: string; base: string } };
    expect(JSON.parse(request.intent.payload)).toMatchObject({ project });
    if (!request.pullRequest) return { state: "token", token: randomBytes(20).toString("hex"), expiresInMs: 600_000 };
    const { head, base } = request.pullRequest, existing = opened.has(head);
    if (!existing && git(bare, "rev-list", "--count", `${base}..${head}`) === "0") return { state: "refused", reason: "pull-request-empty" };
    if (!existing) opened.set(head, opened.size + 1);
    return { state: "pull-request", number: opened.get(head), url: `https://github.com/${project}/pull/${opened.get(head)}`, existing };
  } };
}

it.runIf(!!FOLDER && process.platform !== "win32" && (!!LIVE || !!DATABASE))("lets an agent on another computer open a pull request", async () => {
  const project = process.env.ZEROS_TEST_PROJECT ?? "acme/web", folder = resolve(FOLDER!);
  if (LIVE && !(process.env.ZEROS_TEST_RELAY && process.env.ZEROS_TEST_PROJECT && process.env.ZEROS_TEST_CLONE)) throw new Error("A preview needs ZEROS_TEST_RELAY, ZEROS_TEST_PROJECT and ZEROS_TEST_CLONE.");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const root = mkdtempSync(join(realpathSync.native(homedir()), ".zpr-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const appHome = join(root, "app"), files = handover(folder), login = randomBytes(24).toString("hex");
  mkdirSync(appHome, { mode: 0o700 });

  const github = LIVE ? null : rehearsedGithub(root, project), relay = LIVE ? null : await localRelay({ minutes: 14, answering: false });
  const local = relay && await livePreview(relay.issuer, LEASE, DATABASE!, github!);
  if (local) {
    onTestFinished(() => local.close());
    process.env.ZEROS_JOURNEY_PREVIEW = local.url;
    await import(PRELOAD);
  }
  const organization = ORGANIZATION ? local?.organization ?? ORGANIZATION as ReturnType<typeof randomUUID> : null;
  const origin = relay?.origin ?? process.env.ZEROS_TEST_RELAY!, clone = github?.clone ?? process.env.ZEROS_TEST_CLONE!;
  let ready = false;
  if (local) void (async () => {
    for (const name of ["sign-in-app.json", `sign-in-${NAME}.json`]) {
      const { code } = await files.take<{ code: string }>(name, AbortSignal.timeout(10 * 60_000));
      local.approve(code, "a");
    }
    await sleep(1_000);
    while (!ready) await sleep(200);
    files.write("go.json", {});
    await relay!.start();
  })().catch(() => {});

  const cli = async (command: string, out: (line: string) => void = () => {}) => runCliAccount([command, "--preview", LEASE], { home: appHome, secret: async () => login, out });
  let asked = false;
  while (await cli("login", line => {
    const device = /Open (https:\/\/\S+) on a trusted device and enter ([A-Z0-9]{4}-[A-Z0-9]{4})\./.exec(line);
    if (!device) return;
    asked = true;
    files.discard("sign-in-app.json");
    files.write("sign-in-app.json", { url: device[1], code: device[2] });
    say("sign-in-app.json is ready");
  }) !== 0) { if (!asked) throw new Error("The app's sign-in could not start."); asked = false; }
  onTestFinished(async () => { say(`the app's sign-in ended: ${await cli("logout") === 0}`); });
  files.discard("sign-in-app.json");
  let account = "";
  await cli("whoami", line => { account ||= /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/.exec(line)?.[0] ?? ""; });
  expect(account).not.toBe("");
  say("the app is signed in");

  const questions: string[] = [];
  const main = peer({ home: appHome, lease: LEASE, login, account, relay: origin, ask: async (...question) => { questions.push(githubQuestionText(...question).message); return true; } });
  onTestFinished(() => main.close());
  const person = (id: string) => ({ id, subject: "", email: "tester@example.invalid" });
  const { page } = await appWindow({ main, lease: LEASE, personal: randomUUID(), api: `https://dev-api.zeros.build/p/${LEASE}`,
    preview: { url: "", organization: organization ?? randomUUID(), people: { a: person(account), b: person(randomUUID()), c: person(randomUUID()) } } });
  await turnOnRemote(page);
  const clicks = machineClicks(page), picture = picturesOf(page, join(folder, "pictures"));
  page.setDefaultTimeout(20_000);
  await clicks.openMachines();

  const child = spawn(process.execPath, ["--import", "tsx", resolve(__dirname, "relay-journey-host.ts"), "--name", NAME, "--relay", origin, "--preview", LEASE, "--handover", folder,
    "--pull-request", project, "--repository", clone, ...(organization ? ["--organization", organization] : []), "--wait-minutes", "50", "--window-seconds", "720"], { cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...(local && { HOME: root, ZEROS_JOURNEY_PRELOAD: PRELOAD, ZEROS_JOURNEY_PREVIEW: local.url, ZEROS_JOURNEY_GITHUB: github!.bare }) } });
  onTestFinished(async () => { if (child.exitCode === null) { child.kill("SIGINT"); await Promise.race([ended, sleep(60_000)]); } });
  let printed = "", over = false;
  createInterface({ input: child.stderr }).on("line", line => {
    console.log(line);
    if (!line.endsWith("wait for go.json")) return;
    ready = true;
    say("READY: everything slow is done. Open the Relay, then write go.json");
  });
  child.stdout.on("data", chunk => { printed += String(chunk); });
  const stopped = new AbortController(), ended = new Promise<Summary>(done => child.once("close", () => { over = true; stopped.abort(new Error("The computer ended first.")); say(`the computer: ${printed.trim()}`); done(JSON.parse(printed) as Summary); }));

  const result: Record<string, unknown> = { ok: false, step: "wait for the invitation" };
  const step = async <T>(name: string, work: () => Promise<T>) => {
    result.step = name;
    say(name);
    try { const value = await work(); await picture(name); return value; } catch (error) { await picture(`failed ${name}`); throw error; }
  };
  const card = page.locator("[data-permission-card]").filter({ visible: true }).last();
  let heard = 0;
  /** Reads the card, presses it, and returns what the agent was told. */
  const press = async (title: string, does: string) => {
    for (const text of [title, `${does} to ${project}`, PULL.body]) await card.getByText(text).first().waitFor({ timeout: 40_000 });
    await picture(`card ${title}`);
    await clicks.approve();
    const { text } = await files.take<Answered>(`answer-${++heard}.json`, AbortSignal.any([stopped.signal, AbortSignal.timeout(90_000)]));
    say(`the agent heard: ${text.slice(0, 300)}`);
    return text;
  };
  const number = (text: string, start: string) => Number(new RegExp(`${start} #(\\d+)[^"]*https://github\\.com/${project}/pull/\\1(?!\\d)`).exec(text)?.[1]);
  try {
    const invited = await files.take<Pasted>(`invitation-${NAME}.json`, stopped.signal);
    const machine = (JSON.parse(invited.text) as { name: string }).name;
    await step("add the computer", async () => {
      files.write(`code-${NAME}.json`, { code: await clicks.startAdding(invited.text) } satisfies Confirmed);
      await clicks.added(60_000);
      await clicks.reads(machine, "Online", 30_000);
    });
    await step("let the agent edit", async () => {
      await clicks.createOn(machine);
      await clicks.create(TITLE);
      await clicks.approve();
      await clicks.chat("Finished").waitFor({ timeout: 40_000 });
    });
    if (github) await step("change the target branch, and back", async () => {
      await clicks.tab("Changes");
      for (const branch of ["release", "main"]) {
        await clicks.button("Change target branch").click();
        await page.getByRole("option", { name: branch, exact: true }).click();
        await clicks.button("Change target branch").getByText(`origin/${branch}`, { exact: true }).waitFor();
      }
    });
    await step("commit and push it", async () => {
      await clicks.commit();
      await clicks.button("Push").click();
      await clicks.button("Create PR").waitFor({ timeout: 90_000 });
    });
    result.opened = await step("open a pull request", async () => {
      await clicks.button("Create PR").click();
      return number(await press(PULL.title, "Push"), "Opened pull request");
    });
    expect(result.opened).toBeGreaterThan(0);
    // A preview's GitHub may not answer this one yet.
    result.badge = await page.getByRole("link", { name: `Open PR #${String(result.opened)}` }).first().waitFor({ timeout: 20_000 }).then(() => true, () => false);
    await picture("badge");
    if (github) expect(result.badge).toBe(true);
    await step("let the agent edit again", async () => {
      await clicks.send(promptFor("revoke"));
      await clicks.approve();
    });
    result.existing = await step("put the new edit on the same one", async () => {
      await clicks.send(PULL.again);
      return number(await press(PULL.second, "Commit 1 file and push"), "already has pull request");
    });
    expect(result.existing).toBe(result.opened);
    result.nothing = await step("ask for one with nothing to open", async () => {
      await clicks.createOn(machine);
      await clicks.create(PULL.empty);
      return (await press(PULL.nothing, "Push")).includes("no commits that its target doesn't have");
    });
    expect(result.nothing).toBe(true);
    result.questions = questions.length;
    expect(questions).toHaveLength(1);
    result.step = "done";
  } catch (error) {
    result.reason = String(error).split("\n").slice(0, 3).join(" ").slice(0, 400);
  } finally {
    if (!over) files.write("done.json", {});
  }
  const computer = await ended;
  files.discard("done.json");
  result.ok = result.step === "done" && computer.ok;
  say(`RESULT ${JSON.stringify(result)}`);
  expect(result).toMatchObject({ ok: true });
  expect(computer).toMatchObject({ room: "removed", released: true, signedOut: true, cleaned: true, published: { repositoryUntouched: true, clean: true } });
  // An organization's computer never lends a commit its checkout's own name, which is "Test".
  expect(computer.published!.people).toEqual([!organization ? "Test <test@example.invalid>" : local ? "Tester A <101+tester-a@users.noreply.github.com>"
    : expect.stringMatching(/^(?!Test <)[^<>]+ <\d+\+[^@<>]+@users\.noreply\.github\.com>$/)]);
  expect(readdirSync(folder).filter(name => name !== "pictures")).toEqual([]);
  if (github) {
    expect(github.opened.size).toBe(1);
    const branches = execFileSync("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads/zeros"], { cwd: github.bare, encoding: "utf8" }).trim().split("\n");
    expect(branches).toHaveLength(2);
  }
}, 80 * 60_000);
