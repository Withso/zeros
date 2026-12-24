#!/usr/bin/env node
// pr-rules — check a pull request's title, description and commit messages
// against RULES.md §9. A squash merge copies the title and description into
// `main`, and this repository and its CI logs are public, so problems are
// reported by rule and location only, never with the text that matched.
//
// Usage: node scripts/ci/pr-rules.mjs --event <event.json> --commits <commits.json>
//   --event    the pull_request event payload (GITHUB_EVENT_PATH)
//   --commits  `gh api --paginate --slurp repos/<repo>/pulls/<n>/commits`

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { findSecrets } from "../secret-rules.mjs";

export const PR_TYPES = [
  "feat", "fix", "perf", "refactor", "test", "docs", "build", "ci", "chore", "revert",
];
export const PR_SCOPES = [
  "chat", "agents", "git", "review", "files", "terminal", "browser", "design", "sidebar",
  "settings", "ui", "engine", "cloud", "control-plane", "web", "ios", "android", "protocol",
  "release",
];
export const PR_SECTIONS = [
  "Why", "What changes", "Tests", "Rollout",
  "Local workspace impact", "Cloud workspace impact",
];
export const OPTIONAL_PR_SECTIONS = ["Screenshots", "Notes for reviewers"];
export const MAX_TITLE_LENGTH = 72;
export const MAX_DESCRIPTION_LENGTH = 3000;
// Repository automation keeps its generated title and description format.
// Agent apps open PRs on a person's behalf and follow every rule.
export const AUTOMATION_BOTS = [
  "dependabot[bot]", "github-actions[bot]", "renovate[bot]",
  "zeros-agent[bot]", "zeros-ci-incident-writer[bot]", "zeros-runtime-updater[bot]",
];

const TITLE = /^([a-z]+)(?:\(([^)]*)\))?(!)?: (.*)$/;
const SKIP_MARKER =
  /\[(?:skip\s+ci|ci\s+skip|no\s+ci|skip\s+actions|actions\s+skip)\]|skip-checks:\s*true\b/i;
const SIGNED_LINK =
  /https?:\/\/[^\s)>"']*(?:presigned|[?&](?:token|sig|signature|x-amz-signature|x-goog-signature|access_token)=)/i;
const CO_AUTHOR = /^[ \t>]*co-authored-by[ \t]*:/im;
const SESSION_LINK =
  /https?:\/\/(?:app|static)\.devin\.ai\/|https?:\/\/claude\.ai\/code\/[^\s)>"'\]]|\bconductor:\/\/|https?:\/\/(?:app\.)?conductor\.build\/(?:sessions?|chats?|workspaces?)\//i;
const EMAIL = /\b[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b/g;
const PUBLIC_EMAIL_DOMAIN =
  /^(?:example\.(?:com|org|net)|(?:[a-z0-9-]+\.)*(?:example|test|invalid|localhost)|(?:users\.)?noreply\.github\.com)$/i;

// A review bot appends its own summary between these markers after the author
// writes the description; it is not counted as the author's sections or length.
const BOT_SUMMARY =
  /<!-- This is an auto-generated comment: release notes by [^>]*?-->[\s\S]*?<!-- end of auto-generated comment: release notes by [^>]*?-->/g;
const visibleText = body => body.replace(BOT_SUMMARY, "").replace(/<!--[\s\S]*?(?:-->|$)/g, "");

function headings(body) {
  const found = [];
  let fence = null;
  for (const line of visibleText(body).split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    if (heading) found.push({
      level: heading[1].length,
      text: heading[2].replace(/[*_`]/g, "").trim().replace(/\s+/g, " ").replace(/:$/, "").toLowerCase(),
    });
  }
  return found;
}

function descriptionProblems(body) {
  const found = headings(body);
  const names = new Set(found.map(heading => heading.text));
  const problems = [];
  const missing = PR_SECTIONS.filter(section => !names.has(section.toLowerCase()));
  if (missing.length) problems.push(`description: add the missing sections: ${missing.join(", ")}`);
  const allowed = new Set([...PR_SECTIONS, ...OPTIONAL_PR_SECTIONS].map(section => section.toLowerCase()));
  if (found.some(heading => !allowed.has(heading.text)))
    problems.push("description: use only the RULES.md §9 section headings; turn other headings into bullets");
  const length = visibleText(body).trim().length;
  if (length > MAX_DESCRIPTION_LENGTH)
    problems.push(`description: keep it to ${MAX_DESCRIPTION_LENGTH} characters or fewer (it is ${length})`);
  return problems;
}

function titleProblems(title) {
  const match = TITLE.exec(title);
  if (!match)
    return [`title: use "type(scope): summary" or "type: summary" with a type from ${PR_TYPES.join(", ")}`];
  const [, type, scope, , summary] = match;
  const problems = [];
  if (!PR_TYPES.includes(type)) problems.push(`title: the type must be one of ${PR_TYPES.join(", ")}`);
  if (scope !== undefined && !PR_SCOPES.includes(scope))
    problems.push(`title: the scope must be one of ${PR_SCOPES.join(", ")}, or left out`);
  if (!/^[a-z`]/.test(summary)) problems.push("title: start the summary with a lowercase imperative verb");
  if (/[.。]$/.test(summary)) problems.push("title: drop the full stop at the end");
  if (/#\d/.test(title)) problems.push("title: move issue and PR numbers to the description");
  if (title.length > MAX_TITLE_LENGTH)
    problems.push(`title: keep it to ${MAX_TITLE_LENGTH} characters or fewer (it is ${title.length})`);
  return problems;
}

function textProblems(where, text) {
  const problems = [];
  const add = (rule) => problems.push(`${where}: ${rule}`);
  if (CO_AUTHOR.test(text)) add("remove the Co-Authored-By trailer");
  if (SESSION_LINK.test(text)) add("remove the agent session link");
  if (SIGNED_LINK.test(text)) add("remove the signed or token-bearing link");
  if (SKIP_MARKER.test(text)) add("remove the CI skip marker");
  for (const { line, rule } of findSecrets(text)) add(`line ${line} looks like a credential (${rule}); rotate it, then remove it`);
  for (const match of text.matchAll(EMAIL)) {
    if (PUBLIC_EMAIL_DOMAIN.test(match[1]) || /^git@/i.test(match[0])) continue;
    add("remove the email address");
    break;
  }
  return problems;
}

/** Every RULES.md §9 problem in a pull request; safe-text rules apply to automation too. */
export function checkPullRequest({ title = "", body = "", automationAuthor = false, commits = [] }) {
  const problems = automationAuthor ? [] : titleProblems(title);
  if (!automationAuthor) problems.push(...descriptionProblems(body));
  problems.push(...textProblems("title", title), ...textProblems("description", body));
  for (const commit of commits)
    problems.push(...textProblems(`commit ${String(commit.sha ?? "").slice(0, 9)}`, String(commit.message ?? "")));
  return problems;
}

export function readPullRequest(event, pages) {
  const pr = event?.pull_request;
  if (!pr || typeof pr.title !== "string") throw new Error("The event has no pull request.");
  const list = Array.isArray(pages) ? pages.flat() : [];
  return {
    title: pr.title,
    body: typeof pr.body === "string" ? pr.body : "",
    automationAuthor: pr.user?.type === "Bot" && AUTOMATION_BOTS.includes(pr.user.login),
    commits: list.map(entry => ({ sha: entry?.sha, message: entry?.commit?.message })),
  };
}

const USAGE = "Usage: node scripts/ci/pr-rules.mjs --event <event.json> --commits <commits.json>\n";

export function runCli({ argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr } = {}) {
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (!["--event", "--commits"].includes(flag) || !argv[index + 1] || args[flag]) {
      stderr.write(USAGE);
      return 2;
    }
    args[flag] = argv[index + 1];
  }
  if (!args["--event"] || !args["--commits"]) {
    stderr.write(USAGE);
    return 2;
  }
  let pr;
  try {
    pr = readPullRequest(
      JSON.parse(readFileSync(args["--event"], "utf8")),
      JSON.parse(readFileSync(args["--commits"], "utf8")),
    );
  } catch {
    stderr.write("pr rules: could not read the pull request event or its commits.\n");
    return 2;
  }
  const problems = checkPullRequest(pr);
  if (!problems.length) {
    stdout.write(`✓ pr rules — title, description and ${pr.commits.length} commit message(s) follow RULES.md §9\n`);
    return 0;
  }
  stderr.write(`✖ pr rules — ${problems.length} problem(s); see RULES.md §9:\n`);
  for (const problem of problems) stderr.write(`  • ${problem}\n`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runCli();
}
