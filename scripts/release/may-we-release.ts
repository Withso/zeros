import { resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { cloudWorkspaceChannelEnabled } from "../../apps/control-plane/src/cloud/channel-policy";
import { requireAlphaRanFirst } from "./alpha-first";
import { alphaAncestor } from "./alpha-frontier";
import { REQUIRED_CI, requiredCIEvidence } from "./ci";
import { PromotionError, ReleaseIdentity, SHA, type Channel } from "./contracts";
import { command, jsonClient } from "./io";
import { resolveRuntimeRelease, type RuntimeAutoDependencies } from "./runtime-auto";
import { readAlphaReceipt } from "./runtime-receipt";
import { runtimeOrigin } from "./runtime-contracts";
import { identityPin } from "./runtime-identity";
import { runtimeJson, runtimePublicationAttempt } from "./runtime-proof";
import { changedFiles, classifyChanges } from "./source";

const repository = "Withso/zeros";
const checks = [...REQUIRED_CI, { file: "release-alpha.yml", name: "Release (alpha)" }];
const releases = ["release-alpha.yml", "release.yml", "release-promote.yml", "runtime-release.yml",
  "controlled-cutover.yml", "relay-production.yml"];
const states = ["queued", "requested", "pending", "waiting", "in_progress"];
const commit = z.object({ sha: z.string().regex(SHA) });
const ref = z.object({ ref: z.string(), object: commit });
const pull = z.object({ number: z.number().int().positive(), auto_merge: z.object({}).nullable() });
const active = z.object({ total_count: z.number().int().nonnegative(), workflow_runs: z.array(z.object({
  path: z.string().min(1), id: z.number().int().positive(), status: z.string(),
})) });

export type Readers = Pick<RuntimeAutoDependencies, "identity" | "ancestor" | "changes" | "alphaReceipt"> & {
  pause(ms: number): Promise<void>;
  github(path: string): Promise<unknown>;
  commitCount(before: string, after: string): Promise<number>;
};

async function live(): Promise<Readers> {
  const token = (await command("gh", ["auth", "token", "--hostname", "github.com"], { timeout: 15_000 })).trim();
  if (!token) throw Error();
  const json = jsonClient();
  const github = (path: string) => json(`https://api.github.com/repos/${repository}${path}`, { cache: "no-store", headers: {
    authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
  } });
  return {
    github, pause,
    alphaReceipt: sourceSha => readAlphaReceipt({ repository, sourceSha, read: github, token }),
    identity: channel => json(`${runtimeOrigin(channel)}/v1/release-identity`, { cache: "no-store" }),
    ancestor: async (before, after) => (await command("git", ["merge-base", before, after])).trim() === before,
    changes: (before, after) => changedFiles(after, before),
    commitCount: async (before, after) => z.string().regex(/^\d+$/).transform(Number).parse(
      (await command("git", ["rev-list", "--count", `${before}..${after}`])).trim()),
  };
}

async function autoMerges(read: Readers["github"], facts: string[]) {
  for (let page = 1; page <= 100; page++) {
    const pulls = pull.array().parse(await read(`/pulls?state=open&per_page=100&page=${page}`));
    for (const pr of pulls) {
      if (pr.auto_merge) facts.push(`Auto-merge is enabled for https://github.com/${repository}/pull/${pr.number}`);
    }
    if (pulls.length < 100) return;
  }
  throw Error();
}

async function activeRuns(read: Readers, file: string, status: string) {
  // Runs can change state between GitHub counting the queue and returning its rows.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await read.pause(250);
    const page = active.parse(await read.github(`/actions/workflows/${file}/runs?status=${status}&per_page=100`));
    if (page.workflow_runs.length === page.total_count && page.workflow_runs.every(row => row.path === `.github/workflows/${file}`)) return page.workflow_runs;
  }
  throw Error();
}

async function snapshot(read: Readers) {
  const [alpha, production, main] = await Promise.all([
    read.identity("alpha"), read.identity("production"), read.github("/git/ref/heads/main"),
  ]);
  return { alpha, production, main: z.object({ object: commit }).parse(main).object.sha };
}

export async function checkRelease(version: string, read: Readers) {
  const reasons: string[] = [], facts: string[] = [];
  let summary = "", program = "";
  const result = () => {
    const notes = [summary, program].filter(Boolean);
    const lines = [...new Set([...facts, ...reasons])];
    if (notes.length) lines.push("To know, not a reason", ...notes);
    lines.push(reasons.length ? "NO" : "YES");
    return { ok: !reasons.length, text: lines.join("\n") };
  };
  async function inspect<T>(name: string, action: () => Promise<T>) {
    try { return await action(); }
    catch { reasons.push(`${name} couldn't be read.`); }
  }
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    reasons.push("Supply the release version as three numbers separated by dots.");
    return result();
  }
  const current = await inspect("The live release identities and main", () => snapshot(read));
  if (!current) return result();
  const { main, alpha, production } = current;
  function parse(channel: Channel, raw: unknown) {
    const name = channel === "alpha" ? "Alpha" : "Production";
    const seen = z.object({ sourceSha: z.string().regex(SHA) }).safeParse(raw);
    if (seen.success) facts.push(`${name} serves ${seen.data.sourceSha}.`);
    const identity = ReleaseIdentity.safeParse(raw);
    if (!identity.success || identity.data.channel !== channel) {
      reasons.push(`${name} readiness couldn't be read or the service is in maintenance or unready.`);
      return;
    }
    const { cloud, migrations } = identity.data;
    if (!cloud.enabled || cloud.state !== "healthy") reasons.push(`${name} Cloud is disabled or unhealthy.`);
    if (migrations.head !== migrations.expectedHead) reasons.push(`${name} has not reached its expected database step.`);
    return identity.data;
  }
  const candidate = parse("alpha", alpha), previous = parse("production", production);
  if (!candidate || !previous) return result();
  const { sourceSha } = candidate;
  if (sourceSha === previous.sourceSha) reasons.push("Production already serves this commit.");
  try { await requireAlphaRanFirst([previous.migrations.head], async () => alpha); }
  catch { reasons.push("Production's database is ahead of Alpha's or at a different step with the same number."); }

  async function verifyMain(head: string) {
    if (head === sourceSha) return;
    if (await alphaAncestor(sourceSha, head, read.github)) facts.push(`main is ahead at ${head.slice(0, 12)}.`);
    else reasons.push("The selected Alpha commit is outside main.");
  }
  const { github } = read;
  await Promise.all([
    ...checks.map(({ file, name }) => inspect(name, async () => {
      const data = await github(`/actions/workflows/${file}/runs?head_sha=${sourceSha}&per_page=100`);
      const evidence = requiredCIEvidence({ repository, sourceSha, releaseBranch: `release/${version}` }, file, name, data);
      if (evidence.warning) facts.unshift(evidence.warning);
      if (!evidence.succeeded) reasons.push(evidence.warning ?? (evidence.runId
        ? `${name} run ${evidence.runId} has not passed on its latest attempt (${evidence.attempt}).` : `${name} has no matching run for this commit.`));
    })),
    inspect("The Cloud program's release proof", async () => {
      const old = identityPin(production);
      const label = (pin: typeof old) => `${pin.sha256.slice(0, 12)}${pin.release ? " (commit " + pin.release.sourceSha.slice(0, 12) + ")" : ""}`;
      let selected = old;
      try {
        const plan = await resolveRuntimeRelease({ channel: "production", ahead: true, sourceSha,
          cloudEnabled: cloudWorkspaceChannelEnabled("production") }, {
          ...read, identity: async channel => current[channel],
          alphaReceipt: async sha => {
            const receipt = await read.alphaReceipt(sha);
            selected = { sha256: receipt.release.sha256, release: receipt.release };
            return receipt;
          },
          published: async proof => !!await runtimePublicationAttempt(repository, proof, github),
        });
        if (plan.action === "promote") {
          if (plan.runtime_sha256 !== selected.sha256) throw Error();
          facts.push("The release would take the Cloud program in this commit's Alpha receipt.");
          facts.push("The release workflow still needs to verify the program in storage.");
        } else if (plan.reason === "current") {
          selected = old;
          facts.push("Production already has a compatible Cloud program and would keep it.");
        } else {
          reasons.push("The release would skip the Cloud program because Cloud is disabled.");
          return;
        }
        program = `Cloud program ${label(old)} → ${label(selected)}.`;
      } catch (error) {
        if (!(error instanceof PromotionError)) throw error;
        reasons.push(`The Cloud program's release proof couldn't be read or verified. ${error.message}`);
      }
    }),
    inspect("The changes on main", () => verifyMain(main)),
    inspect("The changes waiting for auto-merge", () => autoMerges(github, facts)),
    ...states.map(status => inspect(`The ${status.replace("_", " ")} workflows`, async () => {
      const pages = await Promise.all(releases.map(file => activeRuns(read, file, status)));
      for (const row of pages.flat()) {
        (row.path === ".github/workflows/release-alpha.yml" ? facts : reasons).push(`${row.path.split("/").at(-1)} run ${row.id} is ${status.replace("_", " ")}.`);
      }
    })),
    ...[`tags/v${version}`, `heads/release/${version}`].map(name => inspect(name, async () => {
      const match = ref.array().parse(await github(`/git/matching-refs/${name}`)).find(row => row.ref === `refs/${name}`);
      if (!match) return;
      if (name.startsWith("tags/")) reasons.push(`Tag v${version} already exists.`);
      else if (match.object.sha !== sourceSha) reasons.push(`Branch release/${version} points to another commit.`);
    })),
    inspect("The release history", async () => {
      const commits = await read.commitCount(previous.sourceSha, sourceSha);
      const steps = (await read.changes(previous.sourceSha, sourceSha)).filter(path => classifyChanges([path]).migrations).length;
      summary = `${commits} commits since Production, ${steps} database step${steps === 1 ? "" : "s"}.`;
    }),
  ]);
  if (!reasons.length) await inspect("The final release identities", async () => {
    const end = await snapshot(read);
    if (runtimeJson(end.production) !== runtimeJson(production)) reasons.push("Production changed during the check. Run it again.");
    if (end.main !== main) await verifyMain(end.main);
    if (runtimeJson(end.alpha) !== runtimeJson(alpha)) {
      const latest = ReleaseIdentity.parse(end.alpha);
      await requireAlphaRanFirst([candidate.migrations.head], async () => end.alpha);
      if (!latest.cloud.enabled || latest.cloud.state !== "healthy" || latest.migrations.head !== latest.migrations.expectedHead)
        reasons.push("Alpha is no longer ready for release.");
      else facts.push(`Alpha now serves ${latest.sourceSha}. The selection stays at ${sourceSha}.`);
    }
  });
  return result();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void live().then(read => checkRelease(process.argv.length === 3 ? process.argv[2] : "", read)).then(report => {
    console.log(report.text);
    process.exitCode = report.ok ? 0 : 1;
  }).catch(() => {
    console.log("The release evidence couldn't be read.\nNO");
    process.exitCode = 1;
  });
}
