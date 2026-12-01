import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { parsePreviewTarget } from "../dev-preview-profile.mjs";
import { fullStages, runFullScenario } from "./full.mjs";

const previewId = /^[a-z0-9]{8}$/;
const sha = /^[0-9a-f]{40}$/;
const leaseGeneration = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const pending = new Set(["queued", "provisioning"]);
const requiredTools = ["zeros_dev_up", "zeros_dev_status", "zeros_dev_down", "workos_dev_sign_in_credential"];
const probeNames = ["whoami", "up", "ready", "fixture", "desktop", "home", "cloud", "desktop_stop", "down", "sweep"];
const sweepProviders = ["railway", "planetscale", "boat", "r2", "github", "workos"];

export class Unverified extends Error {}

function verifyRevision(preview, revision, id) {
  if (preview.id !== id || preview.branch !== revision.branch || !sha.test(revision.commit) ||
      preview.commit_sha !== revision.commit || preview.mode !== "standard") throw new Error("preview_revision_mismatch");
}

function leaseTarget(preview) {
  if (typeof preview.lease_generation !== "string" || !leaseGeneration.test(preview.lease_generation))
    throw new Error("preview_lease_mismatch");
  return parsePreviewTarget(`${preview.railway_slot}/${preview.lease_generation.replaceAll("-", "").slice(0, 12)}`);
}

export function targetFor(preview) {
  const target = leaseTarget(preview);
  if (preview.url !== `${target.controlPlaneUrl}/`) throw new Error("preview_route_mismatch");
  return target;
}

async function fixtureFor(call, id, request = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const result = await call("workos_dev_sign_in_credential", {
    ...request, environment: "dev", preview_id: id, public_key: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
  });
  if (result.preview_id !== id || !fixtureEmail.test(result.email) ||
      !/^[A-Za-z0-9_-]{342}$/.test(result.encrypted_password)) throw new Error("fixture_mismatch");
  const password = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(result.encrypted_password, "base64url"));
  try { return { email: result.email, password: password.toString("utf8") }; }
  finally { password.fill(0); }
}

const fixtureEmail = /^zd-test-[1-9][0-9]{0,29}@zeros\.build$/;

function sweepCounts(data) {
  return Object.fromEntries(sweepProviders.map(name => {
    const { status, remaining, orphaned } = data?.[name] ?? {};
    const verified = status === "verified" && Number.isSafeInteger(remaining) && remaining >= 0 &&
      Number.isSafeInteger(orphaned) && orphaned >= 0 && orphaned <= remaining;
    return [name, verified ? { status, remaining, orphaned } : { status: "unverified" }];
  }));
}

export async function acceptDev({ revision, connect, launch, health, cloudWorkspace, cloudOrganization, full = false, signal,
  wait = delay, timeout = 900_000 }) {
  const names = full ? [...probeNames.filter(name => name !== "home" && name !== "cloud"), ...fullStages] : probeNames;
  const steps = Object.fromEntries(names.map(name => [name, { status: "unverified", reason: "prerequisite_not_completed", ms: 0 }]));
  if (!full && !cloudWorkspace) steps.cloud.reason = "not_requested";
  steps.sweep.reason = "exact_deletion_receipt_unavailable";
  let gateway, id, desktop, down, observedTarget, deletedAt;
  let providers = sweepCounts();
  const report = { schema: "zeros.dev-acceptance/v1", environment: "dev", commit: revision.commit, steps };
  if (full) report.scenario = "full";
  async function step(name, reason, run) {
    const start = performance.now();
    try {
      const value = await run();
      steps[name] = { status: "passed", ms: Math.round(performance.now() - start) };
      return value;
    } catch (error) {
      const status = error instanceof Unverified ? "unverified" : "failed";
      steps[name] = { status, reason, ms: Math.round(performance.now() - start) };
      throw error;
    }
  }
  const env = { environment: "dev" };
  const call = (name, args, requestSignal = signal) => gateway.call(name, args, requestSignal);
  function observeTarget(preview) {
    if (preview.lease_generation == null) return;
    const current = leaseTarget(preview);
    if (observedTarget && observedTarget.value !== current.value) throw new Error("preview_lease_mismatch");
    observedTarget = current;
  }
  try {
    await step("whoami", "dev_access_or_grants_unavailable", async () => {
      gateway = await connect();
      const caller = await call("whoami", {});
      if (typeof caller.principal !== "string" || !caller.principal || !Array.isArray(caller.environments) ||
          caller.environments.length !== 1 || caller.environments[0] !== "dev" || !Array.isArray(caller.grants?.dev) ||
          !requiredTools.every(tool => caller.grants.dev.includes(tool))) throw new Unverified();
    });
    if (full && !gateway.fullFixtures) {
      await step("fixture", "two_synthetic_credentials_unavailable", async () => { throw new Unverified(); });
    }
    await step("up", "preview_admission_or_identity_failed", async () => {
      signal?.throwIfAborted();
      // A timeout can leave admission queued; do not retry an ambiguous create.
      const preview = await gateway.call("zeros_dev_up", { ...env, ...revision, mode: "standard" });
      if (!previewId.test(preview.id)) throw new Error("preview_id_missing");
      id = preview.id;
      verifyRevision(preview, revision, id);
      observeTarget(preview);
      if (preview.provisioning_configured !== true) throw new Unverified();
    });
    const target = await step("ready", "preview_readiness_failed", async () => {
      const deadline = Date.now() + timeout;
      for (;;) {
        signal?.throwIfAborted();
        const preview = await call("zeros_dev_status", { ...env, id });
        verifyRevision(preview, revision, id);
        observeTarget(preview);
        if (preview.status === "ready") {
          const target = targetFor(preview);
          const state = await health(target);
          const observed = state?.development;
          if (state?.ok !== true || observed?.kind !== "preview" || observed.id !== id ||
              observed.commit !== revision.commit || observed.lease !== target.lease || observed.slot !== target.slot) {
            throw new Error("preview_health_identity_mismatch");
          }
          return target;
        }
        if (!pending.has(preview.status) || Date.now() >= deadline) throw new Error("preview_not_ready");
        await wait(3000, undefined, { signal });
      }
    });
    const fixture = await step("fixture", full ? "two_synthetic_credentials_unavailable" : "synthetic_credential_unavailable", async () => {
      if (!full) return fixtureFor(call, id);
      const fixtures = await gateway.fullFixtures(id, request => fixtureFor(call, id, request));
      if (!Array.isArray(fixtures) || fixtures.length !== 2 ||
          !fixtures.every(user => fixtureEmail.test(user?.email) && typeof user?.password === "string" && user.password) ||
          fixtures[0].email === fixtures[1].email)
        throw new Error("distinct_fixture_users_required");
      return fixtures;
    });
    desktop = await step("desktop", "two_native_sign_ins_unverified", () => launch(target, fixture));
    if (full) {
      await runFullScenario({ id, target, gateway, desktop, cloudWorkspace, step, Unverified, report, signal });
    } else {
      await step("home", "home_chat_sync_or_reconnect_failed", () => desktop.home()).catch(() => {});
      if (cloudWorkspace)
        await step("cloud", "cloud_chat_sync_or_reconnect_failed", () => desktop.cloud(cloudWorkspace, cloudOrganization)).catch(() => {});
    }
  } catch {
    // Reports contain only fixed reason codes, never provider or Playwright errors.
  } finally {
    if (desktop) await step("desktop_stop", "native_shutdown_failed", () => desktop.close()).catch(() => {});
    if (id) {
      await step("down", "deletion_unconfirmed", async () => {
        const deadline = Date.now() + Math.min(timeout, 240_000);
        do {
          const result = await gateway.call("zeros_dev_down", { ...env, id });
          verifyRevision(result, revision, id);
          observeTarget(result);
          if (observedTarget && result.railway_slot !== observedTarget.slot) throw new Error("deletion_receipt_identity_mismatch");
          if (!Array.isArray(result.receipt)) throw new Error("deletion_receipt_missing");
          down = { status: result.status === "deleted" ? "deleted" : "pending", resources: result.receipt.length,
            deleted: result.receipt.filter(resource => resource?.state === "deleted").length };
          if (down.status === "deleted" && down.deleted === down.resources) {
            deletedAt = result.deleted_at;
            return;
          }
          if (Date.now() >= deadline) break;
          await wait(3000);
        } while (true);
        throw new Error("deletion_unconfirmed");
      }).catch(() => {});
      if (observedTarget && typeof deletedAt === "string" && Number.isFinite(Date.parse(deletedAt))) {
        await step("sweep", "sweep_inventory_unavailable_or_not_empty", async () => {
          const sweep = { branch: revision.branch, commit: revision.commit, slot: observedTarget.slot,
            lease: observedTarget.lease, deleted_at: deletedAt };
          const result = await gateway.call("zeros_dev_status", { ...env, id, sweep }).catch(() => { throw new Unverified(); });
          if (!result) throw new Unverified();
          if (result.id !== id || result.status !== "deleted" || result.environment !== "dev" || result.tool !== "zeros_dev_status") {
            throw new Error("sweep_identity_mismatch");
          }
          if (result.providers === undefined && result.lease === undefined &&
              result.railway_slot === sweep.slot && result.deleted_at === sweep.deleted_at) {
            verifyRevision(result, revision, id);
            throw new Unverified();
          }
          if (Object.entries(sweep).some(([key, expected]) => result[key] !== expected))
            throw new Error("sweep_identity_mismatch");
          providers = sweepCounts(result.providers);
          const evidence = Object.values(providers);
          if (evidence.some(provider => provider.status === "verified" && provider.remaining > 0))
            throw new Error("sweep_resources_remaining");
          if (evidence.some(provider => provider.status === "unverified")) throw new Unverified();
        }).catch(() => {});
      }
    }
    await gateway?.close().catch(() => {});
  }
  report.receipts = { ...report.receipts, down: { ...(id ? { preview_id: id } : {}), ...(down ?? { status: "unverified" }) },
    sweep: { status: steps.sweep.status, ...(steps.sweep.reason && { reason: steps.sweep.reason }), providers } };
  const required = names.filter(name => name !== "cloud" || cloudWorkspace);
  report.status = required.some(name => steps[name].status === "failed") ? "failed"
    : required.every(name => steps[name].status === "passed") ? "passed" : "unverified";
  return report;
}
