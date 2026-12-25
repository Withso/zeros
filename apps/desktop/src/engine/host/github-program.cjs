"use strict";
// What `git` and `gh` run on a person's own computer to use GitHub through Zeros. Each command asks the running host over its
// socket. It runs by itself, also inside an agent's sandbox, so it uses only what Node brings.
//
//   node github-program.cjs <socket> git <owner/name> get|store|erase    as Git's credential helper for that repository
//   node github-program.cjs <socket> git - get|store|erase               as the last one, when no other had a login
//   node github-program.cjs <socket> gh <arguments>                      as `gh`
const { execFileSync, spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { accessSync, closeSync, constants, existsSync, openSync, readSync, realpathSync, statSync } = require("node:fs");
const { connect } = require("node:net");
const { constants: { signals } } = require("node:os");
const path = require("node:path");

const windows = process.platform === "win32";
const [socket, what, ...rest] = process.argv.slice(2);
const say = line => process.stderr.write(`zeros: ${line}\n`);
const same = (left, right) => left.toLowerCase() === right.toLowerCase();

const REASONS = {
  ended: "Zeros no longer has your permission for {0} on this computer. Open Zeros on your other computer, then try again.",
  "switched-off": "GitHub is off for your machines. Turn it on in Zeros under Settings, GitHub.",
  "github-app-required": "Connect the GitHub App in Zeros to use {0} here.",
  "repository-refused": "GitHub doesn't let Zeros use {0}. Add the repository to the GitHub App, then try again.",
  "device-clock-wrong": "The clock of the computer that allowed {0} is wrong. Correct it, then open Zeros there.",
  "computer-clock-wrong": "This computer's clock is wrong. Correct it, then try again.",
  unavailable: "Zeros can't get access to {0} right now. Try again in a minute.",
};
const reasonFor = (answer, project) => (REASONS[answer.reason] ?? REASONS.unavailable).replace("{0}", project);
const missing = project => `GitHub isn't set up here for ${project ?? "this repository"}. Add it to this computer in Zeros, or sign in to GitHub on this computer.`;
/** Why there is no access. `away`: those that Zeros couldn't answer for. */
const without = (project, away) => project && away.some(each => same(each, project)) ? reasonFor({ reason: "unavailable" }, project) : missing(project);

/** One question, one answer. */
function ask(question) {
  return new Promise((resolve, reject) => {
    const line = connect(socket);
    let text = "";
    // The host waits up to 30 seconds for Zeros, behind another command that waits for the same.
    line.setTimeout(70_000, () => line.destroy(new Error("timeout")));
    line.setEncoding("utf8");
    line.on("connect", () => line.write(JSON.stringify(question) + "\n"));
    line.on("data", part => { text += part; if (text.length > 1_000_000) line.destroy(new Error("too long")); });
    line.on("error", reject);
    line.on("end", () => { try { resolve(JSON.parse(text)); } catch (error) { reject(error); } });
  });
}
const sandboxed = error => ["EPERM", "EACCES"].includes(error.code);
const unreachable = error => sandboxed(error) ? "Zeros can't be reached from inside this sandbox. Run the command outside it." : "Zeros didn't answer on this computer. Try again.";

const read = stream => new Promise((resolve, reject) => {
  let text = "";
  stream.setEncoding("utf8");
  stream.on("data", part => { text += part; });
  stream.on("end", () => resolve(text));
  stream.on("error", reject);
});

async function credential(project, action) {
  // Git says `password`. Here it is an access to GitHub.
  const lines = (await read(process.stdin)).split(/\r?\n/).filter(Boolean).map(line => line.replace(/^password=/, "access="));
  const given = Object.fromEntries(lines.map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  if (given.protocol !== "https" || given.host !== "github.com") return 0;
  if (project === "-") {
    if (action === "get") say(without(remotes()[0], await ask({ list: true }).then(({ away }) => away, () => [])));
    return 0;
  }
  if (action === "erase") {
    if (given.access) await ask({ project, rejected: createHash("sha256").update(given.access).digest("hex") }).catch(() => {});
    return 0;
  }
  if (action !== "get") return 0;
  let answer;
  try { answer = await ask({ project }); } catch (error) { answer = { sentence: unreachable(error) }; }
  if (answer.state === "token") process.stdout.write(`username=x-access-token\npassword=${answer.token}\n`);
  else {
    // From the next command on, this computer's own login serves.
    say(answer.sentence ?? reasonFor(answer.state === "none" ? { reason: "ended" } : answer, project));
    process.stdout.write("quit=1\n");
  }
  return 0;
}

/** `owner/name` in an address of github.com, or null. */
function named(address) {
  const found = /^(?:(?:https?|ssh|git):\/\/(?:[^/@]*@)?(?:www\.|ssh\.)?github\.com(?::\d+)?\/|(?:[^/@]*@)?github\.com:\/?)([^/\s]+)\/([^/\s?#]+)/i.exec(address);
  return found ? `${found[1]}/${found[2].replace(/\.git$/i, "")}` : null;
}

/** The GitHub repositories of the checkout, in the order in which `gh` takes them. */
function remotes() {
  const git = args => { try { return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, windowsHide: true }); } catch { return ""; } };
  const chosen = /^remote\.(.+)\.gh-resolved (.+)$/m.exec(git(["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]));
  const rank = name => name === chosen?.[1] ? 0 : ["upstream", "github", "origin"].indexOf(name) + 1 || 4;
  const found = [...git(["remote", "-v"]).matchAll(/^(\S+)\t(\S+) \(fetch\)$/gm)].map(([, name, address]) => ({ name, project: named(address) }))
    .filter(each => each.project).sort((a, b) => rank(a.name) - rank(b.name)).map(each => each.project);
  return [...new Set([...(chosen && chosen[2] !== "base" ? [chosen[2]] : []), ...found])];
}

/** These never ask GitHub about a repository, are about the logins of this computer, or run somebody's code. */
const OWN = new Set(["agent-task", "alias", "auth", "completion", "config", "copilot", "extension", "extensions", "help", "licenses", "preview", "skill", "version", undefined]);
/** And these ask about the account. */
const ACCOUNT = new Set(["codespace", "gist", "gpg-key", "org", "project", "search", "ssh-key", "status"]);
const ACCOUNT_REPO = new Set(["create", "list", "new", "ls"]);
/** What follows these is text, whatever it looks like. */
const TEXT = new Set(["--title", "-t", "--body", "-b", "--notes", "-n", "--description", "-d", "--subject", "--message", "-m", "--comment", "--homepage", "--url"]);
/** And after these of `gh api`. */
const API = new Set(["-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field", "-q", "--jq", "-t", "--template", "-p", "--preview", "--cache", "--input"]);

/**
 * What a `gh` command is about: `own`, `account`, or the repositories it may mean, the likeliest first. `gh` finds them the
 * same way: the option, GH_REPO, an address or name among the arguments, then the checkout.
 */
function about(args, env, checkout) {
  const words = [];
  let option, host = env.GH_HOST;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at], joined = /^(?:--repo=|-R=?)(.+)$/s.exec(arg);
    if (arg === "--") break;
    if (arg === "--repo" || arg === "-R") option = args[++at] ?? "";
    else if (joined) option = joined[1];
    else if (arg === "--hostname") host = args[++at];
    else if (arg.startsWith("--hostname=")) host = arg.slice(11);
    // A flag such as `-d` takes no text in some commands, and an option may stand there.
    else if (words[0] === "api" ? API.has(arg) : TEXT.has(arg) && args[at + 1]?.[0] !== "-") at++;
    else if (!arg.startsWith("-")) words.push(arg);
    else if (arg === "--help") return "own";
  }
  const [command, action, ...more] = words;
  if (host && !same(host, "github.com")) return "own";
  // Only these say who is signed in. The others change or show a login.
  if (command === "auth" && action === "status" && !args.some(arg => /^(?:--show-token|-[a-z]*t)/.test(arg))) return "account";
  if (OWN.has(command)) return "own";
  const project = value => {
    const parts = named(value) ?? value.replace(/^github\.com\//i, "");
    return /^[^/\s]+\/[^/\s]+$/.test(parts) ? [parts] : "own";
  };
  if (option !== undefined) return project(option);
  if (command === "api") {
    const route = (action ?? "").replace(/^https:\/\/api\.github\.com(?=[/?#]|$)/i, ""), [, owner, name] = /^\/?repos\/([^/\s]+)\/([^/\s?#]+)/i.exec(route) ?? [];
    if (owner && !/[{:]/.test(owner + name)) return [`${owner}/${name}`];
    return owner || /^\/?graphql$/i.test(route) ? checkout() : "account";
  }
  const address = [action, ...more].map(word => word && !/\s/.test(word) && named(word)).find(Boolean);
  if (address) return [address];
  if (command === "repo" && !ACCOUNT_REPO.has(action) && more[0]) return more[0].includes("/") ? project(more[0]) : "account";
  if (ACCOUNT.has(command) || (command === "repo" && ACCOUNT_REPO.has(action))) return "account";
  if (env.GH_REPO) return project(env.GH_REPO);
  return checkout();
}

/** GitHub's own `gh` in the version that Zeros knows, once this computer's host has brought it. */
const OURS = path.join(__dirname, "own", "gh");
const beginning = file => {
  const start = Buffer.alloc(4096), open = openSync(file, "r");
  try { return start.subarray(0, readSync(open, start)).toString("latin1"); } finally { closeSync(open); }
};
/** The one to start: Zeros' copy, unless this computer has a script in its place. Somebody put that there, mostly for a login of its own. */
function realGh() {
  const theirs = ownGh();
  return existsSync(OURS) && !(theirs && beginning(theirs).startsWith("#!")) ? OURS : theirs;
}

/** The `gh` that this computer has: the first on the PATH that isn't Zeros'. Another Zeros on this account has one too, and each would start the other. */
function ownGh() {
  const real = file => { try { return realpathSync.native(file); } catch { return file; } };
  for (const folder of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(folder) || /[\\/](?:zeros-git-(?:auth|programs)-|\.local-zeros-git[\\/])/.test(real(folder))) continue;
    const file = path.join(folder, windows ? "gh.exe" : "gh");
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      if (!beginning(file).includes("# Zeros credential shim")) return file;
    } catch { /* the next one */ }
  }
  return null;
}

function run(file, args, env) {
  return new Promise(resolve => {
    const child = spawn(file, args, { env, stdio: "inherit", windowsHide: true });
    // The terminal sends its signals to both. This one stays until the other has ended.
    for (const signal of ["SIGINT", "SIGQUIT"]) process.on(signal, () => {});
    for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
    child.on("error", () => { say("GitHub's gh couldn't be started."); resolve(126); });
    child.on("exit", (code, signal) => resolve(signal ? 128 + (signals[signal] ?? 0) : code));
  });
}

/** This computer has none yet, so its host gets one. Why it isn't there afterwards. */
async function bring() {
  const slow = setTimeout(() => say("Getting GitHub's gh for this computer…"), 1_000);
  const none = "GitHub's gh isn't installed on this computer.";
  try {
    const { failed } = await ask({ program: true });
    return failed === "no-space" ? `${none} There isn't enough free space for it.` : failed === "download-failed" ? `${none} It couldn't be downloaded. Try again in a few minutes.` : none;
  } catch (error) {
    return sandboxed(error) ? unreachable(error) : error.message === "timeout" ? "Zeros is still getting GitHub's gh for this computer. Try again in a minute." : none;
  } finally { clearTimeout(slow); }
}

async function gh(args) {
  let file = realGh();
  if (!file) {
    const why = await bring();
    file = realGh();
    if (!file) { say(why); return 127; }
  }
  // Its place changes with every start of the host, and `gh auth setup-git` writes the path it is told into Git's settings.
  const env = { ...process.env, ...(file === OURS && { GH_PATH: "gh", GH_NO_UPDATE_NOTIFIER: "1", GH_TELEMETRY: process.env.GH_TELEMETRY ?? "false" }) };
  const topic = about(args, env, remotes);
  if (topic === "own") return run(file, args, env);
  let allowed = [], away = [];
  try { ({ projects: allowed, away } = await ask({ list: true })); } catch (error) { if (sandboxed(error)) { say(unreachable(error)); return 1; } }
  const wanted = topic === "account" ? remotes() : topic;
  const project = wanted.map(name => allowed.find(each => same(each, name))).find(Boolean);
  const signedIn = () => { try { execFileSync(file, ["auth", "token", "--hostname", "github.com"], { env, stdio: "ignore", timeout: 10_000, windowsHide: true }); return true; } catch { return false; } };
  // The access is good for one repository only, so an account's own login says more about it.
  let sentence = without(wanted[0], away);
  if (project && !(topic === "account" && signedIn())) {
    let answer;
    try { answer = await ask({ project }); } catch (error) { answer = { sentence: unreachable(error) }; }
    if (answer.state === "token") {
      const code = await run(file, args, { ...env, GH_TOKEN: answer.token });
      // What `gh` ends with when GitHub no longer takes its access.
      if ([1, 4].includes(code) && Date.now() >= answer.expiresAt) say(`Zeros' access to ${project} ended after ten minutes. Run the command again.`);
      return code;
    }
    sentence = answer.sentence ?? (answer.state === "none" ? missing(project) : reasonFor(answer, project));
  }
  const code = await run(file, args, env);
  // How `gh` says that nobody is signed in.
  if (code === 4) say(sentence);
  return code;
}

(what === "gh" ? gh(rest) : credential(rest[0], rest[1])).then(code => { process.exitCode = code; }, () => { say("Zeros couldn't answer."); process.exitCode = 1; });
