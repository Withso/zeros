#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { createInterface } from "node:readline/promises";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { ensureWorkspace, acquireWorkspaceLock, systemEnvironment, previewControllerBuild, privateDirectory, writePrivateFile, saveWorkspace, readPrivateJson } from "./state.mjs";
import { loadProfile, profileIssues, publicDevProfile, backendEnvironment, webEnvironment, cloudV2Switches } from "./profile.mjs";
import { ensureTunnel, configureTunnel, deleteTunnel } from "./cloudflare.mjs";
import { ensureWorkosWebhook, enableWorkosWebhook, pauseWorkosWebhook, deleteWorkosWebhook } from "./workos.mjs";
import { startPostgres, pickServicePorts, migratePostgres, databaseCommand } from "./postgres.mjs";
import { DevelopmentProcesses, run, waitForHttp, waitForDevSignIn, withDevPortRetry } from "./processes.mjs";
import { ensureDevAuthEnvironment } from "../dev-auth-profile.mjs";
import { fetchPreviewAuthEnvironment, parsePreviewFixtures, parsePreviewTarget, previewInstanceSlugs,
  previewSessionRegistrations, writePreviewSessionAssignments } from "../dev-preview-profile.mjs";
import { acquireCheckoutLauncherLock } from "../exclusive-file-lock.mjs";
import { cloudSeedMessage, cloudSeedNeeded, readLocalSeed, recordCloudSeed, saveLocalSeed } from "./cloud-local-seed-state.mjs";
import { REBOOT_RECOVERED, currentBoot, recoverLaunchAfterReboot } from "./reboot-recovery.mjs";
import { maintainLocalRuntimes, maintainLocalWebhooks, markLocalRuntime, removeLocalRuntimeUses, resolveLocalRuntime, runtimeRetentionSummary,
  RUNTIME_USE_REFRESH_MS, webhookCleanupSummary } from "./cloud-local-runtime.mjs";
import { prepareAlphaLaunch } from "../alpha-instance.mjs";
import { fixtureBindingDigest } from "./hosted-fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// `backend` is the former headless action; Zeros Dev now always runs headless.
const action = process.argv[2] === "backend" ? "start" : process.argv[2] ?? "start";
const watch = !process.argv.includes("--run-only");

async function verifyAlpha(profile) {
  if (profile.workos?.environment !== "alpha") return;
  const auth = await ensureDevAuthEnvironment({ processEnv: {} });
  if (auth.issue || auth.source === "none" || auth.env.AUTH_DESKTOP_CLIENT_ID !== profile.workos.desktopClientId ||
      auth.env.AUTH_ISSUER !== `https://api.workos.com/user_management/${profile.workos.webClientId}`) {
    throw new Error("The explicitly shared Alpha identity no longer matches Alpha's published auth contract; refresh the private profile");
  }
}

/** Seeds this instance's test organization once; a missing sign-in is guidance,
 * not a failure, so the stack stays up for the user to sign in. */
async function seedCloud(workspace, profile, ports) {
  const { seedLocalEnvironment } = await import("./local-seed.mjs");
  const unlock = acquireWorkspaceLock(workspace, "seed.lock");
  try {
    const seed = { ...workspace, state: { ...workspace.state, ...readLocalSeed(workspace) } };
    const result = await seedLocalEnvironment(seed, profile, ports, root);
    recordCloudSeed(seed.state, result); saveLocalSeed(seed);
    console.log(`[zeros-dev] ${cloudSeedMessage(result)}`);
    return result;
  } finally { unlock(); }
}

async function seedRunning(workspace, profile) {
  const receipt = workspace.state.launcher, ports = workspace.state.ports;
  if (!receipt || !Number.isInteger(ports?.api)) throw new Error("Start the stack with pnpm electron:cloud first, then run --seed");
  await waitForHttp(`http://127.0.0.1:${ports.api}/healthz`, { timeout: 10_000,
    accept: async response => response.ok && (await response.json()).development?.owner === workspace.state.owner });
  await seedCloud(workspace, profile, ports);
}

/** Reset deletes this checkout's cloud VMs, snapshots and local data. */
async function confirmReset(workspace) {
  if (process.argv.includes("--yes")) return;
  if (!process.stdin.isTTY) throw new Error("Reset deletes this checkout's cloud workspaces and data; pass --yes to confirm without a prompt");
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question(`[zeros-dev] Reset deletes this checkout's cloud workspaces, snapshots and local data. Type ${workspace.state.owner} to continue: `);
    if (answer.trim() !== workspace.state.owner) throw new Error("Reset cancelled; nothing was deleted");
  } finally { prompt.close(); }
}

async function pauseStoppedWebhook(workspace) {
  if (!workspace.state.workosWebhook || workspace.state.workosWebhook.deleted) return;
  // Serialize an idle --stop with a new start. A stale in-memory receipt must
  // never pause a successor's live endpoint or overwrite its launch receipt.
  const release = acquireWorkspaceLock(workspace);
  try {
    const current = readPrivateJson(workspace.file);
    if (current.owner !== workspace.state.owner || current.instanceId !== workspace.state.instanceId || current.launcher) {
      throw new Error("Development webhook pause requires confirmed shutdown of the original instance");
    }
    await pauseWorkosWebhook({ ...workspace, state: current }, loadProfile(undefined, { root }));
  } finally { release(); }
}

async function stop(workspace) {
  const receipt = workspace.state.launcher;
  if (!receipt) {
    if (fs.existsSync(path.join(workspace.directory, "run.lock")))
      throw new Error("Development shutdown could not be confirmed; the supervisor is still starting. Retry --stop.");
    return pauseStoppedWebhook(workspace);
  }
  try {
    const response = await fetch(`http://127.0.0.1:${receipt.port}/stop`, { method: "POST", redirect: "error",
      headers: { authorization: `Bearer ${receipt.token}` }, signal: globalThis.AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error();
  } catch {
    if (recoverLaunchAfterReboot(workspace)) { console.log(REBOOT_RECOVERED); await pauseStoppedWebhook(workspace); return; }
    throw new Error("The Dev supervisor is unavailable; existing state was preserved. Inspect pnpm electron:cloud --doctor before recovering its processes.");
  }
  const deadline = Date.now() + 45_000;
  while (fs.existsSync(path.join(workspace.directory, "run.lock"))) {
    if (Date.now() > deadline) throw new Error("Development shutdown has not completed; retry after it drains");
    await delay(250);
  }
  // A lost lock is not proof of cleanup. Only the original supervisor may
  // clear its receipt after every owned service tree and PostgreSQL exit.
  const current = readPrivateJson(workspace.file);
  if (current.owner !== workspace.state.owner || current.instanceId !== workspace.state.instanceId || current.launcher)
    throw new Error("Development shutdown could not be confirmed; existing state was preserved. Retry --stop after inspecting the supervisor.");
  await pauseStoppedWebhook({ ...workspace, state: current });
  console.log("[zeros-dev] Backend processes stopped for this checkout.");
}

async function start(workspace, profile) {
  if (workspace.state.status !== "active") throw new Error("This development workspace is archived or awaiting cleanup; finish pnpm electron:cloud --reset before restarting it");
  // A dead supervisor PID alone does not prove that its service descendants
  // exited. Do not recover the lock and overwrite that run's only receipt,
  // unless the machine has rebooted since, which ends every process.
  if (recoverLaunchAfterReboot(workspace)) console.log(REBOOT_RECOVERED);
  if (workspace.state.launcher)
    throw new Error("The previous launch has not confirmed shutdown; run pnpm electron:cloud --stop before starting again. Existing state was preserved.");
  const issues = profileIssues(profile, { cloud: Boolean(profile.cloud) });
  if (issues.length) throw new Error(issues.join("\n"));
  const seed = readLocalSeed(workspace);
  if (seed.fixture && (profile.fixture?.staffAccess === false || seed.fixture.staffAccess === false || seed.cloudSeed?.staffRole === null)) {
    fixtureBindingDigest(seed, { ...profile.fixture, bootstrapOrganization: true });
  }
  const release = acquireWorkspaceLock(workspace), processes = new DevelopmentProcesses();
  const env = systemEnvironment(), runId = randomUUID(), token = randomUUID();
  let postgres, server, runtimeUse;
  const abort = () => processes.controller.abort(new Error("Development shutdown requested"));
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, abort);
  const signal = processes.controller.signal;
  try {
    server = createServer(async (request, response) => {
      const actual = Buffer.from(request.headers.authorization ?? ""), expected = Buffer.from(`Bearer ${token}`);
      if (request.method !== "POST" || request.url !== "/stop" || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        response.writeHead(404).end(); return;
      }
      response.writeHead(202).end(); abort();
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    workspace.state.launcher = { port: server.address().port, token, runId, pid: process.pid, boot: currentBoot() ?? undefined };
    saveWorkspace(workspace);
    await verifyAlpha(profile); signal.throwIfAborted();
    // No integration secrets enter compilers, dependency installers or Electron.
    for (const file of ["node_modules/.bin/tsup", "apps/control-plane/node_modules/pg", "apps/web/node_modules/wrangler"]) {
      if (!fs.existsSync(path.join(root, file))) throw new Error("Dependencies are missing. Run the repository's Conductor setup script before starting Dev.");
    }
    await run("cloudflared", ["--version"], { env, signal, label: "Cloudflare connector check" });
    const ports = await pickServicePorts();
    console.log("[zeros-dev] Building this checkout's backend and auth web facade");
    await run("pnpm", ["--dir", "apps/control-plane", "build"], { cwd: root, env, signal, timeout: 180_000, label: "Control-plane build" });
    console.log("[zeros-dev] Selecting this checkout's worker runtime (build and publish if missing)");
    const runtime = await resolveLocalRuntime(workspace, profile, root, { signal });
    // Best effort: a storage hiccup here must not stop Dev. A runtime nobody has marked is never removed.
    const runtimeOptions = { previous: process.env.ZEROS_CLOUD_V2_RUNTIME_PREVIOUS_SHA256 };
    await maintainLocalRuntimes(workspace, profile, root, runtime, runtimeOptions).then(plan => console.log(`[zeros-dev] ${runtimeRetentionSummary(plan)}`),
      () => console.log("[zeros-dev] Worker runtime use was not recorded and cleanup was skipped; the next start retries."));
    // Before ensureWorkosWebhook, so a checkout whose endpoint another checkout removed creates a new one.
    await maintainLocalWebhooks(workspace, profile, root).then(plan => console.log(`[zeros-dev] ${webhookCleanupSummary(plan)}`),
      () => console.log("[zeros-dev] Abandoned WorkOS endpoint cleanup was skipped; the next start retries."));
    runtimeUse = setInterval(() => void markLocalRuntime(workspace, profile, root, runtime, runtimeOptions).catch(() => {}), RUNTIME_USE_REFRESH_MS);
    runtimeUse.unref();
    await run("npm", ["--prefix", "apps/web", "run", "build"], { cwd: root, env, signal, timeout: 180_000, label: "Auth web build" });
    console.log("[zeros-dev] Starting isolated PostgreSQL and applying release migrations");
    postgres = await startPostgres(workspace, profile, ports, root); signal.throwIfAborted();
    await migratePostgres(workspace, profile, ports, root); signal.throwIfAborted();
    const tunnel = await ensureTunnel(workspace, profile.cloudflare); signal.throwIfAborted();
    await configureTunnel(workspace, profile.cloudflare, ports); signal.throwIfAborted();
    await ensureWorkosWebhook(workspace, profile); signal.throwIfAborted();
    // Keep the local rehearsal's saved capability names readable across launcher versions.
    // The full retention rehearsal also requires Keep and age-based removal.
    workspace.state.cloudSwitches = { ...cloudV2Switches(process.env), CLOUD_V2_READY_COPIES_ENABLED: "true",
      CLOUD_V2_PERSONAL_CLOUD_ENABLED: "true", CLOUD_V2_RETENTION_ENABLED: "false" };
    saveWorkspace(workspace);
    const apiEnv = { ...env, ...backendEnvironment(workspace, profile, ports, runId,
      { ZEROS_CLOUD_V2_RUNTIME_SHA256: runtime, ...cloudV2Switches(process.env) }),
      ...(process.env.ZEROS_CLOUD_V2_RUNTIME_PREVIOUS_SHA256 ? { CLOUD_V2_RUNTIME_PREVIOUS_SHA256: process.env.ZEROS_CLOUD_V2_RUNTIME_PREVIOUS_SHA256 } : {}) };
    const apiCwd = path.join(root, "apps/control-plane"), logs = privateDirectory(workspace.directory, "logs");
    processes.start("Control plane", process.execPath, watch
      ? [path.join(apiCwd, "node_modules/tsx/dist/cli.mjs"), "watch", "--clear-screen=false", "src/index.ts"]
      : [path.join(apiCwd, "dist/index.js")], { cwd: apiCwd, env: apiEnv, logFile: path.join(logs, "control-plane.log") });
    const healthy = async response => {
      if (!response.ok) return false;
      const health = await response.json();
      return health.development?.owner === workspace.state.owner && health.development?.runId === runId;
    };
    await waitForHttp(`http://127.0.0.1:${ports.api}/healthz`, { signal, accept: healthy, label: "Control plane on loopback" });
    // A private working directory prevents Wrangler loading a checkout's
    // .dev.vars or .env and silently mixing its hosted configuration into Dev.
    const webRoot = privateDirectory(workspace.directory, "web");
    const functions = path.join(webRoot, "functions"), sourceFunctions = path.join(root, "apps/web/functions");
    if (fs.existsSync(functions)) {
      if (!fs.lstatSync(functions).isSymbolicLink() || fs.realpathSync(functions) !== fs.realpathSync(sourceFunctions)) throw new Error("Development web source ownership changed");
    } else fs.symlinkSync(sourceFunctions, functions, "dir");
    writePrivateFile(path.join(webRoot, "package.json"), '{"type":"module","private":true}\n');
    writePrivateFile(path.join(webRoot, ".dev.vars"), "");
    processes.start("Auth web facade", process.execPath, [path.join(root, "apps/web/node_modules/wrangler/bin/wrangler.js"),
      "pages", "dev", path.join(root, "apps/web/dist"), "--ip", "127.0.0.1", "--port", String(ports.web),
      "--inspector-port", "0", "--compatibility-date", "2026-07-10",
      "--persist-to", privateDirectory(webRoot, "state"), "--log-level", "error",
      ...Object.entries(webEnvironment(workspace, profile, ports.api)).flatMap(([key, value]) => ["--binding", `${key}=${value}`]),
    ], { cwd: webRoot, env: { ...env, WRANGLER_SEND_METRICS: "false" }, logFile: path.join(logs, "auth-web.log") });
    await waitForHttp(`http://127.0.0.1:${ports.web}/`, { signal, label: "Auth web facade" });
    processes.start("Cloudflare connector", "cloudflared", ["tunnel", "--no-autoupdate", "--metrics", `127.0.0.1:${ports.tunnelMetrics}`,
      "run", "--token-file", tunnel.tokenFile], { cwd: root, env, logFile: path.join(logs, "cloudflared.log") });
    const publicProfile = publicDevProfile(workspace, profile);
    await waitForHttp(`${publicProfile.apiOrigin}/healthz`, { signal, timeout: 120_000, accept: healthy, label: "Control plane through the tunnel" });
    await waitForDevSignIn(publicProfile, { signal, timeout: 120_000 });
    signal.throwIfAborted();
    await enableWorkosWebhook(workspace, profile); signal.throwIfAborted();
    // A missing fixture input is guidance, not a reason to tear the stack down:
    // fix it, then run pnpm electron:cloud --seed against this running stack.
    if (cloudSeedNeeded(readLocalSeed(workspace), profile.fixture)) await seedCloud(workspace, profile, ports).catch(error =>
      console.log(`[zeros-dev] Cloud test organization not seeded: ${error.message}. Fix it, then run pnpm electron:cloud --seed`));
    signal.throwIfAborted();
    console.log(`[zeros-dev] Ready: ${publicProfile.apiOrigin}`);
    console.log(`[zeros-dev] Identity: ${publicProfile.authEnvironment}; cloud v2 worker runtime ${apiEnv.CLOUD_V2_RUNTIME_SHA256.slice(0, 12)}. Data persists after shutdown.`);
    console.log("[zeros-dev] Headless: run gate0 with --local against this stack; pnpm electron:cloud --stop shuts it down.");
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    if (signal.reason?.message !== "Development shutdown requested") throw signal.reason;
  } finally {
    if (runtimeUse) clearInterval(runtimeUse);
    let pauseFailed = false;
    try { await pauseWorkosWebhook(workspace, profile); }
    catch {
      pauseFailed = true;
      console.warn("[zeros-dev] WorkOS webhook pause is pending; owned processes will still stop. Retry pnpm electron:cloud --stop.");
    }
    await processes.stop();
    if (postgres) await postgres.stop();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    delete workspace.state.launcher; saveWorkspace(workspace); release();
    for (const sig of ["SIGINT", "SIGTERM"]) process.off(sig, abort);
    if (pauseFailed) throw new Error("Dev processes stopped, but the WorkOS webhook pause was not confirmed. Retry pnpm electron:cloud --stop.");
  }
}

/** `pnpm electron:dev --env <slot>/<lease> [--instances N] [--fixture a,b]`: N Dev desktops,
 * each its own isolated instance, against one hosted preview. Only the
 * preview's validated public values reach them; the shared Alpha profile and
 * its lock are not involved. The checkout lock covers the build and every copy
 * that runs from it. */
async function launchPreviewDesktops(acceptance, controllerBuild) {
  const target = parsePreviewTarget(process.argv[3]);
  const slugs = previewInstanceSlugs(target, process.argv[4] === "--instances" ? Number(process.argv[5]) : 1);
  const fixtures = process.argv[6] === "--fixture" ? parsePreviewFixtures(process.argv[7], slugs.length, target) : null;
  const release = acquireCheckoutLauncherLock(root, { launcher: "electron:dev --env" });
  const controller = new AbortController();
  const stop = () => controller.abort(new Error("Development shutdown requested"));
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, stop);
  // Private per-copy proofs; removed when the launcher exits.
  const sessionDirectory = fixtures ? fs.mkdtempSync(path.join(os.tmpdir(), "zeros-dev-sessions-")) : null;
  try {
    const assignments = sessionDirectory ? writePreviewSessionAssignments(target, slugs, fixtures, sessionDirectory) : [];
    if (assignments.length) {
      // Printed before the build so the agent can register while it runs.
      console.log(`[zeros-dev] Copies open signed in once these challenges are registered (within 15 minutes). Call workos_dev_desktop_session_prepare with:`);
      for (const registration of previewSessionRegistrations(target, assignments))
        console.log(`[zeros-dev]   ${JSON.stringify(registration)}`);
    }
    const auth = await fetchPreviewAuthEnvironment(target);
    const env = { ...systemEnvironment(), ...auth, ZEROS_DEV: "1", ZEROS_CLOUD_WORKSPACES_ENABLED: "true" };
    await run("pnpm", ["electron:dev:prep"], { cwd: root, env: { ...env, ...controllerBuild }, inherit: true, timeout: 300_000, signal: controller.signal });
    console.log(`[zeros-dev] Opening ${slugs.length} Dev desktop${slugs.length === 1 ? "" : "s"} against preview ${target.value}`);
    // One copy quitting leaves its siblings running; a failed copy stops them all.
    const copies = slugs.map(slug => withDevPortRetry(attempt => run(process.execPath,
      [path.join(root, "scripts/dev-instance.mjs"), "--run-only", "--preview", target.value], {
        cwd: root, inherit: true, timeout: 12 * 3600_000, signal: controller.signal,
        env: { ...env, ZEROS_INSTANCE: slug, ZEROS_ISOLATE: "1",
          ...(assignments.length ? { ZEROS_DEV_SESSION_ASSIGNMENT: assignments.find(entry => entry.slug === slug).file } : {}),
          ...(acceptance ? { ZEROS_DEV_ACCEPTANCE_DIR: acceptance } : {}),
          ...(attempt ? { ZEROS_DEV_PORT_ATTEMPT: String(attempt) } : {}) },
      }), { signal: controller.signal }).catch(error => { controller.abort(error); throw error; }));
    const failed = (await Promise.allSettled(copies)).find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  } finally {
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(sig, stop);
    if (sessionDirectory) fs.rmSync(sessionDirectory, { recursive: true, force: true });
    release();
  }
}

async function main() {
  if (action === "alpha") {
    // One hosted Dev profile serves every checkout, and Local shares this
    // checkout's builds: refuse a second launch before any auth or build work.
    const release = prepareAlphaLaunch({ root });
    // The locks cover the whole stack: stop the child groups on our signals
    // and release only after they have exited.
    const controller = new AbortController();
    const stop = () => controller.abort(new Error("Development shutdown requested"));
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, stop);
    try {
      const auth = await ensureDevAuthEnvironment({ processEnv: {} });
      if (auth.issue || auth.source === "none") throw new Error("A valid Alpha public auth profile is required");
      const env = { ...systemEnvironment(), ...auth.env, ZEROS_DEV: "1", ZEROS_CLOUD_WORKSPACES_ENABLED: "true" };
      await run("pnpm", ["electron:dev:prep"], { cwd: root, env, inherit: true, timeout: 300_000, signal: controller.signal });
      await run(process.execPath, [path.join(root, "scripts/dev-instance.mjs"), watch ? "--watch" : "--run-only"],
        { cwd: root, env, inherit: true, timeout: 12 * 3600_000, signal: controller.signal });
    } finally {
      for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(sig, stop);
      release();
    }
    return;
  }
  if (action === "preview") return launchPreviewDesktops(process.env.ZEROS_DEV_ACCEPTANCE_DIR, previewControllerBuild(process.env));
  if (!["start", "doctor", "stop", "seed", "archive"].includes(action)) throw new Error("Use start, doctor, stop, seed, archive, alpha or preview");
  const workspace = ensureWorkspace({ repositoryRoot: root });
  if (action === "stop") return stop(workspace);
  const profile = loadProfile(undefined, { root });
  if (action === "seed") return seedRunning(workspace, profile);
  if (action === "doctor") {
    console.log(JSON.stringify({ owner: workspace.state.owner, status: workspace.state.status,
      tunnelProvisioned: Boolean(workspace.state.tunnel.id), identity: profile.workos?.environment ?? "dev",
      cloudV2: { boat: Boolean(profile.boat?.apiKey), runtimeStore: Boolean(profile.storage?.bucket),
        runtime: (process.env.ZEROS_CLOUD_V2_RUNTIME_SHA256 || workspace.state.cloudRuntime?.sha256)?.slice(0, 12) ?? null,
        // The switches the running stack was started with, and the ones a start from this shell would pass.
        switches: { running: workspace.state.launcher ? workspace.state.cloudSwitches ?? {} : null, next: cloudV2Switches(process.env) } },
      issues: profileIssues(profile) }, null, 2));
    return;
  }
  if (action === "archive") {
    if (workspace.state.status !== "archived") await confirmReset(workspace);
    await stop(workspace);
    // Re-read after supervisor shutdown so its final receipt cannot be lost.
    const current = ensureWorkspace({ repositoryRoot: root }), release = acquireWorkspaceLock(current);
    let postgres;
    try {
      if (current.state.status === "archived") return;
      current.state.status = "archiving"; saveWorkspace(current);
      // Cleanup runs this checkout's own migrator, which also records the local
      // owner marker on an older instance before drain verifies it.
      await run("pnpm", ["--dir", "apps/control-plane", "build"], { cwd: root, env: systemEnvironment(), timeout: 180_000, label: "Control-plane build" });
      const ports = await pickServicePorts(); postgres = await startPostgres(current, profile, ports, root);
      await migratePostgres(current, profile, ports, root);
      const inventory = await databaseCommand(current, ports, root, "inventory");
      if (inventory.remainingWorkspaces) console.log(`[zeros-dev] Deleting ${inventory.remainingWorkspaces} cloud workspace(s) with this checkout's VMs, builders and snapshots`);
      // Drain deletes only this instance's provider resources and confirms each
      // is gone. Anything uncertain keeps the database, keys and tunnel.
      const drain = await databaseCommand(current, ports, root, "drain", { backendStopped: true, boat: profile.boat });
      if (drain?.complete !== true || drain.pending !== 0)
        throw new Error(`Cloud cleanup is not complete (${drain?.pending ?? "unknown"} pending); data, keys and tunnel were kept. Rerun pnpm electron:cloud --reset.`);
      await deleteWorkosWebhook(current, profile); await deleteTunnel(current, profile.cloudflare);
      await removeLocalRuntimeUses(current, profile, root).catch(() =>
        console.log("[zeros-dev] This checkout's worker runtime markers were not removed; they expire after a week without use."));
      await postgres.stop(); postgres = undefined;
      // `desktop` and `desktop-sign-in` remain from runs that still opened the Dev app.
      for (const name of ["postgres", "desktop", "desktop-sign-in", "web", "objects", "backups"]) {
        const directory = path.join(current.directory, name);
        if (fs.existsSync(directory)) {
          if (fs.lstatSync(directory).isSymbolicLink()) throw new Error("Refusing a linked development cleanup target");
          fs.rmSync(directory, { recursive: true });
        }
      }
      current.state.status = "archived"; saveWorkspace(current);
      console.log("[zeros-dev] Cloud resources, development data, owned webhook, DNS and tunnel removed; receipt retained.");
    } finally { if (postgres) await postgres.stop(); release(); }
    return;
  }
  await start(workspace, profile);
}

main().catch(error => {
  if (error?.message === "Development shutdown requested") return;
  console.error(`[zeros-dev] ${error instanceof Error ? error.message : "Development operation failed"}`);
  process.exitCode = 1;
});
