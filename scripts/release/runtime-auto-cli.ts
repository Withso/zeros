import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudWorkspaceChannelEnabled } from "../../apps/control-plane/src/cloud/channel-policy";
import { PromotionError, ReleaseIdentity, releaseSource, requireCheck } from "./contracts";
import { command, jsonClient, type Command } from "./io";
import { runtimeBuildConfig, RuntimeLiveIdentity, runtimeOrigin } from "./runtime-contracts";
import { runtimeCaller } from "./runtime-caller";
import { runtimeGithub } from "./runtime-github";
import { resolveRuntimeRelease, verifiedAlphaRuntime, waitForRuntimeCI, type RuntimeAutoDependencies } from "./runtime-auto";
import { runtimeJson, runtimeJsonSha256, runtimePublicationAttempt } from "./runtime-proof";
import { readAlphaReceipt } from "./runtime-receipt";
import { runtimeReleaseStore, runtimeStoreConfig, verifyAlphaArchive } from "./runtime-storage";

export async function runtimeAutoMain(args = process.argv.slice(2), env = process.env, options: { command?: Command; fetch?: typeof fetch } = {}) {
  requireCheck(args.length === 1 && ["--check", "--resolve", "--wait-ci"].includes(args[0]), "Usage: runtime-auto-cli.ts --check | --resolve | --wait-ci in a release workflow");
  if (args[0] === "--wait-ci") {
    const config = runtimeBuildConfig(env), github = runtimeGithub(config, env, options);
    await waitForRuntimeCI(config, github.read);
    await github.source();
    return;
  }
  const source = releaseSource(env), execute = options.command ?? command, json = jsonClient(options.fetch);
  const file = { alpha: "release-alpha.yml", production: "release.yml" } as const;
  const caller = runtimeCaller(file[source.channel], source.channel, source.channel === "alpha" ? "publish" : "promote");
  requireCheck(env.GITHUB_EVENT_NAME === caller.event && env.GITHUB_REF === `refs/heads/${source.branch}` &&
    env.GITHUB_WORKFLOW_REF === `${source.repository}/${caller.path}@refs/heads/${source.branch}` && env.GITHUB_WORKFLOW_SHA === source.sourceSha,
    "Automatic runtime resolution requires the exact release parent");
  requireCheck([undefined, "", "false", "true"].includes(env.ZEROS_CLOUD_WORKSPACES_ENABLED), "Invalid desktop cloud capability");
  const cloudEnabled = cloudWorkspaceChannelEnabled(source.channel) && env.ZEROS_CLOUD_WORKSPACES_ENABLED === "true";
  requireCheck(!cloudEnabled || env.ZEROS_RUNTIME_RELEASE === "enabled" && env.ZEROS_HOSTED_PROMOTION === "enabled",
    "Cloud release requires runtime and hosted promotion to be enabled");
  requireCheck((await execute("git", ["rev-parse", "HEAD"])).trim() === source.sourceSha, "Runtime resolver checkout differs from the release source");
  requireCheck(env.GITHUB_OUTPUT && env.GITHUB_STEP_SUMMARY, "Runtime resolution requires workflow output files");
  const ahead = args[0] === "--check";
  const read = (path: string) => json(`https://api.github.com/repos/${source.repository}${path}`, {
    headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
  });
  const deps: RuntimeAutoDependencies = {
    identity: channel => json(`${runtimeOrigin(channel)}/v1/release-identity`, { cache: "no-store" }),
    ancestor: async (before, after) => (await execute("git", ["merge-base", before, after])).trim() === before,
    changes: async (before, after) => (await execute("git", ["diff", "--name-only", "--no-renames", "-z", before, after, "--"])).split("\0").filter(Boolean),
    published: async proof => !!await runtimePublicationAttempt(source.repository, proof, read),
    alphaReceipt: async sourceSha => {
      const result = await readAlphaReceipt({ sourceSha, repository: source.repository, read, token: env.GH_TOKEN!, verifyBuild: ahead });
      if (ahead) {
        const store = runtimeReleaseStore(runtimeStoreConfig(env, "CLOUD_RUNTIME_ALPHA_STORE_"), source.repository);
        const { sha256, qualification } = result.release;
        try {
          const stored = await store.qualification(sha256, qualification.runId, qualification.runAttempt).catch(() => {
            throw new PromotionError("The stored worker qualification could not be read. Check the Alpha publication before retrying.");
          });
          requireCheck(runtimeJson(stored) === runtimeJson(result.publication), "Alpha's stored worker qualification differs from the release receipt");
          await verifyAlphaArchive(store, result.publication.manifest);
        } finally { store.close(); }
      }
      return result;
    },
  };
  const repairChoice = (fingerprint: string) => `receipt-${runtimeJsonSha256({ sourceSha: source.sourceSha, fingerprint })}`;
  const preflight = ahead && source.channel === "production";
  let destination: unknown;
  if (cloudEnabled) {
    // Only the old server's identity read can be deferred. GitHub and storage must answer.
    destination = await deps.identity(source.channel).catch(error => {
      if (!preflight || !(error instanceof PromotionError)) throw error;
      return undefined;
    });
    if (preflight && !RuntimeLiveIdentity.safeParse(destination).success) {
      // A ready server with Cloud disabled has no runtime pin or drain version.
      const status = ReleaseIdentity.pick({ channel: true, ready: true, cloud: true }).safeParse(destination);
      if (status.success) {
        requireCheck(status.data.channel === "production", "Hosted destination differs from this release; runtime resolution refused");
        requireCheck(status.data.cloud.enabled, "Production's Cloud is switched off, so switch it on before the release.");
      }
      const verified = await verifiedAlphaRuntime(source.sourceSha, deps).catch(failure => {
        if (!(failure instanceof PromotionError)) throw failure;
        throw new PromotionError(`Production did not answer with a usable release identity. ${failure.message} If this repair has no Alpha receipt, roll back at Railway first or bring the repair through main and Alpha.`);
      });
      const message = "Production did not answer with a usable release identity. The Alpha receipt and archive are verified. The new server will decide which worker to use.";
      console.log(`::warning::${message}`);
      await appendFile(env.GITHUB_STEP_SUMMARY, `${message}\n`);
      await appendFile(env.GITHUB_OUTPUT, `choice=${repairChoice(verified.fingerprint)}\n`);
      return;
    }
  }
  const repair = !ahead && source.channel === "production" && cloudEnabled && env.RUNTIME_CHECKED_CHOICE?.startsWith("receipt-");
  const changed = "The checked runtime choice changed after hosted promotion. Reconcile before retrying.";
  if (repair) {
    // Compare even if the recovered destination can now keep its own qualified worker.
    const checked = await deps.alphaReceipt(source.sourceSha);
    requireCheck(env.RUNTIME_CHECKED_CHOICE === repairChoice(checked.fingerprint), changed);
    deps.alphaReceipt = async () => checked;
  }
  const plan = await resolveRuntimeRelease({ ...source, cloudEnabled, ahead }, { ...deps, identity: async () => destination });
  if (source.channel === "production" && !repair) {
    // Hosted changes the server, never the destination worker. Bind even the current-pin skip.
    const worker = (destination as { worker?: unknown } | undefined)?.worker;
    const choice = runtimeJsonSha256({ sourceSha: source.sourceSha, plan, worker });
    if (ahead) {
      await appendFile(env.GITHUB_OUTPUT, `choice=${choice}\n`);
      return plan;
    }
    requireCheck(env.RUNTIME_CHECKED_CHOICE === choice, changed);
  }
  await appendFile(env.GITHUB_OUTPUT, Object.entries(plan).map(([key, value]) => `${key}=${value}\n`).join(""));
  await appendFile(env.GITHUB_STEP_SUMMARY, `Cloud runtime: ${plan.action} (${plan.reason}).\n`);
  return plan;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void runtimeAutoMain().catch(error => {
  console.error(error instanceof PromotionError ? error.message : "Runtime resolution failed; downstream publication refused");
  if (process.argv[2] === "--check") console.error("This release stopped before any Production changes.");
  process.exitCode = 1;
});
