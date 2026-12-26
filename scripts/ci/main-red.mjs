#!/usr/bin/env node
// Keep ONE open issue "main is red at <sha>" while push Preflight on main is
// failing, and close it when a later commit's push Preflight is green. When
// nothing but tests failed on main's newest commit and its Alpha gate is red, run
// those jobs once more.
// Runs from the default branch (workflow_run). No PR comments; issues only.

import { pathToFileURL } from "node:url";

const TITLE = /^main is red at [0-9a-f]{7,40}\b/;
const MARKER = /<!-- main-red-sha: ([0-9a-f]{40}) -->/;
const RED = new Set(["failure", "timed_out", "startup_failure"]);
const WEEK_MS = 7 * 86_400_000;

// The only jobs that may run again, each with the one step that may have failed: its tests. Part 1 of the vitest
// suite also owns the secret, licence and migration guards, so a job's name alone doesn't say that a test failed.
const TESTS = {
  vitest: [/^tests-vitest \(\d+\/\d+\)$/, "Run vitest suite"],
  server: [/^control-plane database \(\d+\)$/, "Control-plane tests (migrations + auth/invite contracts)"],
  smoke: [/^tests-ui-smoke \(\d+\/\d+\)$/, "Run composer UI smoke shard"],
};
// These only sum up other jobs, so each counts as a test only beside one of its own.
const SUMS = { test: ["vitest"], "control plane": ["server"], "ui-smoke (composer)": ["smoke"], "alpha-gate": ["vitest", "server"] };

const testKind = (job) => Object.keys(TESTS).find((kind) => TESTS[kind][0].test(job.name ?? "") && job.conclusion === "failure" &&
  job.steps?.some((step) => step.conclusion === "failure") &&
  job.steps.every((step) => step.conclusion !== "failure" || step.name === TESTS[kind][1]));

/** The failed tests a job's log names, by file and name. Empty when the log doesn't say. */
export function failedTests(kind, log) {
  // eslint-disable-next-line no-control-regex
  const lines = log.split("\n").map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, ""));
  let names = [];
  if (kind === "smoke") {
    const checks = lines.findLast((line) => /^ui-smoke-composer.*: \d+ failure\(s\): /.test(line))?.replace(/^.*? failure\(s\): /, "");
    const last = lines.slice(lines.findLastIndex((line) => line.includes(": retrying ")) + 1);
    // A scenario that threw is reported as a crash; the first frame of its stack is the file with the failed check.
    names = !checks ? [] : checks.endsWith("harness run crashed")
      ? [last.join("\n").match(/\((?:file:\/\/)?\/\S*\/(scripts\/ui-smoke-[\w-]+\.mjs):/)?.[1]] : [checks];
  } else {
    // Tests print into this log too: only vitest's own summary at its end counts.
    const summary = lines.findLastIndex((line) => /⎯ Failed Suites \d+ ⎯/.test(line));
    const from = summary >= 0 ? summary : lines.findLastIndex((line) => /⎯ Failed Tests \d+ ⎯/.test(line));
    if (from >= 0) names = lines.slice(from).map((line) => line.match(/^ FAIL {2}(\S.*)$/)?.[1]);
  }
  return [...new Set(names.filter(Boolean).map((name) => name.replaceAll("`", "'").trim().slice(0, 200)))];
}

const testLine = (name, sha, url) => `- \`${name}\` at [${sha.slice(0, 12)}](${url})`;
const testLines = (body) => [...(body ?? "").matchAll(/^- `([^`]+)` at \[([0-9a-f]{12})\]\(\S+\)$/gm)]
  .map(([line, name, sha]) => ({ line, name, sha }));

/** api(method, route, body?) → parsed JSON, or a job log's text; route is relative to repos/<repo>. */
export async function updateMainRed({ api, run, log = console.log, now = Date.now }) {
  const { id, head_sha: sha, conclusion, html_url: url, event, head_branch: branch } = run;
  if (event !== "push" || branch !== "main" || !/^[0-9a-f]{40}$/.test(sha ?? "")) return "ignored";
  const open = (await api("GET", "/issues?state=open&per_page=100"))
    .filter((issue) => !issue.pull_request && TITLE.test(issue.title ?? ""));
  const issue = open[0];
  const issueSha = issue?.body?.match(MARKER)?.[1];
  // Runs finish out of order: act only for a commit at or after the recorded one.
  const atOrAfter = async () => {
    if (!issueSha || issueSha === sha) return true;
    const compare = await api("GET", `/compare/${issueSha}...${sha}`);
    return compare?.status === "ahead" || compare?.status === "identical";
  };
  if (RED.has(conclusion)) {
    const older = issue && !(await atOrAfter());
    const jobs = (await api("GET", `/actions/runs/${id}/jobs?per_page=100&filter=latest`)).jobs
      .filter((job) => RED.has(job.conclusion) || job.conclusion === "cancelled");
    const failed = [];
    for (const job of jobs) {
      const kind = testKind(job);
      failed.push({ job, kind, tests: kind ? failedTests(kind, await api("GET", `/actions/jobs/${job.id}/logs`)) : [] });
    }
    const known = testLines(issue?.body), names = [...new Set(failed.flatMap(({ tests }) => tests))];
    const tests = [...known.map(({ line }) => line),
      ...names.filter((name) => !known.some((test) => test.name === name && test.sha === sha.slice(0, 12))).map((name) => testLine(name, sha, url))].slice(-40);
    await reportAgain({ api, names, sha, url, log, since: now() - WEEK_MS });
    if (older) {
      if (tests.length > known.length) await api("PATCH", `/issues/${issue.number}`, { body: [issue.body.trimEnd(), ...tests.slice(known.length)].join("\n") });
      return "older-red";
    }
    const again = await runAgain({ api, run, failed, log });
    const body = [`<!-- main-red-sha: ${sha} -->`, `Push Preflight failed on \`main\` at ${sha}: ${url}`, "",
      "Failed jobs:", ...jobs.map((job) => `- [${job.name}](${job.html_url}) (${job.conclusion})`), "",
      ...(again ? ["Only tests failed, so these jobs run once more. The run above shows how that ends."] : run.run_attempt > 1 ? ["These jobs failed again when they were repeated."] : []),
      "Fix forward with a PR (or rerun the failed jobs if the failure is a flake). This issue closes on the next green push Preflight.",
      ...(tests.length ? ["", "Failed tests:", ...tests] : [])].join("\n");
    const title = `main is red at ${sha.slice(0, 12)}`;
    if (issue) { await api("PATCH", `/issues/${issue.number}`, { title, body }); log(`Refreshed #${issue.number}: ${title}`); return "refreshed"; }
    const created = await api("POST", "/issues", { title, body });
    log(`Opened #${created.number}: ${title}`);
    return "opened";
  }
  if (conclusion === "success" && issue) {
    if (!(await atOrAfter())) return "older-green";
    await api("POST", `/issues/${issue.number}/comments`, { body: `Push Preflight is green again at ${sha}: ${url}` });
    await api("PATCH", `/issues/${issue.number}`, { state: "closed", state_reason: "completed" });
    log(`Closed #${issue.number}`);
    return "closed";
  }
  return "unchanged";
}

/** Repeat the failed jobs once: on the first attempt, while the commit is still main's newest, and only if every
 * failed job is a test whose log names what failed, or sums such jobs up. Anything else, a migration's test
 * included, stays red until a person looks. So does a run whose Alpha gate is green: its release has passed that
 * gate and is publishing, and each of its steps reads the gate again in the newest attempt. */
async function runAgain({ api, run, failed, log }) {
  const kinds = new Set(failed.map(({ kind }) => kind).filter(Boolean));
  const chance = run.run_attempt === 1 && run.conclusion === "failure" && kinds.size > 0 && failed.some(({ job }) => job.name === "alpha-gate") && failed.every(({ job, kind, tests }) =>
    kind ? tests.length > 0 && !tests.some((name) => /migrat/i.test(name)) : SUMS[job.name]?.some((of) => kinds.has(of)));
  if (!chance || (await api("GET", "/commits/main")).sha !== run.head_sha) return false;
  try {
    await api("POST", `/actions/runs/${run.id}/rerun-failed-jobs`);
    log(`Repeated the failed jobs of run ${run.id}`);
    return true;
  } catch (error) { log(`The failed jobs could not be repeated: ${error.message}`); return false; }
}

/** A test that already failed on main within the week, with main green in between, gets an issue of its own:
 * it closes with the PR that repairs it, not with the next green run. */
async function reportAgain({ api, names, sha, url, since, log }) {
  if (!names.length) return;
  const issues = (await api("GET", `/issues?state=all&creator=${encodeURIComponent("github-actions[bot]")}&since=${new Date(since).toISOString()}&per_page=100`))
    .filter((issue) => !issue.pull_request);
  const past = issues.filter((issue) => issue.state === "closed" && TITLE.test(issue.title ?? "") && Date.parse(issue.created_at) >= since)
    .flatMap((issue) => testLines(issue.body));
  for (const name of names) {
    const before = past.filter((test) => test.name === name && test.sha !== sha.slice(0, 12));
    const title = `Test failed on main again: ${name}`;
    if (!before.length || issues.some((issue) => issue.state === "open" && issue.title === title)) continue;
    const created = await api("POST", "/issues", { title, body: [
      "This test failed on `main` more than once within a week. It needs a PR that repairs the test or the fault it found.", "",
      ...new Set(before.map(({ line }) => line)), testLine(name, sha, url)].join("\n") });
    log(`Opened #${created.number}: ${title}`);
  }
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY;
  const api = async (method, route, body) => {
    const response = await fetch(`https://api.github.com/repos/${repository}${route}`, { method,
      headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw new Error(`GitHub ${method} ${route.split("?")[0]} failed (${response.status})`);
    const text = await response.text();
    return route.endsWith("/logs") ? text : JSON.parse(text || "{}");
  };
  const run = await api("GET", `/actions/runs/${process.env.RUN_ID}`);
  console.log(`main-red: ${await updateMainRed({ api, run })}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
