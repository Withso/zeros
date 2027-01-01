import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { observeTransactionTiming } from "../request-timing.js";
import { HttpError } from "../authz.js";
import { CloudProviderError } from "./provider-error.js";
import { grantTestPro } from "../test-pro.js";
import { FakeBoat } from "./__fixtures__/boat-fake.js";
import { checkoutScript, CloudV2ComputerBuilder, CloudV2Computers, type CloudV2ComputerOptions } from "./computer.js";
import type { CloudV2ComputerSourceResolver } from "./computer-provenance.js";
import { CLOUD_V2_WORKER_TOKEN_PATH, CloudV2Lifecycle } from "./lifecycle.js";
import { CloudV2ReadyCopies, CloudV2ReadyCopyBuilder, CloudV2ReadyCopyForks, readyCopyBaselineCommand, readyCopyLayout, READY_COPY_HISTORY_LIMIT, READY_COPY_KEEP_MS, READY_COPY_REFRESH_STARTS, READY_COPY_RETRY_LIMIT,
  type CloudV2ReadyCopy, type ReadyCopyWorkspace } from "./ready-copies.js";
import { CloudV2ReadyCopySecrets } from "./ready-copy-secrets.js";
import { readyCopyRestoreSource } from "./retention-restore-source.js";
import { readyCopyHistory } from "./ready-copy-status.js";
import { CloudEnvironments } from "./environment-store.js";
import { CloudV2Store } from "./store.js";
import { CloudRepositoryLevels } from "./repository-levels.js";
import { CloudProjects } from "./projects.js";
import { scheduleCloudDeletion } from "./deletion.js";
import { withSystemTx } from "../db.js";
import { lifecycleCheckouts, otherRepositories, workerRepositories, workspaceTokenSource } from "./workspace-repositories.js";
import { insertWorkspaceSubmodules, lifecycleSubmoduleToken, resolveWorkspaceSubmodules, workerSubmodules, workspaceSubmoduleSource } from "./workspace-submodules.js";
import { submoduleGitDirName } from "./submodules.js";
import { CloudGithubPrStore } from "./github-pr-store.js";
import { hashCloudV2Token } from "./tokens.js";
import { checkoutsMatch, readyCopyCheckoutsCommand } from "./ready-copies.js";
import { installRuntimeCommand } from "./runtime.js";

it.each(["trunk", null])("builds and refreshes an empty source with project defaultBranch=%s", defaultBranch => {
  const root = mkdtempSync(join(tmpdir(), "ready-copy-empty-"));
  const source = join(root, "source"), checkout = join(root, "checkout"), seed = join(root, "seed");
  const repository = "example/empty";
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${source}.insteadOf`, GIT_CONFIG_VALUE_0: `https://github.com/${repository}.git`,
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const build = (ref?: string) => spawnSync("bash", ["-c", checkoutScript({ repository, ref }, checkout, repository, defaultBranch ?? undefined).join("\n")],
    { env, encoding: "utf8", input: "Authorization: Basic synthetic\n" });
  try {
    git(root, "init", "-q", "--bare", "-b", defaultBranch ? "master" : "trunk", source);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = build();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("zeros-build-branch=trunk");
      expect(readdirSync(checkout)).toEqual([".git"]);
      expect(git(checkout, "symbolic-ref", "HEAD")).toBe("refs/heads/trunk");
      const probe = execFileSync("bash", ["-c", readyCopyCheckoutsCommand([checkout]).join("\n")], { env, encoding: "utf8" });
      expect(checkoutsMatch(probe, [{ commit: null }])).toBe(true);
    }
    git(root, "clone", "-q", source, seed);
    writeFileSync(join(seed, "README.md"), "First file\n");
    git(seed, "add", "README.md");
    git(seed, "commit", "-qm", "Initial source");
    git(seed, "push", "-q", "origin", "HEAD:refs/heads/trunk");
    expect(build("missing").status).not.toBe(0);
    const result = build("trunk");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(git(seed, "rev-parse", "HEAD"));
    expect(readdirSync(checkout)).toContain("README.md");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const DAY = 24 * 60 * 60_000;
const repositoryId = (repository: string) => BigInt(`0x${createHash("sha256").update(repository.toLowerCase()).digest("hex").slice(0, 12)}`).toString();
const resolveRepository: CloudV2ComputerSourceResolver = async (_org, _user, target) => ({
  repository: target.repository, repositoryId: target.repositoryId ?? repositoryId(target.repository),
});
const runtime = { sha256: "b".repeat(64), url: async () => "https://r2.example.test/runtime.tar.gz?sig=1" };
/** What a Cloud Computer held before projects; with ready copies on it holds none. */
const RECIPE = { repositories: [{ repository: "withso/zeros", setup: "pnpm install" }] };
const BASE = { repositories: [] };

d("cloud v2 ready copies", () => {
  let pool: pg.Pool, copies: CloudV2ReadyCopies, boat: FakeBoat, clock: number;
  let org: string, admin: string, member: string, zeros: string;
  const warnings: string[] = [];
  const logger = { warn: (line: string) => { warnings.push(line); } };

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    warnings.length = 0;
    clock = Date.now();
    boat = new FakeBoat(() => clock);
    copies = new CloudV2ReadyCopies(pool);
    [admin, member] = [randomUUID(), randomUUID()];
    for (const id of [admin, member]) await pool.query("INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'U')", [id, `u-${id}@example.test`]);
    await grantTestPro(pool, admin, member);
    org = randomUUID();
    await pool.query("INSERT INTO organizations (id, slug, name, created_by, is_personal, cloud_workspaces_allowed) VALUES ($1, $2, 'Org', $3, false, true)",
      [org, `org-${org}`, admin]);
    await pool.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member')", [org, admin, member]);
    await pool.query(`INSERT INTO cloud_github_installations (id, org_id, installation_id, account_login, level, added_by)
      VALUES ($1,$2,77,'withso','organization',$3)`, [randomUUID(), org, admin]);
    zeros = await project([{ repository: "withso/zeros", setup: "pnpm install" }], { name: "zeros" });
  });

  /** A create's repositories for a one-repository project named after its repository, as the create path passes them. */
  const one = (repository: string, branch: string) => ({ repositories: [{ repository, repositoryId: repositoryId(repository),
    folder: repository.split("/")[1]!, branch, baseBranch: "main" }], checkoutFolder: `${repository.split("/")[1]!}/${repository.split("/")[1]!}` });
  /** A project written as its routes would, without GitHub. */
  async function project(repositories: { repository: string; setup?: string | null; defaultBranch?: string | null }[],
    options: { level?: "organization" | "personal"; owner?: string; name?: string } = {}): Promise<string> {
    const id = randomUUID(), level = options.level ?? "organization";
    await pool.query("INSERT INTO cloud_projects (id, org_id, name, level, owner_user_id, created_by) VALUES ($1,$2,$3,$4,$5,$6)",
      [id, org, options.name ?? `p-${id.slice(0, 8)}`, level, level === "personal" ? options.owner : null, options.owner ?? admin]);
    for (const [position, entry] of repositories.entries())
      await pool.query(`INSERT INTO cloud_project_repositories (project_id, position, repository, repository_id, default_branch, setup)
        VALUES ($1,$2,$3,$4,$5,$6)`, [id, position, entry.repository, repositoryId(entry.repository), entry.defaultBranch ?? null, entry.setup ?? null]);
    return id;
  }

  const computersWith = (options: CloudV2ComputerOptions = { readyCopies: true }) =>
    new CloudV2Computers(pool, pool, resolveRepository, resolveRepository, options);
  const copyBuilder = (extra: Partial<ConstructorParameters<typeof CloudV2ReadyCopyBuilder>[0]> = {}) => new CloudV2ReadyCopyBuilder({
    copies, compute: boat, channel: "alpha", runtime, cloneToken: async () => "synthetic-clone-token",
    now: () => clock, sleep: async () => {}, logger, ...extra,
  });
  async function liveBase(computers = computersWith(), builder = copyBuilder(), recipe: { repositories: { repository: string; setup?: string }[] } = BASE) {
    const build = await computers.enqueue(org, admin, recipe, { configure: true });
    await new CloudV2ComputerBuilder({ computers, compute: boat, channel: "alpha", runtime, cloneToken: async () => "synthetic-clone-token",
      onActivated: ({ organizationId, reason }) => builder.baseActivated(organizationId, reason) }).tick();
    return build;
  }
  const row = async (generation: number, projectId = zeros) =>
    (await copies.list(org, projectId)).find(copy => copy.generation === generation)!;
  /** A workspace row of a project, as a create writes it. */
  const workspace = async (extra: Partial<ReadyCopyWorkspace> = {}, creator = member): Promise<ReadyCopyWorkspace> => {
    const value = { id: randomUUID(), organizationId: org, repository: "withso/zeros", baseBranch: "main",
      createdAt: new Date(clock).toISOString(), boatSandboxId: null, projectId: zeros, ...extra };
    // Laid out as a create of that one-repository project (named after its repository) lays it out.
    const name = value.repository.split("/")[1]!, checkout = value.projectId ? `${name}/${name}` : null;
    await pool.query(`INSERT INTO cloud_v2_workspaces (id, org_id, creator_user_id, name, repository, branch, base_branch, state, project_id, private_owner_user_id, checkout_path)
      VALUES ($1,$2,$3,'w',$4,$5,'main','creating',$6,$7,$8)`, [value.id, org, creator, value.repository, `zeros/${value.id.slice(0, 8)}`,
      value.projectId ?? null, value.privateOwnerUserId ?? null, checkout]);
    await pool.query("UPDATE cloud_v2_workspace_repositories SET repository_id=$2, folder=$3 WHERE workspace_id=$1 AND position=0",
      [value.id, repositoryId(value.repository), value.projectId ? name : null]);
    return { ...value, ...(checkout ? { checkoutFolder: checkout } : {}) };
  };
  const forks = () => new CloudV2ReadyCopyForks({ copies, compute: boat, now: () => clock, logger,
    queueFirst: (organizationId, projectId) => copyBuilder().queueFirst(organizationId, projectId) });

  it("with the setting off, builds every repository into the Cloud Computer and queues no copy", async () => {
    await liveBase(computersWith({}), copyBuilder(), RECIPE);
    const build = (await pool.query("SELECT base_only, source_policy_version, recipe FROM cloud_v2_computer_builds WHERE org_id=$1", [org])).rows[0];
    expect(build).toMatchObject({ base_only: false, source_policy_version: 3 });
    expect(build.recipe.repositories[0].commit).toMatch(/^[0-9a-f]{40}$/);
    expect(boat.commands.some(command => command.command.includes("clone"))).toBe(true);
    expect(await copies.list(org)).toEqual([]);
  });

  it("builds only the base with its install script, then a ready copy that cloned fully, set up and stopped", async () => {
    const computers = computersWith();
    await computers.saveInstallScript(org, admin, "sudo -n apt-get install -y jq", 0);
    await liveBase(computers);
    const build = (await pool.query("SELECT base_only, source_policy_version, install_script, recipe FROM cloud_v2_computer_builds WHERE org_id=$1", [org])).rows[0];
    expect(build).toMatchObject({ base_only: true, source_policy_version: 2, install_script: "sudo -n apt-get install -y jq" });
    // Tools only: the Cloud Computer holds no repository.
    expect(build.recipe.repositories).toEqual([]);
    const baseMachine = boat.calls.find(call => call.op === "create")!;
    expect(boat.commands.filter(command => command.machineId === (baseMachine.args[0] as { key: string }).key)).toEqual([]);
    expect(boat.commands.some(command => command.command.includes("apt-get install -y jq"))).toBe(true);
    expect(boat.commands.some(command => command.command.includes(" clone "))).toBe(false);
    expect(await copies.list(org)).toMatchObject([{ generation: 1, state: "building", refresh: false }]);
    expect((await computers.overview(org))).toMatchObject({ installScript: "sudo -n apt-get install -y jq", readyCopies: true, recipe: { repositories: [] } });

    await copyBuilder().tick();
    const copy = await row(1);
    expect(copy).toMatchObject({ state: "ready", stale: false, trigger: "computer_build",
      result: [{ repository: "withso/zeros", repositoryId: repositoryId("withso/zeros"), branch: "main", commit: "c".repeat(40) }] });
    const machine = boat.machine(copy.machineId!)!;
    expect(machine.labels).toMatchObject({ "zeros-channel": "alpha", "zeros-kind": "ready-copy", "zeros-organization": org });
    expect(machine).toMatchObject({ state: "archived", from: expect.stringMatching(/^zeros-alpha-.*-v1$/) });
    expect(copy.stoppedAt?.getTime()).toBe(clock);
    const own = boat.commands.filter(command => command.machineId === copy.machineId).map(command => command.command);
    const clone = own.find(command => command.includes(" clone "))!;
    expect(clone).not.toMatch(/--depth|--filter|--single-branch/);
    expect(own.some(command => command.includes("pnpm install"))).toBe(true);
    // The scrub, then the checkouts read back before the stop: the last command.
    expect(own.at(-2)).toContain("rm -rf /tmp/zeros-command-input-*");
    expect(own.at(-1)).toContain("zeros-checkouts-read");
    expect(await new CloudV2Store(pool).installedRepositories(org)).toEqual([]);
  });

  it.each([false, true])("installs the worker watchdog into a ready copy only when it is enabled (enabled=%s)", async enabled => {
    await liveBase();
    await copyBuilder(enabled ? { workerWatchdog: true } : {}).tick();
    const copy = await row(1);
    const install = boat.commands.filter(command => command.machineId === copy.machineId).map(command => command.command)
      .find(command => command.includes("zeros-worker.service"));
    expect(install).toBe(installRuntimeCommand({ sha256: runtime.sha256, url: await runtime.url() }, { watchdog: enabled }));
  });

  describe("a copy's archive holds its checkout", () => {
    /** A snapshot attempt of the copy machine begins just before its clone writes, completing after `reads` reads. */
    const attemptBeforeClone = (reads: number) => {
      boat.script = (machine, command) => { if (command.includes(" clone ")) boat.beginSnapshotAttempt(machine.id, reads); return undefined; };
    };
    const checkout = "/home/user/zeros/zeros/.git/HEAD";

    it("waits out a snapshot attempt before the stop, so every fork of the copy holds its checkout", async () => {
      await liveBase();
      attemptBeforeClone(2);
      await copyBuilder().tick();
      const copy = await row(1);
      expect(copy.state).toBe("ready");
      const fork = await boat.fork(copy.machineId!, { kind: "ready-copy-test", organizationId: copy.organizationId, key: "probe", ttlSeconds: 60 });
      expect(boat.machine(fork.sandboxId)!.files.get(checkout)).toBe("c".repeat(40));
      // What the provider said of the archive is kept on the row.
      expect((await pool.query("SELECT archive_snapshot FROM cloud_v2_ready_copies WHERE id=$1", [copy.id])).rows[0].archive_snapshot)
        .toEqual({ attemptAt: expect.any(String), status: "completed", realDisk: true });
    });

    it("never makes a copy ready whose checkout reads another commit than the one it recorded", async () => {
      await liveBase();
      // Something moved the checkout after its clone recorded its commit (the scrub runs just before the read-back).
      boat.script = (machine, command) => { if (command.includes("rm -rf /tmp/zeros-command-input-*")) machine.files.set(checkout, "d".repeat(40)); return undefined; };
      await copyBuilder().tick();
      expect(await row(1)).toMatchObject({ state: "failed", failureReason: "ready_copy_checkout_missing" });
    });

    it("never makes a copy ready when its archive may lack its checkout", async () => {
      await liveBase();
      attemptBeforeClone(Number.POSITIVE_INFINITY);
      await copyBuilder().tick();
      expect(await row(1)).toMatchObject({ state: "failed", failureReason: "ready_copy_archive_incomplete" });
      expect(await copies.forkable(org, zeros, new Date(clock))).toBeNull();
    });

    describe("after a heavy setup", () => {
      const MINUTE = 60_000, chromium = "/home/user/.cache/ms-playwright/chrome";
      /** The setup leaves files outside the checkout too, as a browser download does; then `after` runs. */
      const heavySetup = (after: (machineId: string) => void = () => {}) => {
        boat.script = (machine, command) => {
          if (command.includes("pnpm install")) { machine.files.set("/home/user/zeros/zeros/node_modules/a.js", "a"); machine.files.set(chromium, "browser");
            machine.files.set("/usr/lib/libnss3.so", "library"); after(machine.id); }
          return undefined;
        };
      };
      /** A build whose waits move the clock, as they do in real life. */
      const slowBuilder = (extra: Parameters<typeof copyBuilder>[0] = {}) => copyBuilder({ sleep: async ms => { clock += ms; }, ...extra });
      const resumes = () => boat.calls.filter(call => call.op === "resume").length;
      const lines = () => warnings.filter(line => line.includes("ready copy save "));

      it("waits out a snapshot attempt that stays in progress for minutes, and keeps its job alive meanwhile", async () => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        try {
          await liveBase();
          heavySetup(id => boat.beginSnapshotAttempt(id, 100));
          const heartbeat = vi.spyOn(copies, "heartbeat"), began = clock;
          await slowBuilder({ sleep: async ms => { clock += ms; await vi.advanceTimersByTimeAsync(ms); } }).tick();
          expect(await row(1)).toMatchObject({ state: "ready" });
          expect(clock - began).toBeGreaterThan(5 * MINUTE);
          // Another server calls a build without a heartbeat for five minutes interrupted.
          expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(Math.floor((clock - began) / MINUTE) - 1);
          expect(resumes()).toBe(0);
          expect(lines()[0]).toMatch(/ready copy save settled copy=[0-9a-f]{8} waited=3\d\ds hydrated=true status=completed attempts=\d hydrated_within=0s$/);
        } finally { vi.useRealTimers(); }
      });

      it("waits for a machine that is hydrated minutes later", async () => {
        await liveBase();
        heavySetup(id => { boat.machine(id)!.hydrateReads = 60; clock += 3 * MINUTE; });
        await slowBuilder().tick();
        expect(await row(1)).toMatchObject({ state: "ready" });
        expect(resumes()).toBe(0);
        // How long the restore took, counted from the machine's start: the setup's three minutes, then the wait.
        const [, waited, after] = /waited=(\d+)s .* hydrated_after=(\d+)s$/.exec(lines()[0]!)!;
        expect(Number(waited)).toBeGreaterThan(60);
        expect(Number(after)).toBe(Number(waited) + 180);
      });

      it("says how long it waited when a machine is never hydrated", async () => {
        await liveBase();
        heavySetup(id => { boat.machine(id)!.hydrateReads = Number.POSITIVE_INFINITY; });
        await slowBuilder().tick();
        expect(await row(1)).toMatchObject({ state: "failed", failureReason: "ready_copy_archive_incomplete" });
        const [, waited, after] = /save settle_timeout .* waited=(\d+)s hydrated=false .* not_hydrated_after=(\d+)s$/.exec(lines()[0]!)!;
        expect(Number(waited)).toBeGreaterThanOrEqual(30 * 60);
        expect(after).toBe(waited);
      });

      it("builds a changed setup as a copy of a big build: its files come back for minutes, and nothing runs twice", async () => {
        await liveBase();
        heavySetup();
        await slowBuilder().tick();
        const first = await row(1);
        await pool.query("UPDATE cloud_project_repositories SET setup='pnpm install && pnpm build' WHERE project_id=$1", [zeros]);
        boat.hydrationReads = 120;
        await slowBuilder().reconcile(org, zeros, "setup_changed");
        await slowBuilder().tick();
        expect(await row(2)).toMatchObject({ state: "ready", trigger: "setup_changed", builtFromBase: `copy:${first.id}` });
        expect(await row(1)).toMatchObject({ state: "retired" });
        expect(resumes()).toBe(0);
        expect(boat.commands.filter(command => command.command.includes("pnpm build"))).toHaveLength(1);
      });

      it.each([["stops after all", "stops"], ["ends failed", "failed"]] as const)("waits for a stop Boat refuses, and when it %s starts the machine once more", async (_name, then) => {
        await liveBase();
        heavySetup(() => { boat.refuseNextStop = { reads: 40, then }; });
        await slowBuilder().tick();
        expect(await row(1)).toMatchObject({ state: "ready" });
        expect(resumes()).toBe(1);
        expect(lines()[1]).toMatch(then === "stops" ? /save failed_attempt / : /save stop_incomplete .* status=failed /);
      });

      it("says the machine did not stop when Boat refuses both stops", async () => {
        await liveBase();
        heavySetup(() => { boat.refuseNextStop = { reads: 3, then: "failed" }; });
        const resume = boat.resume.bind(boat);
        boat.resume = async (...args) => { await resume(...args); boat.refuseNextStop = { reads: 3, then: "failed" }; };
        await slowBuilder().tick();
        expect(await row(1)).toMatchObject({ state: "failed", failureReason: "ready_copy_stop_incomplete" });
      });

      it("gives up after its limit on an attempt that never ends, says so, and stops the machine only to keep it: it is never started or taken for good", async () => {
        await liveBase();
        let machine = "";
        heavySetup(id => { machine = id; boat.beginSnapshotAttempt(id); });
        const began = clock;
        await slowBuilder().tick();
        expect(await row(1)).toMatchObject({ state: "failed", failureReason: "ready_copy_archive_incomplete", failureStep: "stop" });
        expect(clock - began).toBeGreaterThanOrEqual(30 * MINUTE);
        expect(clock - began).toBeLessThan(35 * MINUTE);
        expect(boat.calls.filter(call => call.op === "stop" && call.args[0] === machine)).toHaveLength(1);
        expect(resumes()).toBe(0);
        expect(await copies.forkable(org, zeros, new Date(clock))).toBeNull();
        expect(lines().map(line => line.split(" ")[4])).toEqual(["settle_timeout", "kept"]);
        expect(lines()[0]).toEqual(expect.stringMatching(/ready copy save settle_timeout copy=[0-9a-f]{8} waited=\d+s hydrated=true status=in_progress attempts=1 hydrated_within=0s$/));
      });

      it.each([["lands on an attempt that is then reported failed", { inProgressReads: 1, failedReads: 1 }, "failed_attempt"],
        ["meets a second new attempt", { inProgressReads: 1, failedReads: 0 }, "no_completed_attempt"]])(
        "when a stop %s, starts the same machine once more, reads everything back and stops it again", async (_name, attempt, branch) => {
          await liveBase();
          heavySetup(() => { boat.attemptAtStop = attempt; });
          await slowBuilder().tick();
          const copy = await row(1);
          expect(copy).toMatchObject({ state: "ready" });
          expect(resumes()).toBe(1);
          expect(boat.calls.filter(call => call.op === "stop" && call.args[0] === copy.machineId)).toHaveLength(2);
          // No second machine and no second setup.
          expect(boat.calls.filter(call => call.op === "create" && (call.args[0] as { kind: string }).kind === "ready-copy")).toHaveLength(1);
          expect(boat.commands.filter(command => command.command.includes("pnpm install"))).toHaveLength(1);
          const fork = await boat.fork(copy.machineId!, { kind: "ready-copy-test", organizationId: copy.organizationId, key: "probe", ttlSeconds: 60 });
          expect(boat.machine(fork.sandboxId)!.files.get(chromium)).toBe("browser");
          expect(lines().map(line => line.split(" ")[4])).toEqual(["settled", branch, "restarted", "settled", "saved"]);
          expect(lines().join("\n")).not.toMatch(/withso|zeros\/|\/home/);
        });

      it("starts it once more only once: a second stop that is not proven either fails the build", async () => {
        await liveBase();
        const unproven = () => { boat.attemptAtStop = { inProgressReads: 0, failedReads: 1 }; };
        heavySetup(unproven);
        const resume = boat.resume.bind(boat);
        boat.resume = async (...args) => { await resume(...args); unproven(); };
        await slowBuilder().tick();
        expect(await row(1)).toMatchObject({ state: "failed", failureReason: "ready_copy_archive_incomplete" });
        expect(resumes()).toBe(1);
        expect(await copies.forkable(org, zeros, new Date(clock))).toBeNull();
      });

      it.each([["a file the setup left outside the checkout", (files: Map<string, string>) => files.delete(chromium), "home"],
        ["a system package it installed", (files: Map<string, string>) => files.delete("/usr/lib/libnss3.so"), "system"],
        ["part of a file", (files: Map<string, string>) => files.set(chromium, "brow"), "home"],
        ["the last thing the build wrote", (files: Map<string, string>) => files.delete("/home/user/.local/share/zeros/build-saved"), "unread"]] as const)(
        "never calls it good when the first stop had lost %s, though every checkout reads right", async (_name, lose, places) => {
          await liveBase();
          heavySetup(() => { boat.attemptAtStop = { inProgressReads: 0, failedReads: 1 }; });
          const resume = boat.resume.bind(boat);
          boat.resume = async (id, ttl) => { await resume(id, ttl); lose(boat.machine(id)!.files); };
          await slowBuilder().tick();
          expect(await row(1)).toMatchObject({ state: "failed", failureReason: "ready_copy_archive_incomplete" });
          expect(await copies.forkable(org, zeros, new Date(clock))).toBeNull();
          expect(lines().at(-1)).toMatch(new RegExp(`ready copy save files_differ .* places=${places}$`));
        });

      it("asks for the second start as for every other: a renewal nobody waits on goes without when none is free", async () => {
        await liveBase();
        heavySetup();
        await slowBuilder().tick();
        const first = await row(1), base = (await copies.base(org))!;
        await copies.request({ organizationId: org, projectId: zeros, createdBy: admin, computerBuildId: base.buildId, builtFromBase: `copy:${first.id}`, refresh: true, trigger: "weekly_update" });
        heavySetup(() => { boat.attemptAtStop = { inProgressReads: 0, failedReads: 1 }; });
        let asked = 0;
        boat.freeStarts = { allow: async () => asked++ === 0 };
        await slowBuilder().tick();
        expect(asked).toBe(2);
        expect(await row(2)).toMatchObject({ state: "failed", failureReason: "ready_copy_archive_incomplete" });
        expect(await row(1)).toMatchObject({ state: "ready" });
        expect(resumes()).toBe(0);
        expect(lines().map(line => line.split(" ")[4]).slice(-2)).toEqual(["no_free_start", "kept"]);
      });

      it("asks Boat again when it can't answer a read during the wait, but never after the stop: that stop is not proven", async () => {
        await liveBase();
        const lost = new CloudProviderError("provider_request_failed", "Boat API request did not succeed", true, { httpStatus: 503 });
        let machine = "", waiting = 0, stopped = 0;
        heavySetup(id => { machine = id; boat.beginSnapshotAttempt(id, 40); });
        const inspect = boat.inspect.bind(boat), stop = boat.stop.bind(boat);
        boat.stop = async id => { if (id === machine) stopped++; await stop(id); };
        boat.inspect = async id => {
          if (id === machine && !stopped && ++waiting % 10 === 0) throw lost;
          const read = await inspect(id);
          if (id === machine && stopped === 1 && waiting > 0) { waiting = -1e9; throw lost; }
          return read;
        };
        await slowBuilder().tick();
        expect(await row(1)).toMatchObject({ state: "ready" });
        expect(resumes()).toBe(1);
        expect(lines().map(line => line.split(" ")[4])).toEqual(["settled", "stop_unread", "restarted", "settled", "saved"]);
      });

      it("fails as before when Boat refuses the second start", async () => {
        await liveBase();
        heavySetup(() => { boat.attemptAtStop = { inProgressReads: 0, failedReads: 1 }; });
        boat.resume = async () => { throw new HttpError(503, "provider_request_failed", "no place"); };
        await slowBuilder().tick();
        expect(await row(1)).toMatchObject({ state: "failed", failureReason: "ready_copy_archive_incomplete" });
        expect(lines().some(line => / save restart_failed .* code=provider_request_failed$/.test(line))).toBe(true);
      });

      it("leaves the second wait its own part when the first stop used up all of it", async () => {
        await liveBase();
        // The first stop's archive takes longer than every wait of it.
        heavySetup(() => { boat.refuseNextStop = { reads: 5_000, then: "failed" }; });
        boat.hydrationReads = 60;
        const resume = boat.resume.bind(boat);
        boat.resume = async (id, ttl) => { await resume(id, ttl); boat.machine(id)!.hydrateReads = 60; };
        await slowBuilder().tick();
        expect(lines().map(line => line.split(" ")[4])).toEqual(["settled", "stop_incomplete", "restarted", "settled", "saved"]);
        expect(await row(1)).toMatchObject({ state: "ready" });
      });

      describe("when the save failed, its machine is kept for the next try", () => {
        const HOUR = 60 * MINUTE;
        const setups = () => boat.commands.filter(command => command.command.includes("pnpm install")).length;
        const made = () => boat.calls.filter(call => ["create", "fork"].includes(call.op) && (call.args as { kind?: string }[]).some(arg => arg?.kind === "ready-copy")).length;
        const deletions = (machine: string) => boat.calls.filter(call => call.op === "delete" && call.args[0] === machine).length;
        /** A build whose setup passed and whose disk never came to rest; its machine. */
        const keptBuild = async (extra: Parameters<typeof copyBuilder>[0] = {}, projectId = zeros) => {
          heavySetup(id => { boat.machine(id)!.hydrateReads = Number.POSITIVE_INFINITY; });
          await slowBuilder(extra).tick();
          const failed = (await copies.list(org, projectId)).at(-1)!;
          expect(failed).toMatchObject({ state: "failed", failureReason: "ready_copy_archive_incomplete", failureStep: "stop" });
          expect(boat.machine(failed.machineId!)!.state).not.toMatch(/running|deleted/);
          expect(lines().at(-1)).toMatch(/ready copy save kept /);
          heavySetup();
          return failed.machineId!;
        };

        it("starts it instead of running the setup again, and every fork has what the setup left", async () => {
          await liveBase();
          const machine = await keptBuild(), starts = resumes();
          clock += 61 * MINUTE;
          await slowBuilder().tick({ ifDue: true });
          const copy = await row(2);
          expect(copy).toMatchObject({ state: "ready", trigger: "retry", machineId: machine, result: [{ repository: "withso/zeros", checkoutFolder: "zeros/zeros", commit: "c".repeat(40) }] });
          expect([setups(), made(), resumes() - starts]).toEqual([1, 1, 1]);
          expect(lines().slice(-3).map(line => line.split(" ")[4])).toEqual(["restarted", "settled", "saved"]);
          const fork = await boat.fork(machine, { kind: "ready-copy-test", organizationId: org, key: "probe", ttlSeconds: 60 });
          expect(boat.machine(fork.sandboxId)!.files.get(chromium)).toBe("browser");
          // One row names the machine, so it is deleted once, with the build that holds it.
          expect(await row(1)).toMatchObject({ state: "failed", machineId: null, result: null });
          expect(deletions(machine)).toBe(0);
        });

        it("keeps it after a stop that was not proven too, and for Retry now", async () => {
          await liveBase();
          const unproven = () => { boat.attemptAtStop = { inProgressReads: 0, failedReads: 1 }; };
          heavySetup(unproven);
          const resume = boat.resume.bind(boat);
          boat.resume = async (...args) => { await resume(...args); unproven(); };
          await slowBuilder().tick();
          const { machineId } = await row(1);
          boat.resume = resume;
          await slowBuilder().retryNow(org, zeros, admin);
          await slowBuilder().tick();
          expect(await row(2)).toMatchObject({ state: "ready", trigger: "manual", machineId });
          expect(setups()).toBe(1);
        });

        it.each<[string, () => Promise<unknown>]>([
          ["the project is removed", () => new CloudProjects(pool).remove(org, admin, zeros)],
          ["the setup changes again", async () => {
            await pool.query("UPDATE cloud_project_repositories SET setup='pnpm install --prod' WHERE project_id=$1", [zeros]);
            boat.freeStarts = { allow: async () => false };
            await copyBuilder().reconcile(org, zeros, "setup_changed");
          }],
          ["a newer build is good", async () => {
            // Renamed: its folders are others now, so the machine can't be taken over and the build runs in full.
            await pool.query("UPDATE cloud_projects SET name='renamed' WHERE id=$1", [zeros]);
            await copyBuilder().retryNow(org, zeros, admin);
          }],
          ["its time is over", async () => { boat.freeStarts = { allow: async () => false }; clock += READY_COPY_KEEP_MS + MINUTE; }],
          ["the organization loses cloud access", () => pool.query("UPDATE organizations SET cloud_workspaces_allowed=false WHERE id=$1", [org])],
          ["the repository's GitHub App is uninstalled", async () => {
            await pool.query("UPDATE cloud_project_repositories SET connection=(SELECT id FROM cloud_github_installations WHERE org_id=$1 LIMIT 1) WHERE project_id=$2", [org, zeros]);
            await pool.query("UPDATE cloud_github_installations SET state='uninstalled' WHERE org_id=$1", [org]);
          }],
        ])("deletes it when %s", async (_name, change) => {
          await liveBase();
          const machine = await keptBuild();
          // Nothing changed yet: it stays, and no sweep has anything to do for it.
          clock += 30 * MINUTE;
          await copyBuilder().tick();
          expect(deletions(machine)).toBe(0);
          await change();
          await copyBuilder().tick({ ifDue: true });
          expect(boat.machine(machine)!.state).toBe("deleted");
          expect(deletions(machine)).toBe(1);
          await copyBuilder().tick();
          expect(deletions(machine)).toBe(1);
          expect([...boat.machines.values()].filter(entry => entry.labels["zeros-kind"] === "ready-copy" && entry.state !== "deleted").length)
            .toBe((await copies.list(org)).filter(copy => copy.state === "ready").length);
        });

        it("deletes it when a personal project's member leaves", async () => {
          await liveBase();
          await pool.query("DELETE FROM cloud_v2_ready_copies WHERE project_id=$1", [zeros]);
          const mine = await project([{ repository: "withso/notes", setup: "pnpm install" }], { level: "personal", owner: member });
          await copyBuilder().queueFirst(org, mine);
          const machine = await keptBuild({}, mine);
          await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, member]);
          await copyBuilder().tick({ ifDue: true });
          expect(boat.machine(machine)!.state).toBe("deleted");
        });

        it.each<[string, (machine: string) => void]>([
          ["lacks a file it had", machine => { const kept = boat.machine(machine)!; (kept.archive ?? kept.files).delete(chromium); kept.files.delete(chromium); }],
          ["can't be started", () => { const resume = boat.resume.bind(boat); boat.resume = async () => { boat.resume = resume; throw new CloudProviderError("provider_not_found", "gone", false, { httpStatus: 404 }); }; }],
        ])("never uses it when it %s: it is deleted, and the same try becomes a complete build", async (_name, spoil) => {
          await liveBase();
          const machine = await keptBuild();
          spoil(machine);
          clock += 61 * MINUTE;
          await slowBuilder().tick();
          expect(await row(2)).toMatchObject({ state: "building", startedAt: null, machineId: null });
          expect(boat.machine(machine)!.state).toBe("deleted");
          expect(deletions(machine)).toBe(1);
          await slowBuilder().tick();
          const copy = await row(2);
          expect(copy).toMatchObject({ state: "ready" });
          expect(copy.machineId).not.toBe(machine);
          expect([setups(), made()]).toEqual([2, 2]);
          expect(boat.machine(copy.machineId!)!.files.get(chromium)).toBe("browser");
        });

        it("keeps it for one try only: when that one isn't saved either, it is deleted and the next one is complete", async () => {
          await liveBase();
          const machine = await keptBuild();
          clock += 61 * MINUTE;
          boat.hydrationReads = Number.POSITIVE_INFINITY;
          await slowBuilder().tick();
          expect(await row(2)).toMatchObject({ state: "failed", failureReason: "ready_copy_archive_incomplete", failureStep: "stop" });
          expect(boat.machine(machine)!.state).toBe("deleted");
          boat.hydrationReads = 0;
          clock += 2 * HOUR + MINUTE;
          await slowBuilder().tick();
          expect(await row(3)).toMatchObject({ state: "ready" });
          expect(setups()).toBe(2);
        });

        it("takes it over only while the project's repositories can still be read", async () => {
          await liveBase();
          const machine = await keptBuild(), starts = resumes();
          clock += 61 * MINUTE;
          await slowBuilder({ cloneToken: async () => { throw new HttpError(403, "github_access_lost", "no access"); } }).tick();
          expect(await row(2)).toMatchObject({ state: "failed", failureReason: "github_access_lost", failureRepository: "withso/zeros", failureStep: "clone" });
          expect(resumes()).toBe(starts);
          expect(boat.machine(machine)!.state).toBe("deleted");
        });

        it("leaves no machine behind when the server stops in the middle of that try", async () => {
          await liveBase();
          const machine = await keptBuild();
          clock += 61 * MINUTE;
          // The server is gone once the machine is started: nothing of that try is written any more.
          const gone = new CloudV2ReadyCopies(pool);
          gone.fail = async () => {}; gone.giveBack = async () => {};
          const resume = boat.resume.bind(boat), stop = boat.delete.bind(boat);
          boat.resume = async () => { throw new Error("stopped"); };
          boat.delete = async () => { throw new Error("stopped"); };
          await slowBuilder({ copies: gone }).tick();
          boat.resume = resume; boat.delete = stop;
          expect(await row(2)).toMatchObject({ state: "building", machineId: machine });
          clock += 6 * MINUTE;
          await pool.query("UPDATE cloud_v2_ready_copies SET heartbeat_at=started_at WHERE state='building'");
          await slowBuilder().tick();
          expect(await row(2)).toMatchObject({ state: "failed", failureReason: "ready_copy_interrupted" });
          expect(boat.machine(machine)!.state).toBe("deleted");
        });

        it.each<[string, () => void]>([
          ["the setup failed", () => { boat.script = (_machine, command) => command.includes("pnpm install") ? { exitCode: 1, stdout: "", timedOut: false } : undefined; }],
          ["a checkout reads another commit", () => { boat.script = (machine, command) => { if (command.includes("rm -rf /tmp/zeros-command-input-*")) machine.files.set(checkout, "d".repeat(40)); return undefined; }; }],
          ["the second start lost a file", () => {
            heavySetup(() => { boat.attemptAtStop = { inProgressReads: 0, failedReads: 1 }; });
            const resume = boat.resume.bind(boat);
            boat.resume = async (id, ttl) => { await resume(id, ttl); boat.machine(id)!.files.delete(chromium); };
          }],
          ["Boat doesn't take its stop", () => {
            heavySetup(id => { boat.machine(id)!.hydrateReads = Number.POSITIVE_INFINITY; });
            boat.stop = async () => { throw new CloudProviderError("provider_request_failed", "no", true, { httpStatus: 503 }); };
          }],
        ])("doesn't keep a machine when %s", async (_name, arrange) => {
          await liveBase();
          arrange();
          await slowBuilder().tick();
          const failed = await row(1);
          expect(failed).toMatchObject({ state: "failed", result: null });
          expect(boat.machine(failed.machineId!)!.state).toBe("deleted");
        });
      });
    });

    it("with the fork read-back on, reads a copy's checkouts through one throwaway fork of its archive, then deletes it", async () => {
      await liveBase();
      await copyBuilder({ verifyArchiveByFork: true }).tick();
      const copy = await row(1);
      expect(copy.state).toBe("ready");
      const verify = [...boat.machines.values()].filter(machine => machine.source === copy.machineId);
      expect(verify).toHaveLength(1);
      expect(verify[0]!.labels).toMatchObject({ "zeros-channel": "alpha", "zeros-kind": "ready-copy-test", "zeros-organization": org });
      expect(verify[0]!.state).toBe("deleted");
      expect(boat.commands.filter(command => command.machineId === verify[0]!.id && command.command.includes("zeros-checkouts-read"))).toHaveLength(1);
      // An archive that lacks the checkout fails the copy, though the machine held it at the stop.
      boat.script = (machine, command) => { if (command.includes(" clone ")) boat.beginSnapshotAttempt(machine.id, 0); return undefined; };
      const original = boat.fork.bind(boat);
      boat.fork = async (source, input) => { const made = await original(source, input); boat.machine(made.sandboxId)!.files.delete(checkout); return made; };
      await copyBuilder().buildNow(org, zeros, admin);
      await copyBuilder({ verifyArchiveByFork: true }).tick();
      expect(await row(2)).toMatchObject({ state: "failed", failureReason: "ready_copy_archive_incomplete" });
    });

    it("treats a fork whose checkout is at another commit than the copy recorded as untrusted: rebuilt, and its create goes on", async () => {
      await liveBase();
      await copyBuilder().tick();
      const copy = await row(1);
      boat.machine(copy.machineId!)!.files.set(checkout, "d".repeat(40));
      const store = new CloudV2Store(pool), id = randomUUID(), base = (await copies.base(org))!;
      await store.createWorkspace({ id, organizationId: org, creatorUserId: member, name: "zeros", repository: "withso/zeros",
        branch: "zeros/w", baseBranch: "main", computerBuildId: base.buildId, projectId: zeros, ...one("withso/zeros", "zeros/w") });
      const prepareRepository = vi.fn(async () => {});
      await new CloudV2Lifecycle({ store, compute: boat, readyCopies: forks(), runtime, prepareRepository,
        publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()],
        sealPortToken: () => ({ encrypted: true }), stopWorker: async () => true, bootEnv: () => ({}),
        sandboxName: () => `zeros-fixture-${id}`, sleep: async () => {}, now: () => clock, logger,
      }).tick();
      expect(prepareRepository).toHaveBeenCalledOnce();
      expect(await row(1)).toMatchObject({ state: "ready", stale: true });
      expect((await pool.query("SELECT state, error_code FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0]).toEqual({ state: "creating", error_code: null });
    });

    it("reads back any fork of a copy's machine (a restore, a clean rebuild) by that copy, and distrusts a copy that lacks one", async () => {
      await liveBase();
      await copyBuilder().tick();
      const copy = await row(1);
      const good = await boat.fork(copy.machineId!, { kind: "ready-copy-test", organizationId: copy.organizationId, key: "restore-a", ttlSeconds: 60 });
      expect(await forks().verifyMachine(copy.machineId!, good.sandboxId)).toBe(true);
      expect(await row(1)).toMatchObject({ stale: false });
      const moved = await boat.fork(copy.machineId!, { kind: "ready-copy-test", organizationId: copy.organizationId, key: "restore-b", ttlSeconds: 60 });
      boat.machine(moved.sandboxId)!.files.set(checkout, "d".repeat(40));
      expect(await forks().verifyMachine(copy.machineId!, moved.sandboxId)).toBe(false);
      expect(await row(1)).toMatchObject({ state: "ready", stale: true });
      // A machine no copy owns (a pruned generation's) has no record to read back by: null, and the caller reads that
      // the checkouts are there at all.
      expect(await forks().verifyMachine("bx_notacopy1", moved.sandboxId)).toBeNull();
    });

    it("never fails a workspace on a copy's word: a fork without its checkout clones directly, and that copy is rebuilt", async () => {
      await liveBase();
      await copyBuilder().tick();
      const copy = await row(1);
      // The copy's archive lacks its checkout after all.
      boat.machine(copy.machineId!)!.files.delete(checkout);
      const store = new CloudV2Store(pool), id = randomUUID();
      const base = (await copies.base(org))!;
      await store.createWorkspace({ id, organizationId: org, creatorUserId: member, name: "zeros", repository: "withso/zeros",
        branch: "zeros/w", baseBranch: "main", computerBuildId: base.buildId, projectId: zeros, ...one("withso/zeros", "zeros/w") });
      const prepareRepository = vi.fn(async (_workspace: unknown, sandboxId: string) => { boat.machine(sandboxId)!.files.set(checkout, "d".repeat(40)); });
      const readyCopies = forks();
      await new CloudV2Lifecycle({ store, compute: boat, readyCopies, runtime, prepareRepository,
        publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()],
        sealPortToken: () => ({ encrypted: true }), stopWorker: async () => true, bootEnv: () => ({}),
        sandboxName: () => `zeros-fixture-${id}`, sleep: async () => {}, now: () => clock, logger,
      }).tick();
      const workspaceRow = (await pool.query("SELECT state, error_code, boat_sandbox_id FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0];
      expect(workspaceRow).toMatchObject({ state: "creating", error_code: null });
      expect(boat.machine(workspaceRow.boat_sandbox_id)!.source).toBe(copy.machineId);
      expect(prepareRepository).toHaveBeenCalledOnce();
      expect(boat.commands.some(command => command.machineId === workspaceRow.boat_sandbox_id && command.command.includes(CLOUD_V2_WORKER_TOKEN_PATH))).toBe(true);
      expect(await row(1)).toMatchObject({ state: "ready", stale: true });
      expect(warnings.filter(line => line.includes("ready copy fork lacks a checkout"))).toHaveLength(1);
    });
  });

  it("keeps a create's ready copy while Boat has no place, and starts from it once there is one", async () => {
    await liveBase();
    await copyBuilder().tick();
    const copy = await row(1), store = new CloudV2Store(pool), id = randomUUID(), base = (await copies.base(org))!;
    await store.createWorkspace({ id, organizationId: org, creatorUserId: member, name: "zeros", repository: "withso/zeros",
      branch: "zeros/w", baseBranch: "main", computerBuildId: base.buildId, projectId: zeros, ...one("withso/zeros", "zeros/w") });
    const tick = async () => {
      await pool.query("UPDATE cloud_v2_workspaces SET next_attempt_at=NULL WHERE id=$1", [id]);
      await new CloudV2Lifecycle({ store, compute: boat, readyCopies: forks(), runtime, prepareRepository: async () => {},
        publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()],
        sealPortToken: () => ({ encrypted: true }), stopWorker: async () => true, bootEnv: () => ({}),
        sandboxName: () => `zeros-fixture-${id}`, sleep: async () => {}, now: () => clock, logger,
      }).tick();
      return (await pool.query("SELECT state, error_code, boat_sandbox_id FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0];
    };
    boat.places = 0;
    expect(await tick()).toMatchObject({ state: "creating", error_code: "provider_place_wait", boat_sandbox_id: null });
    expect(await tick()).toMatchObject({ state: "creating", error_code: "provider_place_wait", boat_sandbox_id: null });
    boat.places = Number.POSITIVE_INFINITY;
    expect(boat.machine((await tick()).boat_sandbox_id)!.source).toBe(copy.machineId);
    expect(warnings.filter(line => line.includes("cloning directly"))).toEqual([]);
  });

  it("creates from a project where no copy can be made: the project says so, and the workspace checks out directly at once", async () => {
    await liveBase();
    // What a Zeros Dev preview's provider answers for a copy's machine.
    boat.refuseNextCreate = true;
    await copyBuilder().tick();
    expect(await row(1)).toMatchObject({ state: "failed", failureStep: "machine", machineId: null });
    const store = new CloudV2Store(pool), id = randomUUID(), base = (await copies.base(org))!;
    await store.createWorkspace({ id, organizationId: org, creatorUserId: member, name: "zeros", repository: "withso/zeros",
      branch: "zeros/w", baseBranch: "main", computerBuildId: base.buildId, projectId: zeros, ...one("withso/zeros", "zeros/w") });
    const before = boat.calls.length, prepareRepository = vi.fn(async () => {});
    await new CloudV2Lifecycle({ store, compute: boat, readyCopies: forks(), runtime, prepareRepository,
      publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()],
      sealPortToken: () => ({ encrypted: true }), stopWorker: async () => true, bootEnv: () => ({}),
      sandboxName: () => `zeros-fixture-${id}`, sleep: async () => {}, now: () => clock, logger,
    }).tick();
    const made = (await pool.query("SELECT state, error_code, boat_sandbox_id FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0];
    expect(made).toMatchObject({ state: "creating", error_code: null });
    expect(boat.machine(made.boat_sandbox_id)).toMatchObject({ source: null, from: expect.stringMatching(/^zeros-alpha-.*-v1$/), state: "running" });
    expect(boat.calls.slice(before).filter(call => ["create", "fork"].includes(call.op))).toHaveLength(1);
    expect(boat.commands.some(command => command.machineId === made.boat_sandbox_id && command.command.includes(CLOUD_V2_WORKER_TOKEN_PATH))).toBe(true);
    // Nothing is tried again before its time, so the next one doesn't wait either.
    expect(await copies.building(org, zeros)).toBeFalsy();
  });

  it("asks for a forked workspace's route only once its machine accepts commands", async () => {
    await liveBase();
    await copyBuilder().tick();
    const copy = await row(1);
    const store = new CloudV2Store(pool), id = randomUUID();
    const base = (await copies.base(org))!;
    await store.createWorkspace({ id, organizationId: org, creatorUserId: member, name: "zeros", repository: "withso/zeros",
      branch: "zeros/w", baseBranch: "main", computerBuildId: base.buildId, projectId: zeros, ...one("withso/zeros", "zeros/w") });
    await new CloudV2Lifecycle({ store, compute: boat, readyCopies: forks(), runtime,
      publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()],
      sealPortToken: () => ({ encrypted: true }), stopWorker: async () => true, bootEnv: () => ({}),
      sandboxName: () => `zeros-fixture-${id}`, sleep: async () => {}, now: () => clock, logger,
    }).tick();
    const { boat_sandbox_id: sandboxId, stopped_at } = (await pool.query("SELECT boat_sandbox_id, stopped_at FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0];
    expect(stopped_at).toBeNull();
    expect(boat.machine(sandboxId)!.source).toBe(copy.machineId);
    expect(boat.machine(sandboxId)!.labels).toMatchObject({ "zeros-channel": "alpha", "zeros-kind": "workspace",
      "zeros-organization": org, "zeros-workspace": id });
    expect(boat.calls.filter(call => call.op === "hostPort" && call.args[0] === sandboxId)).toHaveLength(1);
    expect(boat.earlyRoutes).toEqual([]);
  });

  it("joins concurrent requests for one project into one build", async () => {
    await liveBase();
    const base = (await copies.base(org))!;
    const requests = await Promise.all(Array.from({ length: 5 }, () => copies.request({ organizationId: org, projectId: zeros,
      createdBy: admin, computerBuildId: base.buildId, builtFromBase: `snapshot:${base.snapshot}` })));
    expect(new Set(requests.map(request => request.id)).size).toBe(1);
    expect(await copies.list(org)).toHaveLength(1);
  });

  describe("two servers that queue a project's build at the same moment", () => {
    const request = (createdBy: string, projectId = zeros) => copies.request({ organizationId: org, projectId, createdBy,
      computerBuildId: randomUUID(), builtFromBase: "snapshot:base" });
    /** The member's request is held in the middle of its insert, after Postgres looked for a running build and before it
     * writes its generation number: its key is one that an open transaction also writes. `meanwhile` runs in between. */
    async function overtaken(meanwhile: () => Promise<unknown>) {
      await pool.query(`CREATE FUNCTION fixture_held_key() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.idempotency_key := 'fixture-held'; RETURN NEW; END $$;
        CREATE TRIGGER fixture_held BEFORE INSERT ON cloud_v2_ready_copies FOR EACH ROW
          WHEN (NEW.created_by = '${member}') EXECUTE FUNCTION fixture_held_key()`);
      const holder = await pool.connect();
      try {
        const { pid } = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!;
        await holder.query("BEGIN");
        await holder.query(`INSERT INTO cloud_v2_ready_copies (id, org_id, project_id, generation, state, idempotency_key)
          VALUES ($1,$2,$3,1,'building','fixture-held')`, [randomUUID(), org, randomUUID()]);
        const late = request(member);
        late.catch(() => {});
        await vi.waitFor(async () => expect((await pool.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid])).rowCount).toBe(1),
          { timeout: 5_000, interval: 10 });
        await meanwhile();
        await holder.query("ROLLBACK");
        return await late;
      } finally {
        await holder.query("ROLLBACK").finally(() => holder.release());
        await pool.query("DROP TRIGGER fixture_held ON cloud_v2_ready_copies; DROP FUNCTION fixture_held_key()");
      }
    }

    it("gives both the same build", async () => {
      let first: CloudV2ReadyCopy | undefined;
      const late = await overtaken(async () => { first = await request(admin); });
      expect(late).toEqual(first);
      expect(await copies.list(org, zeros)).toMatchObject([{ generation: 1, state: "building", createdBy: admin }]);
    });

    it("queues the next one when the other has already ended", async () => {
      const late = await overtaken(async () => { await copies.fail((await request(admin)).id, "ready_copy_setup_failed", new Date(clock)); });
      expect(late).toMatchObject({ generation: 2, state: "building", createdBy: member });
      expect(await copies.list(org, zeros)).toMatchObject([{ generation: 1, state: "failed" }, { generation: 2, state: "building" }]);
    });

    it("still says when there is no such project", async () => {
      await expect(request(admin, randomUUID())).rejects.toMatchObject({ status: 404, code: "not_found" });
      expect(await copies.list(org)).toEqual([]);
    });
  });

  it("free starts holds a weekly renewal without losing the old copy or a try", async () => {
    await liveBase();
    await copyBuilder().tick();
    clock += 7 * DAY + 60_000;
    boat.freeStarts = { allow: async () => false };
    await copyBuilder().tick();
    expect(await row(1)).toMatchObject({ state: "ready" });
    expect(await row(2)).toMatchObject({ state: "building", startedAt: null, machinePending: false });
    expect(boat.calls.filter(call => call.op === "fork")).toHaveLength(0);
    boat.freeStarts = { allow: async () => true };
    await copyBuilder().tick();
    expect(await row(2)).toMatchObject({ state: "ready" });
    expect(boat.calls.filter(call => call.op === "fork")).toHaveLength(1);
  });

  it("free starts lets Build now join a renewal while the price is still being read", async () => {
    await liveBase();
    await copyBuilder().tick();
    clock += 7 * DAY + 60_000;
    const price = Promise.withResolvers<boolean>(), reading = Promise.withResolvers<void>();
    boat.freeStarts = { allow: async () => { reading.resolve(); return price.promise; } };
    const builder = copyBuilder(), checking = builder.tick();
    await reading.promise;
    const requested = await builder.buildNow(org, zeros, admin);
    price.resolve(false);
    await checking;
    expect(requested?.startedAt).toBeNull();
    await builder.tick();
    expect(await row(2)).toMatchObject({ id: requested!.id, state: "ready", trigger: "manual" });
  });

  it("free starts lets a person request a deferred renewal", async () => {
    await liveBase();
    await copyBuilder().tick();
    clock += 7 * DAY + 60_000;
    boat.freeStarts = { allow: async () => false };
    await copyBuilder().tick();
    const job = await copyBuilder().buildNow(org, zeros, admin);
    await copyBuilder().tick();
    expect(await row(2)).toMatchObject({ id: job!.id, state: "ready" });
  });

  it("free starts lets a new project's first build go first, and no workspace makes another build urgent", async () => {
    await liveBase();
    const created = await project([{ repository: "withso/notes" }]);
    await copyBuilder().reconcile(org, created, "project_created");
    boat.freeStarts = { allow: async () => false };
    expect(await forks().prepare(await workspace())).toBeNull();
    await copyBuilder().tick();
    await copyBuilder().tick();
    expect(await row(1, created)).toMatchObject({ state: "ready", trigger: "project_created" });
    // A new Cloud Computer's build of a project: its workspace is made already, so nobody waits for it.
    expect(await row(1)).toMatchObject({ state: "building", trigger: "computer_build", startedAt: null });
  });

  it("free starts asks again for the verification fork and resumes it without rebuilding", async () => {
    await liveBase();
    await copyBuilder().tick();
    clock += 7 * DAY + 60_000;
    const allow = vi.fn(async () => true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    boat.freeStarts = { allow };
    const builder = copyBuilder({ verifyArchiveByFork: true });
    await builder.tick();
    const deferred = await row(2);
    expect(deferred).toMatchObject({ state: "building", startedAt: null, machineId: expect.any(String) });
    expect(await row(1)).toMatchObject({ state: "ready" });
    await builder.tick();
    expect(await row(2)).toMatchObject({ state: "ready", machineId: deferred.machineId });
    expect(allow).toHaveBeenCalledTimes(3);
    expect(boat.calls.filter(call => call.op === "fork")).toHaveLength(2);
  });

  it("keeps the previous generation ready when a refresh fails, and records why", async () => {
    await liveBase();
    await copyBuilder().tick();
    const first = await row(1);
    clock += 7 * DAY + 60_000;
    boat.script = (_machine, command) => command.includes("pnpm install") ? { exitCode: 1, stdout: "", timedOut: false } : undefined;
    const builder = copyBuilder();
    await builder.tick();
    const second = await row(2);
    expect(second).toMatchObject({ state: "failed", failureReason: "ready_copy_setup_failed", refresh: true, builtFromBase: `copy:${first.id}` });
    expect(await row(1)).toMatchObject({ state: "ready" });
    expect((await copies.forkable(org, zeros, new Date(clock)))?.id).toBe(first.id);
    expect(boat.machine(second.machineId!)!.state).toBe("deleted");
    // Not retried within the hour.
    await builder.maintain();
    expect(await copies.list(org)).toHaveLength(2);
  });

  describe("a setup and the home folder its machine replaces", () => {
    const answer = (stdout: string) => ({ exitCode: 0, stdout, timedOut: false });
    const waits = () => boat.commands.filter(command => command.command.includes("zeros-home-disk"));
    const homeLines = () => warnings.filter(line => line.includes("[cloud-v2] home disk "));
    /** Machines that load their home folder when they start, and what each says when it is asked to wait for the real
     * one (`minutes`: after that long, or at the limit). Returns the setups that ran before it was there. */
    const loading = (minutes = 2, reply?: () => ReturnType<typeof answer>) => {
      const there = new Set<string>(), early: string[] = [];
      boat.script = (machine, command) => {
        if (command.includes("zeros-home-disk")) {
          if (reply) return reply();
          clock += Math.min(minutes, 15) * 60_000;
          if (minutes < 15) there.add(machine.id);
          return answer(minutes < 15 ? `zeros-home-disk real fuseblk ext2/ext3 ${minutes * 60}\n` : "zeros-home-disk loading fuseblk fuseblk 900\n");
        }
        const setup = /make (?:api|web)|pnpm install/.exec(command)?.[0];
        if (setup && !there.has(machine.id)) early.push(setup);
        return undefined;
      };
      return early;
    };
    const mark = async (generation: number, projectId = zeros) => (await pool.query<{ archive: Record<string, unknown> | null; base: string }>(
      "SELECT archive_snapshot AS archive, built_from_base AS base FROM cloud_v2_ready_copies WHERE project_id=$1 AND generation=$2", [projectId, generation])).rows[0]!;
    /** What a server from before this rule wrote, and an older one still writes. */
    const withoutMark = (generation: number) => pool.query(
      "UPDATE cloud_v2_ready_copies SET archive_snapshot=archive_snapshot-'realDisk' WHERE project_id=$1 AND generation=$2", [zeros, generation]);
    /** Somebody asks for a build, and it runs. */
    const rebuild = async (extra: Parameters<typeof copyBuilder>[0] = {}) => {
      await pool.query("UPDATE cloud_v2_ready_copies SET created_at=created_at - interval '1 hour' WHERE trigger='manual'");
      await copyBuilder(extra).buildNow(org, zeros, admin);
      await copyBuilder(extra).tick();
    };

    it("starts no setup of a project before the real folder is there, and asks once for all its repositories", async () => {
      const both = await project([{ repository: "withso/api", setup: "make api" }, { repository: "withso/web", setup: "make web" }], { name: "both" });
      await liveBase();
      await pool.query("DELETE FROM cloud_v2_ready_copies WHERE project_id=$1", [zeros]);
      const early = loading();
      await copyBuilder().tick();
      expect(await row(1, both)).toMatchObject({ state: "ready" });
      expect(early).toEqual([]);
      expect(waits()).toHaveLength(1);
      const own = boat.commands.map(command => command.command), at = (needle: string) => own.findIndex(command => command.includes(needle));
      expect(Math.max(...own.flatMap((command, index) => command.includes(" clone ") ? [index] : []))).toBeLessThan(at("zeros-home-disk"));
      expect(at("zeros-home-disk")).toBeLessThan(at("make api"));
      expect((await mark(1, both)).archive).toMatchObject({ realDisk: true, status: "completed" });
      expect(homeLines()).toEqual([expect.stringMatching(/home disk real copy=[0-9a-f]{8} disk=fuseblk>ext2\/ext3 waited=120s$/)]);
    });

    it("goes on after 15 minutes, says so, and the next build begins from the Cloud Computer, the one after it from a copy", async () => {
      await liveBase();
      loading(15);
      await copyBuilder().tick();
      expect(await row(1)).toMatchObject({ state: "ready" });
      expect(homeLines()).toEqual([expect.stringMatching(/home disk loading copy=[0-9a-f]{8} disk=fuseblk>fuseblk waited=900s$/)]);
      expect((await mark(1)).archive).not.toHaveProperty("realDisk");
      loading();
      await rebuild();
      expect(await row(2)).toMatchObject({ state: "ready", builtFromBase: expect.stringMatching(/^snapshot:/) });
      await rebuild();
      expect(await row(3)).toMatchObject({ state: "ready", builtFromBase: `copy:${(await row(2)).id}` });
      expect((await mark(3)).archive).toMatchObject({ realDisk: true });
    });

    it.each([
      ["fails", "exit_127", () => ({ exitCode: 127, stdout: "", timedOut: false })],
      ["ends at its limit", "timed_out", () => ({ exitCode: -1, stdout: "zeros-home-disk real fuseblk ext2/ext3 9\n", timedOut: true })],
      ["answers nothing", "exit_0", () => answer("")],
      ["is lost", "provider_request_failed", () => { throw new CloudProviderError("provider_request_failed", "Boat API request did not succeed", true); }],
    ])("never fails a build when the question %s: it goes on, unmarked", async (_name, code, reply) => {
      await liveBase();
      loading(2, reply);
      await copyBuilder().tick();
      expect(await row(1)).toMatchObject({ state: "ready" });
      expect(waits()).toHaveLength(1);
      expect(homeLines()).toEqual([expect.stringMatching(new RegExp(`home disk unread copy=[0-9a-f]{8} code=${code}$`))]);
      expect((await mark(1)).archive).not.toHaveProperty("realDisk");
    });

    it("doesn't wait without a setup, and its build is a copy again after one from the Cloud Computer", async () => {
      await pool.query("UPDATE cloud_project_repositories SET setup=NULL WHERE project_id=$1", [zeros]);
      await liveBase();
      await copyBuilder().tick();
      await withoutMark(1);
      await rebuild(); await rebuild();
      expect(waits()).toEqual([]);
      expect((await mark(2)).base).toMatch(/^snapshot:/);
      expect((await mark(3)).base).toBe(`copy:${(await row(2)).id}`);
    });

    it.each([
      ["a save", () => pool.query("UPDATE cloud_project_repositories SET setup='pnpm install && make' WHERE project_id=$1", [zeros]), () => copyBuilder().reconcile(org, zeros, "setup_changed")],
      ["Retry now", () => {}, () => copyBuilder().retryNow(org, zeros)],
      ["the weekly update", () => { clock += 7 * DAY + 60_000; }, () => copyBuilder().maintain()],
    ])("begins %s from the Cloud Computer after a build of an older server, and from the copy after a marked one", async (_name, before, ask) => {
      await liveBase();
      await copyBuilder().tick();
      const serving = await row(1);
      await before();
      await withoutMark(1);
      await ask();
      expect((await mark(2)).base).toMatch(/^snapshot:/);
      await pool.query("DELETE FROM cloud_v2_ready_copies WHERE project_id=$1 AND generation=2", [zeros]);
      await pool.query(`UPDATE cloud_v2_ready_copies SET archive_snapshot=archive_snapshot || '{"realDisk":true}' WHERE id=$1`, [serving.id]);
      await ask();
      expect((await mark(2)).base).toBe(`copy:${serving.id}`);
    });

    it("doesn't mark a copy of an unmarked build, as one an older server queued: what that one holds is in it", async () => {
      await liveBase();
      await copyBuilder().tick();
      const first = await row(1), base = (await copies.base(org))!;
      await withoutMark(1);
      await copies.request({ organizationId: org, projectId: zeros, createdBy: admin, computerBuildId: base.buildId, builtFromBase: `copy:${first.id}`, refresh: true });
      await copyBuilder().tick();
      expect(await row(2)).toMatchObject({ state: "ready", builtFromBase: `copy:${first.id}` });
      expect((await mark(2)).archive).not.toHaveProperty("realDisk");
    });

    describe("across a save that failed", () => {
      const saved = async (unmarked: boolean) => {
        await liveBase();
        const ends = unmarked ? loading(15) : loading();
        expect(ends).toEqual([]);
        const script = boat.script!;
        boat.script = (machine, command, input) => {
          if (command.includes("pnpm install")) boat.machine(machine.id)!.hydrateReads = Number.POSITIVE_INFINITY;
          return script(machine, command, input);
        };
        const slow = { sleep: async (ms: number) => { clock += ms; } };
        await copyBuilder(slow).tick();
        expect(await row(1)).toMatchObject({ state: "failed", failureStep: "stop" });
        boat.script = null;
        clock += 61 * 60_000;
        return slow;
      };

      it.each([["marked", false], ["unmarked", true]] as const)("the next try saves a kept machine %s, as its setups ran", async (_name, unmarked) => {
        const slow = await saved(unmarked), machine = (await row(1)).machineId;
        // What an older server reads of it is as it was.
        expect((await mark(1)).archive).toMatchObject({ attemptAt: null, status: null, disk: [expect.any(String), expect.any(String), expect.any(String)] });
        await copyBuilder(slow).tick();
        expect(await row(2)).toMatchObject({ state: "ready", machineId: machine });
        expect((await mark(2)).archive?.realDisk).toBe(unmarked ? undefined : true);
        expect((await mark(2)).archive).not.toHaveProperty("disk");
      });

      it("takes a machine an older server kept as unmarked", async () => {
        const slow = await saved(false), machine = (await row(1)).machineId;
        await withoutMark(1);
        await copyBuilder(slow).tick();
        expect(await row(2)).toMatchObject({ state: "ready", machineId: machine });
        expect((await mark(2)).archive).not.toHaveProperty("realDisk");
      });
    });

    it.each([["marked", false], ["unmarked, as an older server left it", true]] as const)("keeps a build whose check was postponed %s", async (_name, older) => {
      await liveBase();
      await copyBuilder().tick();
      clock += 7 * DAY + 60_000;
      boat.freeStarts = { allow: vi.fn(async () => true).mockResolvedValueOnce(true).mockResolvedValueOnce(false) };
      const builder = copyBuilder({ verifyArchiveByFork: true });
      await builder.tick();
      expect(await row(2)).toMatchObject({ state: "building", startedAt: null });
      expect((await mark(2)).archive).toMatchObject({ realDisk: true, status: "completed", attemptAt: expect.any(String) });
      if (older) await withoutMark(2);
      await builder.tick();
      expect(await row(2)).toMatchObject({ state: "ready" });
      expect((await mark(2)).archive?.realDisk).toBe(older ? undefined : true);
    });
  });

  it("has a sweep that did not probe read ready copies' due work once, and do nothing more when there is none", async () => {
    await liveBase();
    await copyBuilder().tick();
    const settled = await copies.list(org);
    expect(settled).toMatchObject([{ generation: 1, state: "ready" }]);
    const transactions = async (work: () => Promise<void>) => {
      let count = -1;
      await observeTransactionTiming(work, summary => { count = summary.transactions; });
      return count;
    };
    expect(await transactions(() => copyBuilder().tick({ ifDue: true }))).toBe(1);
    expect(await transactions(() => copyBuilder().tick())).toBeGreaterThan(5);
    expect(await copies.list(org)).toEqual(settled);
    // Due work: the read finds it and the tick runs in full, as without it.
    clock += 7 * DAY + 60_000;
    await copyBuilder().tick({ ifDue: true });
    expect(await row(2)).toMatchObject({ state: "ready", refresh: true });
    // A read that fails runs the statements anyway.
    await forks().prepare(await workspace());
    clock += 7 * DAY + 60_000;
    vi.spyOn(copies, "anyDue").mockRejectedValueOnce(Object.assign(new Error("unavailable"), { code: "read_failed" }));
    await copyBuilder().tick({ ifDue: true });
    expect(await row(3)).toMatchObject({ state: "ready", refresh: true });
    expect(warnings).toContain("[cloud-v2] ready copy due read failed (read_failed)");
  });

  it("switches generations atomically while a create forks the old one, and deletes it only after that fork has its machine", async () => {
    await liveBase();
    await copyBuilder().tick();
    const first = await row(1), w1 = await workspace();
    boat.loseNextReply("fork");
    await expect(forks().prepare(w1)).rejects.toThrow();
    // A new base within Boat's key window: generation 2 is rebuilt from it.
    clock += 60_000;
    await copyBuilder().baseActivated(org, "manual");
    await copyBuilder().tick();
    expect(await row(2)).toMatchObject({ state: "ready", refresh: true });
    expect(await row(1)).toMatchObject({ state: "retired" });
    expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_ready_copies WHERE org_id=$1 AND state='ready'", [org])).rows[0].n).toBe(1);
    // A fork that began from generation 1 keeps its machine.
    expect(boat.machine(first.machineId!)!.state).toBe("archived");
    const w2 = await forks().prepare(await workspace());
    expect(boat.machine((w2 as { sandboxId: string }).sandboxId)!.source).toBe((await row(2)).machineId);
    const recovered = await forks().prepare(w1);
    expect(boat.machine((recovered as { sandboxId: string }).sandboxId)!.source).toBe(first.machineId);
    await copyBuilder().cleanup();
    expect(boat.machine(first.machineId!)!.state).toBe("deleted");
    // A fork whose reply was lost longer ago than Boat keeps its key no longer holds a copy.
    expect(await copies.cleanupCandidates(new Date(clock + 2 * DAY))).toEqual([]);
  });

  it("concurrent creates fork one ready copy without a database deadlock", async () => {
    await liveBase();
    await copyBuilder().tick();
    for (let round = 0; round < 6; round++) {
      const batch = await Promise.all(Array.from({ length: 4 }, () => workspace()));
      const results = await Promise.allSettled(batch.map(item => forks().prepare(item)));
      expect(results.filter(r => r.status === "rejected").map(r => String((r as PromiseRejectedResult).reason))).toEqual([]);
    }
  });

  it("invalidates only ready projects that contain the first-pushed repository", async () => {
    const same = await project([{ repository: "withso/zeros" }], { level: "personal", owner: admin });
    const other = await project([{ repository: "withso/other" }]);
    await liveBase();
    await copyBuilder().queueFirst(org, same);
    await copyBuilder().tick();
    await copyBuilder().tick();
    await copyBuilder().tick();
    const before = await copies.list(org);
    expect(before.filter(copy => copy.state === "ready").map(copy => copy.projectId).sort()).toEqual([zeros, same, other].sort());
    expect(await copies.markStale(org, { repository: "WITHSO/ZEROS" })).toBe(2);
    const after = await copies.list(org);
    expect(after.filter(copy => copy.stale).map(copy => copy.projectId).sort()).toEqual([zeros, same].sort());
  });

  it("forks, a promote, stale marking and expiry race on one project without a deadlock or a lost machine", async () => {
    await liveBase();
    await copyBuilder().tick();
    for (let round = 0; round < 4; round++) {
      const base = (await copies.base(org))!, ready = (await copies.list(org)).find(copy => copy.state === "ready")!;
      const next = await copies.request({ organizationId: org, projectId: zeros,
        createdBy: admin, computerBuildId: base.buildId, builtFromBase: `snapshot:${base.snapshot}`, refresh: true });
      await copies.machineCreated(next.id, boat.stopped(`copy-${round}`));
      const batch = await Promise.all(Array.from({ length: 4 }, () => workspace()));
      const results = await Promise.allSettled([
        ...batch.map(item => forks().prepare(item)),
        copies.promote(next.id, { repositories: [], stoppedAt: new Date(clock) }),
        copies.markStale(org), copies.markExpiring(new Date(clock)), copies.retireUnavailable(),
      ]);
      expect(results.filter(r => r.status === "rejected").map(r => String((r as PromiseRejectedResult).reason))).toEqual([]);
      // Every fork that began holds its copy until cleanup may delete it.
      for (const item of batch) {
        const fork = await copies.forkOf(item.id);
        if (fork) expect(boat.machine(fork.sandboxId!)!.source).toBe(fork.copyId === ready.id ? ready.machineId : (await copies.get(fork.copyId))!.machineId);
      }
      await copies.markStale(org).then(() => pool.query("UPDATE cloud_v2_ready_copies SET stale=false WHERE state='ready'"));
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_ready_copies WHERE org_id=$1 AND state='ready'", [org])).rows[0].n).toBe(1);
  });

  it("recovers two forks of one ready copy made close together, one reply lost, each by its own key", async () => {
    await liveBase();
    await copyBuilder().tick();
    const copy = await row(1), first = await workspace(), second = await workspace();
    boat.loseNextReply("fork");
    await expect(forks().prepare(first)).rejects.toThrow();
    const made = await forks().prepare(second) as { sandboxId: string };
    const recovered = await forks().prepare(first) as { sandboxId: string };
    expect(recovered.sandboxId).not.toBe(made.sandboxId);
    expect(boat.machine(recovered.sandboxId)!.name).toBe(boat.machine(made.sandboxId)!.name);
    expect(boat.machine(made.sandboxId)!.name).toBe(`${boat.machine(copy.machineId!)!.name} fork`);
    expect((await copies.forkOf(first.id))?.sandboxId).toBe(recovered.sandboxId);
    expect((await copies.forkOf(second.id))?.sandboxId).toBe(made.sandboxId);
    expect(boat.calls.some(call => call.op === "findSandbox")).toBe(false);
    expect([...boat.machines.values()].filter(machine => machine.source === copy.machineId)).toHaveLength(2);
  });

  it("falls back to the direct clone, logged, and never waits for a first copy still building", async () => {
    const none = await forks().prepare(await workspace());
    expect(none).toBeNull();
    // A workspace from before projects never forks.
    expect(await forks().prepare(await workspace({ projectId: null }))).toBeNull();
    expect(warnings.some(line => line.includes("cloning directly"))).toBe(true);
    await liveBase();
    expect(await row(1)).toMatchObject({ state: "building" });
    expect(await forks().prepare(await workspace())).toBeNull();
    expect(boat.calls.some(call => call.op === "fork")).toBe(false);
    // The build goes on for the next ones.
    await copyBuilder().tick();
    expect(await copies.list(org, zeros)).toMatchObject([{ state: "ready" }]);
    expect(await forks().prepare(await workspace())).toHaveProperty("sandboxId");
  });

  it("takes the older good copy while a build of the changed setup runs", async () => {
    await liveBase();
    await copyBuilder().tick();
    await pool.query("UPDATE cloud_project_repositories SET setup='pnpm install --prod' WHERE project_id=$1", [zeros]);
    await copyBuilder().reconcile(org, zeros, "setup_changed");
    const running = (await copies.claim(new Date(clock)))!;
    expect(running).toMatchObject({ generation: 2, trigger: "setup_changed" });
    const { sandboxId } = await forks().prepare(await workspace()) as { sandboxId: string };
    expect(boat.machine(sandboxId)!.source).toBe((await row(1)).machineId);
  });

  describe("after 14 days without a new workspace", () => {
    /** A project with a good build, then a break in which the base changed and the build went stale. */
    async function afterBreak(level: "organization" | "personal" = "organization", days = 70) {
      await liveBase();
      const id = level === "organization" ? zeros
        : await project([{ repository: "withso/zeros", setup: "pnpm install" }], { name: "zeros", level, owner: member });
      if (level === "personal") await copyBuilder().queueFirst(org, id);
      while ((await copies.list(org)).some(copy => copy.state === "building")) await copyBuilder().tick();
      await forks().prepare(await workspace({ projectId: id, ...(level === "personal" ? { privateOwnerUserId: member } : {}) }));
      clock += days * DAY;
      await copyBuilder().tick();
      expect(await copies.list(org, id)).toMatchObject([{ state: "ready", stale: true }]);
      return id;
    }

    for (const level of ["organization", "personal"] as const)
      it(`starts the first workspace of ${level === "personal" ? "a personal" : "a shared"} project directly and builds again for the next ones`, async () => {
        const id = await afterBreak(level), mine = level === "personal" ? { privateOwnerUserId: member } : {};
        expect(await forks().prepare(await workspace({ projectId: id, ...mine }))).toBeNull();
        await copyBuilder().tick();
        expect(await copies.list(org, id)).toEqual(expect.arrayContaining([expect.objectContaining({ generation: 2, state: "ready", stale: false, trigger: "weekly_update" })]));
        const { sandboxId } = await forks().prepare(await workspace({ projectId: id, ...mine })) as { sandboxId: string };
        expect(boat.machine(sandboxId)!.source).toBe((await row(2, id)).machineId);
      });

    it("counts from the last new workspace, not from the last weekly build", async () => {
      await liveBase();
      await copyBuilder().tick();
      await forks().prepare(await workspace());
      const start = clock, generations = async () => (await copies.list(org, zeros)).length;
      for (let day = 1; day <= 30; day++) {
        clock = start + day * DAY;
        await copyBuilder().tick();
        // The database's own clock stands still here; a build is as old as its start.
        await pool.query("UPDATE cloud_v2_ready_copies SET created_at=started_at WHERE started_at IS NOT NULL");
        expect({ day, generations: await generations() }).toEqual({ day, generations: day < 7 ? 1 : 2 });
      }
      expect(await copies.list(org, zeros)).toEqual(expect.arrayContaining([expect.objectContaining({ generation: 2, state: "ready", stale: true })]));
    });

    it("keeps the last use when a build replaces the older one, also of a workspace made while it ran", async () => {
      await liveBase();
      await copyBuilder().tick();
      clock += 8 * DAY;
      await copyBuilder().maintain();
      expect(await copies.claim(new Date(clock))).toMatchObject({ generation: 2 });
      const used = clock;
      expect(await forks().prepare(await workspace())).toHaveProperty("sandboxId");
      await pool.query("UPDATE cloud_v2_ready_copies SET started_at=NULL WHERE project_id=$1 AND state='building'", [zeros]);
      clock += 60_000;
      await copyBuilder().tick();
      expect(await row(2)).toMatchObject({ state: "ready", lastForkedAt: new Date(used) });
    });

    it("gives one build for ten creates at once, and that one waits for a free start", async () => {
      await afterBreak();
      const allow = vi.fn(async () => false);
      boat.freeStarts = { allow };
      const made = await Promise.all(Array.from({ length: 10 }, () => workspace()));
      expect(await Promise.all(made.map(item => forks().prepare(item)))).toEqual(Array(10).fill(null));
      await Promise.all([copyBuilder().maintain(), copyBuilder().maintain()]);
      await copyBuilder().tick();
      expect(await row(2)).toMatchObject({ state: "building", refresh: true, startedAt: null });
      expect(allow).toHaveBeenCalled();
      // One more create while it is queued: nothing else, and it has not become urgent.
      expect(await forks().prepare(await workspace())).toBeNull();
      await copyBuilder().tick();
      expect(await copies.list(org, zeros)).toHaveLength(2);
      expect((await row(2)).startedAt).toBeNull();
      boat.freeStarts = { allow: async () => true };
      await copyBuilder().tick();
      expect(await row(2)).toMatchObject({ state: "ready" });
      expect((await copies.list(org, zeros)).filter(copy => copy.state !== "retired")).toHaveLength(1);
    });

    it("starts none while the retry times say no", async () => {
      await afterBreak();
      boat.script = (_machine, command) => command.includes("pnpm install") ? { exitCode: 1, stdout: "", timedOut: false } : undefined;
      for (let failed = 0; failed < 5; failed++) {
        expect(await forks().prepare(await workspace())).toBeNull();
        await copyBuilder().tick();
        expect(await row(failed + 2)).toMatchObject({ state: "failed" });
        // Another create right after it: not before its time.
        expect(await forks().prepare(await workspace())).toBeNull();
        await copyBuilder().tick();
        expect(await copies.list(org, zeros)).toHaveLength(failed + 2);
        clock += 9 * 60 * 60_000;
      }
      // Five in a row failed: none until somebody changes something or starts it by hand.
      clock += 20 * DAY;
      expect(await forks().prepare(await workspace())).toBeNull();
      await copyBuilder().tick();
      expect(await copies.list(org, zeros)).toHaveLength(6);
    });
  });

  it("never leaves a ready copy forkable past 13 days, and stops refreshing one without a new workspace for 14 days while keeping it", async () => {
    await liveBase();
    await copyBuilder().tick();
    boat.script = (_machine, command) => command.includes("pnpm install") ? { exitCode: 1, stdout: "", timedOut: false } : undefined;
    const start = clock;
    for (let day = 0; day <= 20; day++) {
      clock = start + day * DAY;
      await copyBuilder().tick();
      const { rows } = await pool.query(`SELECT id FROM cloud_v2_ready_copies WHERE state='ready' AND NOT stale
        AND stopped_at <= $1::timestamptz - interval '13 days'`, [new Date(clock)]);
      expect(rows).toEqual([]);
    }
    expect(await copies.forkable(org, zeros, new Date(clock))).toBeNull();

    // A shared project's healthy copy is kept, stale, and not rebuilt after 14 days without a new workspace.
    boat.script = null;
    await pool.query("DELETE FROM cloud_v2_ready_copies WHERE state<>'ready'");
    await pool.query("UPDATE cloud_v2_ready_copies SET stopped_at=$1, stale=false, last_forked_at=$2, created_at=$2",
      [new Date(clock), new Date(clock - 7 * DAY)]);
    clock += 7 * DAY;
    await copyBuilder().tick();
    expect(await copies.list(org)).toMatchObject([{ state: "ready" }]);
    await pool.query("UPDATE cloud_v2_ready_copies SET last_forked_at=$1", [new Date(clock - 14 * DAY + 60_000)]);
    await copyBuilder().maintain();
    expect(await copies.list(org)).toMatchObject([{ state: "ready" }, { state: "building" }]);
  });

  it("refreshes every copy after a new Cloud Computer build, within the deployment's start limits", async () => {
    await liveBase();
    await copyBuilder().tick();
    await copyBuilder().baseActivated(org, "runtime");
    expect((await row(1)).stale).toBe(false);
    await copyBuilder().baseActivated(org, "manual");
    expect((await row(1)).stale).toBe(true);
    expect(await copies.forkable(org, zeros, new Date(clock))).toBeNull();
    // Many queued refreshes: at most 12 start a minute and 60 an hour; a first copy is never held back.
    const base = (await copies.base(org))!;
    for (let index = 0; index < 70; index++)
      await copies.request({ organizationId: org, projectId: await project([{ repository: `withso/r${index}` }]), createdBy: admin,
        computerBuildId: base.buildId, builtFromBase: `snapshot:${base.snapshot}`, refresh: true });
    const started = async () => { let count = 0; while (await copies.claim(new Date(clock))) count++; return count; };
    expect(await started()).toBe(READY_COPY_REFRESH_STARTS.perMinute);
    let total = READY_COPY_REFRESH_STARTS.perMinute;
    for (let minute = 1; minute < 10; minute++) { clock += 61_000; total += await started(); }
    expect(total).toBe(READY_COPY_REFRESH_STARTS.perHour);
    const first = await project([{ repository: "withso/first" }]);
    await copies.request({ organizationId: org, projectId: first, createdBy: admin, computerBuildId: base.buildId, builtFromBase: `snapshot:${base.snapshot}` });
    expect((await copies.claim(new Date(clock)))?.projectId).toBe(first);
  });

  it("hands build secrets to setup on standard input only, and leaves none on the stopped copy", async () => {
    const keys = { keys: { 1: randomBytes(32).toString("base64url") }, currentKeyVersion: 1 };
    const secrets = new CloudV2ReadyCopySecrets(pool, keys), value = "npm_fixture_secret_4f1c";
    expect(await secrets.save(org, zeros, admin, { NPM_TOKEN: value })).toEqual(["NPM_TOKEN"]);
    expect(JSON.stringify((await pool.query("SELECT * FROM cloud_v2_ready_copy_secrets")).rows)).not.toContain(value);
    await expect(secrets.save(org, zeros, admin, { PATH: "x" })).rejects.toThrow();
    await liveBase();
    // A setup that echoes the secret: its detached job log lands on the disk.
    boat.script = (machine, command, input) => {
      if (!command.includes("pnpm install")) return undefined;
      expect(input).toContain(`NPM_TOKEN=${Buffer.from(value).toString("base64")}`);
      boat.write(machine.id, "/tmp/zeros-job-fixture.log", `installing with ${value}`);
      return { exitCode: 0, stdout: `installing with ${value}`, timedOut: false };
    };
    await copyBuilder({ secrets: (organizationId, projectId) => secrets.open(organizationId, projectId) }).tick();
    const copy = await row(1), machine = boat.machine(copy.machineId!)!;
    expect(copy.state).toBe("ready");
    expect(machine.state).toBe("archived");
    expect(JSON.stringify(machine.env)).not.toContain(value);
    expect([...machine.files.values()].some(content => content.includes(value))).toBe(false);
    const encoded = Buffer.from(value).toString("base64");
    expect(boat.commands.some(command => command.command.includes(value) || command.command.includes(encoded))).toBe(false);
    expect(JSON.stringify(boat.calls)).not.toContain(value);
    expect(warnings.join("\n")).not.toContain(value);
    expect(JSON.stringify(await copies.list(org))).not.toContain(value);
  });

  it("never makes a copy ready that a setup left a build secret on", async () => {
    const keys = { keys: { 1: randomBytes(32).toString("base64url") }, currentKeyVersion: 1 };
    const secrets = new CloudV2ReadyCopySecrets(pool, keys), value = "npm_fixture_secret_9a2e";
    await secrets.save(org, zeros, admin, { NPM_TOKEN: value });
    await liveBase();
    boat.script = (machine, command) => {
      if (!command.includes("pnpm install")) return undefined;
      boat.write(machine.id, "/home/user/zeros/zeros/.npmrc", `//registry.npmjs.org/:_authToken=${value}`);
      return { exitCode: 0, stdout: "", timedOut: false };
    };
    await copyBuilder({ secrets: (organizationId, projectId) => secrets.open(organizationId, projectId) }).tick();
    const copy = await row(1);
    expect(copy).toMatchObject({ state: "failed", failureReason: "ready_copy_secret_left", failureDetail: "/home/user/zeros/zeros/.npmrc",
      failureRepository: "withso/zeros", failureStep: "secret_search" });
    expect(boat.machine(copy.machineId!)!.state).toBe("deleted");
    expect(await copies.forkable(org, zeros, new Date(clock))).toBeNull();
    expect(await copies.failures(org)).toEqual([expect.objectContaining({ projectId: zeros, project: "zeros", repository: "withso/zeros",
      step: "secret_search", reason: "ready_copy_secret_left", detail: "/home/user/zeros/zeros/.npmrc" })]);
  });

  it.each([
    ["outside the home", "/etc/profile.d/npm.sh", (value: string) => `export NPM_TOKEN=${value}`, "/etc/profile.d/npm.sh"],
    ["in a file named after the secret", (value: string) => `/root/.cache/${value}`, (value: string) => value, "/root/.cache/… (a name there contains a build secret)"],
  ] as const)("finds a build secret left %s and records only where, never the value", async (_case, path, content, detail) => {
    const keys = { keys: { 1: randomBytes(32).toString("base64url") }, currentKeyVersion: 1 };
    const secrets = new CloudV2ReadyCopySecrets(pool, keys), value = "npm_fixture_secret_b7d4";
    await secrets.save(org, zeros, admin, { NPM_TOKEN: value });
    await liveBase();
    boat.script = (machine, command) => {
      if (!command.includes("pnpm install")) return undefined;
      boat.write(machine.id, typeof path === "string" ? path : path(value), content(value));
      return { exitCode: 0, stdout: "", timedOut: false };
    };
    await copyBuilder({ secrets: (organizationId, projectId) => secrets.open(organizationId, projectId) }).tick();
    expect(await row(1)).toMatchObject({ state: "failed", failureReason: "ready_copy_secret_left", failureDetail: detail });
    expect(JSON.stringify(await copies.failures(org))).not.toContain(value);
    expect(JSON.stringify((await pool.query("SELECT * FROM cloud_v2_ready_copies")).rows)).not.toContain(value);
  });

  it("fails a copy whose secret search did not finish", async () => {
    const keys = { keys: { 1: randomBytes(32).toString("base64url") }, currentKeyVersion: 1 };
    const secrets = new CloudV2ReadyCopySecrets(pool, keys);
    await secrets.save(org, zeros, admin, { NPM_TOKEN: "npm_fixture_secret_c3e9" });
    await liveBase();
    boat.script = (_machine, command) => command.includes("grep -lsIF") ? { exitCode: 0, stdout: "zeros-search-status=124,0\n", timedOut: false } : undefined;
    await copyBuilder({ secrets: (organizationId, projectId) => secrets.open(organizationId, projectId) }).tick();
    expect(await row(1)).toMatchObject({ state: "failed", failureReason: "ready_copy_secret_search_incomplete", failureDetail: null });
  });

  it("retires the copy of a removed project, and of a personal project whose member left", async () => {
    await liveBase();
    const mine = await project([{ repository: "withso/notes" }], { level: "personal", owner: member });
    await copyBuilder().queueFirst(org, mine);
    await copyBuilder().tick();
    await copyBuilder().tick();
    const copy = await row(1), personal = await row(1, mine);
    expect([copy.state, personal.state]).toEqual(["ready", "ready"]);
    await new CloudProjects(pool).remove(org, admin, zeros);
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, member]);
    await copyBuilder().tick();
    expect(await row(1)).toMatchObject({ state: "retired" });
    expect(await row(1, mine)).toMatchObject({ state: "retired" });
    expect(boat.machine(copy.machineId!)!.state).toBe("deleted");
    expect(boat.machine(personal.machineId!)!.state).toBe("deleted");
  });

  it("forgets what a setup printed with its project, and the rest with the organization once no machine is left", async () => {
    await liveBase();
    await copyBuilder().tick();
    boat.script = (_machine, command) => command.includes("make") ? { exitCode: 2, stdout: "setup said this", timedOut: false } : undefined;
    const broken = await project([{ repository: "withso/broken", setup: "make broken" }]);
    await copyBuilder().queueFirst(org, broken);
    await copyBuilder().tick();
    const printed = async () => (await pool.query<{ failure_repository: string | null; setup_output: string | null }>(
      "SELECT failure_repository, setup_output FROM cloud_v2_ready_copies WHERE project_id=$1", [broken])).rows;
    expect(await printed()).toEqual([{ failure_repository: "withso/broken", setup_output: "setup said this" }]);
    await new CloudProjects(pool).remove(org, admin, broken);
    await copyBuilder().tick();
    expect(await printed()).toEqual([{ failure_repository: null, setup_output: null }]);

    const store = new CloudV2Store(pool), id = randomUUID(), base = (await copies.base(org))!;
    await store.createWorkspace({ id, organizationId: org, creatorUserId: admin, name: "zeros", repository: "withso/zeros",
      branch: "zeros/w", baseBranch: "main", computerBuildId: base.buildId, projectId: zeros, ...one("withso/zeros", "zeros/w") });
    const copy = (await copies.list(org)).find(entry => entry.state === "ready")!;
    await pool.query("INSERT INTO cloud_v2_ready_copy_forks(workspace_id,org_id,copy_id,fork_key,completed_at) VALUES($1,$2,$3,$4,now())", [id, org, copy.id, `fork-${id}`]);
    await withSystemTx(pool, tx => scheduleCloudDeletion(tx, { organizationId: org }));
    await pool.query("DELETE FROM cloud_v2_workspaces WHERE org_id=$1", [org]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    const left = async () => (await pool.query("SELECT 1 FROM cloud_v2_ready_copies WHERE org_id=$1", [org])).rowCount;
    const refuses = boat.delete.bind(boat);
    boat.delete = async () => { throw new Error("unreachable"); };
    await copyBuilder().tick();
    // A row whose machine still stands is the only way back to it.
    expect(await left()).toBe(1);
    boat.delete = refuses;
    await copyBuilder().tick();
    expect(boat.machine(copy.machineId!)!.state).toBe("deleted");
    expect(await left()).toBe(0);
  });

  it("removes build secrets with the organization and with their project, and copies when cloud access ends", async () => {
    const keys = { keys: { 1: randomBytes(32).toString("base64url") }, currentKeyVersion: 1 };
    const secrets = new CloudV2ReadyCopySecrets(pool, keys);
    const other = await project([{ repository: "withso/other" }]);
    const secretRows = async () => (await pool.query("SELECT project_id FROM cloud_v2_ready_copy_secrets WHERE org_id=$1 ORDER BY project_id", [org])).rows;
    await liveBase();
    await secrets.save(org, zeros, admin, { NPM_TOKEN: "fixture-value-1" });
    await secrets.save(org, other, admin, { NPM_TOKEN: "fixture-value-2" });
    // An envelope moved to another project never opens.
    await pool.query("UPDATE cloud_v2_ready_copy_secrets SET envelope=(SELECT envelope FROM cloud_v2_ready_copy_secrets WHERE project_id=$1) WHERE project_id=$2", [zeros, other]);
    await expect(secrets.open(org, other)).rejects.toThrow();
    // Removing a project removes its secrets with it.
    await new CloudProjects(pool).remove(org, admin, other);
    expect(await secretRows()).toEqual([{ project_id: zeros }]);
    await copyBuilder().tick();
    const copy = (await copies.list(org)).find(row => row.state === "ready")!;
    // Losing cloud access retires the copy; cleanup deletes its machine.
    await pool.query("UPDATE organizations SET cloud_workspaces_allowed=false WHERE id=$1", [org]);
    await copyBuilder().tick();
    expect((await copies.get(copy.id))!.state).toBe("retired");
    expect(boat.machine(copy.machineId!)!.state).toBe("deleted");
    await pool.query("UPDATE organizations SET cloud_workspaces_allowed=true WHERE id=$1", [org]);
    await withSystemTx(pool, tx => scheduleCloudDeletion(tx, { organizationId: org }));
    expect(await secretRows()).toEqual([]);
  });

  it("starts organizations without an install script from the shared base, and gives one its own base once it adds a script", async () => {
    const computers = computersWith({ readyCopies: true, sharedBaseSnapshot: "zeros-base-1" });
    boat.snapshots.set("zeros-base-1", new Map());
    const shared = await liveBase(computers);
    expect(boat.calls.filter(call => call.op === "snapshotExists").map(call => call.args[0])).toEqual(["zeros-base-1"]);
    expect(boat.calls.filter(call => call.op === "create")).toEqual([]);
    const build = (await pool.query("SELECT base_shared, snapshot_id FROM cloud_v2_computer_builds WHERE id=$1", [shared.id])).rows[0];
    expect(build).toEqual({ base_shared: true, snapshot_id: `zeros-base-1@${shared.id}` });
    const store = new CloudV2Store(pool), id = randomUUID();
    await store.createWorkspace({ id, organizationId: org, creatorUserId: admin, name: "zeros", repository: "withso/zeros",
      branch: "zeros/w", baseBranch: "main", computerBuildId: shared.id, projectId: zeros, ...one("withso/zeros", "zeros/w") });
    expect(await store.workspaceImage(id)).toEqual({ from: "zeros-base-1", prune: [], checkout: false });
    await copyBuilder().tick();
    expect(boat.calls.find(call => call.op === "create")!.args[0]).toMatchObject({ from: "zeros-base-1" });

    const revision = (await computers.overview(org)).recipeRevision;
    await computers.saveInstallScript(org, admin, "sudo -n apt-get install -y jq", revision);
    await computers.buildConfigured(org, admin, revision + 1);
    await new CloudV2ComputerBuilder({ computers, compute: boat, channel: "alpha", runtime, cloneToken: async () => "synthetic-clone-token" }).tick();
    expect((await pool.query("SELECT base_shared FROM cloud_v2_computer_builds WHERE org_id=$1 ORDER BY version", [org])).rows)
      .toEqual([{ base_shared: true }, { base_shared: false }]);
    expect(boat.calls.filter(call => call.op === "deleteSnapshot").map(call => call.args[0])).not.toContain("zeros-base-1");
  });

  it("fails a shared-base build with a plain line when Boat lacks the snapshot, and never leaves an organization on a base that is gone", async () => {
    const computers = computersWith({ readyCopies: true, sharedBaseSnapshot: "zeros-base-1" });
    const builds = async () => (await pool.query("SELECT id, state, error_code FROM cloud_v2_computer_builds WHERE org_id=$1 ORDER BY version", [org])).rows;
    const missing = await liveBase(computers);
    expect((await builds())[0]).toMatchObject({ state: "failed", error_code: "computer_shared_base_missing" });
    expect(await computers.log(org, missing.id)).toContain("Zeros's shared base is not available right now, so nothing changed.");
    expect((await computers.overview(org)).activeBuildId).toBeNull();
    expect(await copies.base(org)).toBeNull();
    expect(boat.calls.filter(call => call.op === "create")).toEqual([]);
    // Live on it, then it goes: the next build fails and the organization no longer points at it.
    boat.snapshots.set("zeros-base-1", new Map());
    const live = await liveBase(computers);
    expect((await computers.overview(org)).activeBuildId).toBe(live.id);
    boat.snapshots.delete("zeros-base-1");
    await liveBase(computers);
    expect((await builds()).map(build => build.error_code)).toEqual(["computer_shared_base_missing", null, "computer_shared_base_missing"]);
    expect((await computers.overview(org)).activeBuildId).toBeNull();
    expect(await copies.base(org)).toBeNull();
    const store = new CloudV2Store(pool);
    expect(await store.activeComputer(org)).toBeNull();
  });

  it("keeps an organization on its current Cloud Computer until its next build, with creates and released reads unchanged", async () => {
    await liveBase(computersWith({}), copyBuilder(), RECIPE);
    const store = new CloudV2Store(pool);
    const before = { installed: await store.installedRepositories(org), active: await store.activeComputer(org) };
    const builder = copyBuilder();
    await builder.baseActivated(org, "manual");
    await builder.queueFirst(org, zeros);
    await builder.tick();
    expect(await copies.list(org)).toEqual([]);
    expect(await forks().prepare(await workspace())).toBeNull();
    expect(before.active).not.toHaveProperty("baseOnly");
    expect(await store.installedRepositories(org)).toEqual(before.installed);
    const overview = await computersWith().overview(org);
    expect(overview.activeBuildId).toBe(before.active!.buildId);
  });

  it("clones an organization project through the organization's connection, never an admin's own login", async () => {
    const cloneToken = vi.fn(async () => "synthetic-admin-token"), sharedCloneToken = vi.fn(async () => "synthetic-installation-token");
    await liveBase();
    await copyBuilder({ cloneToken, sharedCloneToken }).tick();
    expect(sharedCloneToken).toHaveBeenCalledWith(org, { repository: "withso/zeros", repositoryId: repositoryId("withso/zeros") });
    expect(cloneToken).not.toHaveBeenCalled();
    expect(await row(1)).toMatchObject({ state: "ready" });
  });

  it("clones a copy as the base creator without saving a credential, and fetches a fork's branch as its own creator", async () => {
    const cloneToken = vi.fn(async () => "synthetic-base-token");
    await liveBase();
    await copyBuilder({ cloneToken }).tick();
    expect(cloneToken).toHaveBeenCalledWith(org, admin, expect.objectContaining({ repository: "withso/zeros" }));
    const copy = await row(1);
    const clone = boat.commands.find(command => command.machineId === copy.machineId && command.command.includes(" clone "))!;
    expect(clone.command).not.toMatch(/synthetic-base-token|credential\.helper|insteadOf|x-access-token/);
    expect(clone.command).toContain("--config-env=http.extraHeader=ZEROS_GITHUB_AUTH_HEADER");
    expect(clone.input).toContain(Buffer.from("x-access-token:synthetic-base-token").toString("base64"));
    const creator = await workspace(), githubToken = vi.fn(async () => ({ token: "synthetic-creator-token" }));
    const forked = await new CloudV2ReadyCopyForks({ copies, compute: boat, now: () => clock, githubToken }).prepare(creator) as { sandboxId: string };
    expect(await new CloudV2ReadyCopyForks({ copies, compute: boat, now: () => clock, githubToken }).fetchBase(creator, forked.sandboxId)).toBe(true);
    expect(githubToken).toHaveBeenCalledWith(creator);
    const fetch = boat.commands.find(command => command.machineId === forked.sandboxId && command.command.includes(" fetch "))!;
    expect(fetch.command).not.toContain("synthetic-creator-token");
    expect(fetch.input).toContain(Buffer.from("x-access-token:synthetic-creator-token").toString("base64"));
    expect(fetch.input).not.toContain(Buffer.from("x-access-token:synthetic-base-token").toString("base64"));
  });

  it("builds a personal project's copy as its member, forks it only for that member, and stops with the setting", async () => {
    await liveBase();
    const levels = new CloudRepositoryLevels(pool);
    const other = randomUUID();
    await pool.query("INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'U')", [other, `u-${other}@example.test`]);
    await grantTestPro(pool, other);
    await pool.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member')", [org, other]);
    const mine = await project([{ repository: "withso/notes" }], { level: "personal", owner: member, name: "notes" });
    const cloneToken = vi.fn(async () => "synthetic-member-token");
    await copyBuilder({ cloneToken }).reconcile(org, mine, "project_created");
    // One build a tick: the organization project's first copy, then this one.
    await copyBuilder({ cloneToken }).tick();
    await copyBuilder({ cloneToken }).tick();
    expect(cloneToken).toHaveBeenCalledWith(org, member, { repository: "withso/notes", repositoryId: repositoryId("withso/notes") });
    const copy = (await copies.list(org, mine))[0]!;
    expect(copy).toMatchObject({ state: "ready", trigger: "project_created" });
    // Not the admin's page, not another member's status.
    expect(await copies.failures(org)).toEqual([]);
    expect([...(await copies.status(org, other)).keys()]).not.toContain(mine);
    expect([...(await copies.status(org, admin)).keys()]).not.toContain(mine);
    expect((await copies.status(org, member)).get(mine)).toBe("ready");

    const store = new CloudV2Store(pool), base = (await copies.base(org))!, id = randomUUID();
    const created = await store.createWorkspace({ id, organizationId: org, creatorUserId: member, name: "notes", repository: "withso/notes",
      branch: "zeros/n", baseBranch: "main", computerBuildId: base.buildId, projectId: mine, ...one("withso/notes", "zeros/n") });
    expect(created).toMatchObject({ privateOwnerUserId: member, projectId: mine });
    await expect(store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: other, name: "notes", repository: "withso/notes",
      branch: "zeros/o", baseBranch: "main", computerBuildId: base.buildId, projectId: mine, ...one("withso/notes", "zeros/o") })).rejects.toMatchObject({ code: "project_unavailable" });
    const forked = await forks().prepare({ id, organizationId: org, repository: "withso/notes", baseBranch: "main", createdAt: created.createdAt,
      boatSandboxId: null, projectId: mine, privateOwnerUserId: member }) as { sandboxId: string };
    expect(boat.machine(forked.sandboxId)!.source).toBe(copy.machineId);
    // Another member's workspace never reaches the personal copy, even asked directly.
    const theirs = await workspace({ repository: "withso/notes", projectId: mine }, other);
    await expect(copies.beginFork(theirs.id, org, copy.id, new Date(clock))).rejects.toMatchObject({ code: "ready_copy_project_mismatch" });
    // Nor does a workspace of another project.
    const elsewhere = await workspace();
    await expect(copies.beginFork(elsewhere.id, org, copy.id, new Date(clock))).rejects.toMatchObject({ code: "ready_copy_project_mismatch" });

    // Forbidden for one member: no refresh, no create; the copy and its workspace stay.
    await levels.setPersonalAllowed(org, admin, false);
    clock += 8 * DAY;
    await copyBuilder({ cloneToken }).maintain();
    expect(await copies.list(org, mine)).toHaveLength(1);
    await expect(store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: member, name: "notes", repository: "withso/notes",
      branch: "zeros/m", baseBranch: "main", computerBuildId: base.buildId, projectId: mine, ...one("withso/notes", "zeros/m") })).rejects.toMatchObject({ code: "project_unavailable" });
    // Allowed again but unforked for 14 days: no longer refreshed either.
    await levels.setPersonalAllowed(org, admin, true);
    await pool.query("UPDATE cloud_v2_ready_copies SET last_forked_at=$2 WHERE id=$1", [copy.id, new Date(clock - 15 * DAY)]);
    await copyBuilder({ cloneToken }).maintain();
    expect(await copies.list(org, mine)).toHaveLength(1);
    await pool.query("UPDATE cloud_v2_ready_copies SET last_forked_at=$2 WHERE id=$1", [copy.id, new Date(clock - DAY)]);
    await copyBuilder({ cloneToken }).maintain();
    expect(await copies.list(org, mine)).toMatchObject([{ state: "ready" }, { state: "building", refresh: true, createdBy: member }]);
  });

  it("clones every repository of a project in full, runs each setup in its own folder in order, and names the repository and step that failed", async () => {
    const both = await project([{ repository: "withso/api", setup: "make api" }, { repository: "withso/web", setup: "make web" }], { name: "both" });
    await liveBase();
    await pool.query("DELETE FROM cloud_v2_ready_copies WHERE project_id=$1", [zeros]);
    await copyBuilder().tick();
    const copy = await row(1, both), own = boat.commands.filter(command => command.machineId === copy.machineId).map(command => command.command);
    expect(copy).toMatchObject({ state: "ready", result: [expect.objectContaining({ repository: "withso/api", branch: "main" }),
      expect.objectContaining({ repository: "withso/web", branch: "main" })] });
    const at = (needle: string) => own.findIndex(command => command.includes(needle));
    const clones = own.filter(command => command.includes(" clone "));
    expect(clones).toHaveLength(2);
    for (const clone of clones) expect(clone).not.toMatch(/--depth|--filter|--single-branch/);
    // Every clone first, then each setup in position order, each in its own folder, then the scrub.
    expect(at("/home/user/both/api")).toBeLessThan(at("/home/user/both/web"));
    expect(Math.max(...clones.map(clone => own.indexOf(clone)))).toBeLessThan(at("make api"));
    expect(at("make api")).toBeLessThan(at("make web"));
    expect(own.find(command => command.includes("make web"))).toContain("/home/user/both/web");
    expect(at("make web")).toBeLessThan(at("rm -rf /tmp/zeros-command-input-*"));
    // The second repository's setup fails: the line says which and where.
    boat.script = (_machine, command) => command.includes("make web") ? { exitCode: 2, stdout: "web failed", timedOut: false } : undefined;
    await copyBuilder().buildNow(org, both, admin);
    await copyBuilder().tick();
    expect(await row(2, both)).toMatchObject({ state: "failed", failureReason: "ready_copy_setup_failed", failureRepository: "withso/web",
      failureStep: "setup", setupOutput: "web failed" });
    // A clone that fails names its repository too.
    boat.script = (_machine, command) => command.includes(" clone ") && command.includes("withso/api") ? { exitCode: 128, stdout: "", timedOut: false } : undefined;
    await pool.query("UPDATE cloud_v2_ready_copies SET created_at=created_at - interval '1 hour' WHERE trigger='manual'");
    await copyBuilder().buildNow(org, both, admin);
    await copyBuilder().tick();
    expect(await row(3, both)).toMatchObject({ state: "failed", failureReason: "ready_copy_clone_failed", failureRepository: "withso/api", failureStep: "clone" });
    expect(await row(1, both)).toMatchObject({ state: "ready" });
  });

  it("runs a repository's setup script file where it has no command, and builds again only for a project with such a file", async () => {
    const repositories = [{ repository: "withso/api", setup: "make api" }, { repository: "withso/web", setup: null }];
    const plain = await project(repositories, { name: "plain" }), script = await project(repositories, { name: "script" }), both = await project(repositories, { name: "both" });
    await liveBase();
    await pool.query("DELETE FROM cloud_v2_ready_copies WHERE project_id=$1", [zeros]);
    for (let count = 0; count < 3; count++) await copyBuilder().tick();
    // What these projects were built from before a build knew of script files.
    const before = (setups: (string | null)[]) => createHash("sha256").update(JSON.stringify(["project", liveBuild, "organization", null,
      repositories.map((entry, index) => [repositoryId(entry.repository), null, setups[index]]), null])).digest("hex");
    const liveBuild = (await copies.base(org))!.buildId;
    for (const id of [plain, script, both]) expect(await row(1, id)).toMatchObject({ state: "ready", inputs: before(["make api", null]) });
    await pool.query("UPDATE cloud_project_repositories SET setup_script='setup/web.sh' WHERE project_id=$1 AND position=1", [script]);
    await pool.query("UPDATE cloud_project_repositories SET setup_script='setup/api.sh' WHERE project_id=$1 AND position=0", [both]);
    for (const id of [plain, both]) {
      await copyBuilder().reconcile(org, id, "setup_changed");
      expect(await copies.inputs(org, id)).toBe(before(["make api", null]));
      expect(await copies.list(org, id)).toHaveLength(1);
    }
    boat.script = (_machine, command) => command.includes("setup/web.sh") ? { exitCode: 2, stdout: "web failed", timedOut: false } : undefined;
    await copyBuilder().reconcile(org, script, "setup_changed");
    await copyBuilder().tick();
    expect(await row(2, script)).toMatchObject({ state: "failed", failureReason: "ready_copy_setup_failed", failureRepository: "withso/web", failureStep: "setup", setupOutput: "web failed" });
    boat.script = null;
    await copyBuilder().buildNow(org, script, admin);
    await copyBuilder().tick();
    const copy = await row(3, script), own = boat.commands.filter(command => command.machineId === copy.machineId).map(command => command.command);
    expect(copy).toMatchObject({ state: "ready" });
    const at = (needle: string) => own.findIndex(command => command.includes(needle));
    expect(at("make api")).toBeGreaterThan(-1);
    expect(at("make api")).toBeLessThan(at("setup/web.sh"));
    expect(own[at("setup/web.sh")]).toContain("/home/user/script/web");
    expect(own[at("setup/web.sh")]).toContain("c".repeat(40));
    // With both, the command is what a build runs, as the project page says.
    await pool.query("UPDATE cloud_v2_ready_copies SET created_at=created_at - interval '1 hour' WHERE trigger='manual'");
    await copyBuilder().buildNow(org, both, admin);
    await copyBuilder().tick();
    const second = await row(2, both), theirs = boat.commands.filter(command => command.machineId === second.machineId).map(command => command.command);
    expect(second).toMatchObject({ state: "ready" });
    expect(theirs.some(command => command.includes("make api"))).toBe(true);
    expect(theirs.some(command => command.includes("setup/api.sh"))).toBe(false);
  });

  it("backs a failing copy off from 1 hour doubling to a day, stops after the limit, and starts over when something changes", async () => {
    await liveBase();
    boat.script = (_machine, command) => command.includes("pnpm install") ? { exitCode: 1, stdout: "", timedOut: false } : undefined;
    await copyBuilder().tick();
    const generations = async () => (await copies.list(org, zeros)).length;
    const state = async () => copies.retryState(zeros, await copies.inputs(org, zeros), new Date(clock));
    for (let failures = 1; failures < READY_COPY_RETRY_LIMIT; failures++) {
      const retry = await state();
      const wait = Math.min(60 * 60_000 * 2 ** (failures - 1), DAY);
      expect(retry).toMatchObject({ failures, allowed: false });
      expect(retry.nextAt!.getTime() - (await row(failures)).finishedAt!.getTime()).toBe(wait);
      clock = retry.nextAt!.getTime() - 60_000;
      await copyBuilder().tick();
      expect(await generations()).toBe(failures);
      clock = retry.nextAt!.getTime() + 1;
      await copyBuilder().tick();
      expect(await generations()).toBe(failures + 1);
    }
    expect(await state()).toMatchObject({ failures: READY_COPY_RETRY_LIMIT, nextAt: null, allowed: false });
    clock += 7 * DAY;
    await copyBuilder().tick();
    expect(await generations()).toBe(READY_COPY_RETRY_LIMIT);
    // Build secrets changed: the inputs differ, so it is retried at once.
    const keys = { keys: { 1: randomBytes(32).toString("base64url") }, currentKeyVersion: 1 };
    await new CloudV2ReadyCopySecrets(pool, keys).save(org, zeros, admin, { NPM_TOKEN: "npm_fixture_secret_retry" });
    await copyBuilder().tick();
    expect(await generations()).toBe(READY_COPY_RETRY_LIMIT + 1);
    // Retry now restarts the count: its failure waits 1 hour again.
    await copyBuilder().retryNow(org, zeros);
    await copyBuilder().tick();
    expect((await copies.list(org, zeros)).at(-1)).toMatchObject({ state: "failed", manualRetry: true });
    expect(await state()).toMatchObject({ failures: 1 });
    // A new Cloud Computer base starts it over too.
    await liveBase();
    expect((await copies.list(org, zeros)).at(-1)).toMatchObject({ state: "building" });
  });

  it("tries a failed update again by itself while an older build still serves, as often and as late as the page says", async () => {
    await liveBase();
    await copyBuilder().tick();
    const serving = await row(1);
    await pool.query("UPDATE cloud_project_repositories SET setup='pnpm install && pnpm build' WHERE project_id=$1", [zeros]);
    boat.script = (_machine, command) => command.includes("pnpm build") ? { exitCode: 1, stdout: "", timedOut: false } : undefined;
    await copyBuilder().reconcile(org, zeros, "setup_changed");
    await copyBuilder().tick();
    expect(await row(2)).toMatchObject({ state: "failed", trigger: "setup_changed" });
    const generations = async () => (await copies.list(org, zeros)).length;
    const state = async () => copies.retryState(zeros, await copies.inputs(org, zeros), new Date(clock));
    for (let failures = 1; failures < READY_COPY_RETRY_LIMIT; failures++) {
      const { nextAt } = await state();
      clock = nextAt!.getTime() - 60_000;
      await copyBuilder().tick();
      expect(await generations()).toBe(failures + 1);
      clock = nextAt!.getTime() + 1;
      // A sweep that only asks first whether anything is due finds it too.
      await copyBuilder().tick({ ifDue: true });
      expect(await row(failures + 2)).toMatchObject({ state: "failed", trigger: "retry", refresh: true, builtFromBase: `copy:${serving.id}` });
      expect(await copies.forkable(org, zeros, new Date(clock))).toMatchObject({ id: serving.id });
    }
    // Then it stops, and says so; nothing is due for it any more.
    expect(await state()).toMatchObject({ failures: READY_COPY_RETRY_LIMIT, nextAt: null });
    clock += 2 * DAY;
    expect(await copies.anyDue(new Date(clock))).toBe(false);
    // Retry now starts the count over: its own failure is tried again after an hour, also by itself.
    await copyBuilder().retryNow(org, zeros);
    await copyBuilder().tick();
    clock += 61 * 60_000;
    boat.script = null;
    await copyBuilder().tick({ ifDue: true });
    expect((await copies.list(org, zeros)).at(-1)).toMatchObject({ state: "ready", trigger: "retry" });
    expect(await row(1)).toMatchObject({ state: "retired" });
  });

  it("tries a failed update of an unused project again too, but only when a start is free: nobody waits on it", async () => {
    await liveBase();
    await copyBuilder().tick();
    await pool.query("UPDATE cloud_v2_ready_copies SET created_at=$2, last_forked_at=NULL WHERE project_id=$1", [zeros, new Date(clock - 90 * DAY)]);
    boat.script = (_machine, command) => command.includes("pnpm install") ? { exitCode: 1, stdout: "", timedOut: false } : undefined;
    await copyBuilder().buildNow(org, zeros, admin);
    await copyBuilder().tick();
    clock += 61 * 60_000;
    boat.script = null;
    let free = false;
    boat.freeStarts = { allow: async () => free };
    await copyBuilder().tick();
    expect(await row(3)).toMatchObject({ state: "building", trigger: "retry", startedAt: null });
    free = true;
    await copyBuilder().tick();
    expect(await row(3)).toMatchObject({ state: "ready" });
  });

  it("tries a failed update from the base when the older build is of other repositories", async () => {
    await liveBase();
    await copyBuilder().tick();
    await pool.query(`INSERT INTO cloud_project_repositories (project_id, position, repository, repository_id) VALUES ($1,1,'withso/web',$2)`, [zeros, repositoryId("withso/web")]);
    boat.script = (_machine, command) => command.includes("withso/web") && command.includes(" clone ") ? { exitCode: 1, stdout: "", timedOut: false } : undefined;
    await copyBuilder().reconcile(org, zeros, "repositories_changed");
    await copyBuilder().tick();
    clock += 61 * 60_000;
    await copyBuilder().maintain();
    expect(await row(3)).toMatchObject({ state: "building", trigger: "retry", builtFromBase: expect.stringMatching(/^snapshot:/) });
  });

  it("keeps a failed or unverifiable copy from members: no wait, no tray line, nothing in their lists", async () => {
    await liveBase();
    boat.script = (_machine, command) => command.includes("pnpm install") ? { exitCode: 1, stdout: "", timedOut: false } : undefined;
    await copyBuilder().tick();
    expect(await row(1)).toMatchObject({ state: "failed" });
    // Every create takes the direct clone at once, and none queues another build within the backoff.
    for (let create = 0; create < 3; create++) expect(await forks().prepare(await workspace())).toBeNull();
    expect(await copies.list(org, zeros)).toHaveLength(1);
    // Create's list says nothing is getting ready (no tray line), and members never see the cause.
    expect((await copies.status(org, member)).get(zeros)).toBeNull();
    const summaries = await copies.failureSummaries(org, new Date(clock));
    expect(summaries).toEqual([expect.objectContaining({ projectId: zeros, repository: "withso/zeros", step: "setup", reason: "ready_copy_setup_failed", failures: 1 })]);
    // Nor does one wait while the next try is building.
    clock += 61 * 60_000;
    await copyBuilder().maintain();
    expect(await row(2)).toMatchObject({ state: "building" });
    expect(await forks().prepare(await workspace())).toBeNull();
  });

  describe("submodules (C4)", () => {
    const COMMIT = "c".repeat(40), LIB = "a".repeat(40), VENDOR = "e".repeat(40);
    /** GitHub contents for the project's repository at the clone's commit, and a submodule repository at its gitlink. */
    /** With `vendor`, the project also vendors oss/vendor: a repository of an account with no Zeros App installation,
     * public (anyone can read it) or turned private. Only a public repository answers a token that isn't its own. */
    function github(fail = false, vendor?: "public" | "private") {
      const requests: { token: string; path: string }[] = [];
      const modules = "[submodule \"lib\"]\n\tpath = lib\n\turl = https://github.com/acme/lib\n[submodule \"secret\"]\n\tpath = secret\n\turl = git@github.com:acme/secret.git\n"
        + (vendor ? "[submodule \"vendor\"]\n\tpath = vendor\n\turl = https://github.com/oss/vendor.git\n" : "");
      const files: Record<string, Record<string, { type: string; [key: string]: unknown }>> = {
        [`${repositoryId("withso/zeros")}:${COMMIT}`]: {
          ".gitmodules": { type: "file", encoding: "base64", size: modules.length, content: Buffer.from(modules).toString("base64") },
          "lib": { type: "submodule", sha: LIB, path: "lib" }, "secret": { type: "submodule", sha: "b".repeat(40), path: "secret" },
          ...(vendor ? { "vendor": { type: "submodule", sha: VENDOR, path: "vendor" } } : {}) },
        [`501:${LIB}`]: {}, [`900:${VENDOR}`]: {},
      };
      const githubHttp = (token: string) => ({ async json<T>(path: string, schema: import("zod").ZodType<T>): Promise<T> {
        requests.push({ token, path });
        if (fail) throw new HttpError(503, "github_unavailable", "GitHub could not be reached.");
        if (path === "/repos/oss/vendor" && vendor) return schema.parse({ id: 900, full_name: "oss/vendor", private: vendor === "private" });
        if (path.startsWith("/repos/")) throw new HttpError(404, "not_found", "Not found");
        const match = /^\/repositories\/(\d+)\/contents\/(.+)\?ref=([0-9a-f]+)$/.exec(path)!;
        const found = files[`${match[1]}:${match[3]}`]?.[decodeURIComponent(match[2]!)];
        if (!found) throw new HttpError(404, "not_found", "Not found");
        return schema.parse(found);
      } });
      const lookups: string[] = [];
      const submoduleRepository = async (_org: string, _project: unknown, repository: string) => {
        lookups.push(repository);
        return repository === "acme/lib" ? { repositoryId: "501", token: "synthetic-lib-token" } : null;
      };
      return { requests, lookups, deps: { githubHttp, submoduleRepository } };
    }
    const fetchSubmodulesOn = () => pool.query("UPDATE cloud_project_repositories SET fetch_submodules=true WHERE project_id=$1", [zeros]);
    /** acme/lib as a create writes it for a creator who can read it. */
    const readable = (commit: string) => ({ position: 0, path: "lib", status: "fetch" as const, repository: "acme/lib", repositoryId: "501", commit,
      gitDir: `modules/${submoduleGitDirName("lib")}` });

    it("forks a copy holding a submodule only for a creator shown at create to read it; anyone else's create clones directly", async () => {
      await fetchSubmodulesOn();
      await liveBase();
      await copyBuilder(github().deps).tick();
      const copy = await row(1);
      const forksOf = () => boat.calls.filter(call => call.op === "fork" && call.args[0] === copy.machineId).length;
      // The member who can't read acme/lib: their machine never descends from the copy.
      const outsider = await workspace();
      await withSystemTx(pool, tx => insertWorkspaceSubmodules(tx, outsider.id,
        [{ position: 0, path: "lib", status: "skipped", repository: "acme/lib", repositoryId: "501", reason: "no access" }]));
      expect(await forks().prepare(outsider)).toBeNull();
      // A workspace with no rows (created with the setting off, or before it) is no reader either.
      expect(await forks().prepare(await workspace())).toBeNull();
      expect(forksOf()).toBe(0);
      expect(warnings.filter(line => line.includes("submodule this workspace's creator can't read"))).toHaveLength(2);
      // A member who can read everything the copy holds still forks it.
      const reader = await workspace();
      await withSystemTx(pool, tx => insertWorkspaceSubmodules(tx, reader.id, [readable(LIB)]));
      expect(await forks().prepare(reader)).toMatchObject({ sandboxId: expect.any(String) });
      expect(forksOf()).toBe(1);
    });

    it("fetches each readable submodule before setup with its own token, names the rest, and every fork inherits them", async () => {
      await fetchSubmodulesOn();
      await liveBase();
      const gh = github();
      await copyBuilder(gh.deps).tick();
      const copy = await row(1);
      expect(copy.state).toBe("ready");
      expect(copy.result![0]!.submodules).toEqual([
        { path: "secret", repository: "acme/secret", fetched: false, reason: "no access" },
        { path: "lib", repository: "acme/lib", repositoryId: "501", commit: LIB, gitDir: `modules/${submoduleGitDirName("lib")}`, fetched: true }]);
      const own = boat.commands.filter(command => command.machineId === copy.machineId);
      const fetch = own.findIndex(command => command.command.includes("zeros-submodule-fetched"));
      expect(fetch).toBeGreaterThan(own.findIndex(command => command.command.includes(" clone ")));
      expect(fetch).toBeLessThan(own.findIndex(command => command.command.includes("pnpm install")));
      // Over HTTPS with the submodule's own token, though .gitmodules named it over SSH for the other.
      expect(own[fetch]!.command).toContain("https://github.com/acme/lib.git");
      expect(own[fetch]!.input).toBe(`Authorization: Basic ${Buffer.from("x-access-token:synthetic-lib-token").toString("base64")}\n`);
      expect(own.some(command => command.command.includes("acme/secret"))).toBe(false);
      // Levels read with each repository's own token: the project's from its clone, the submodule's from its lookup.
      // Each submodule's visibility is GitHub's answer to the clone token; private ones (unseen by it) go on to
      // the lookup as before.
      expect(gh.requests.map(request => [request.token, request.path.split("?")[0]])).toEqual([
        ["synthetic-clone-token", `/repositories/${repositoryId("withso/zeros")}/contents/.gitmodules`],
        ["synthetic-clone-token", `/repositories/${repositoryId("withso/zeros")}/contents/lib`],
        ["synthetic-clone-token", `/repositories/${repositoryId("withso/zeros")}/contents/secret`],
        ["synthetic-clone-token", "/repos/acme/lib"],
        ["synthetic-clone-token", "/repos/acme/secret"],
        ["synthetic-lib-token", "/repositories/501/contents/.gitmodules"]]);
      expect(boat.machine(copy.machineId!)!.files.get("/home/user/zeros/zeros/lib/.git")).toMatch(/^gitdir: \/home\/user\/zeros\/zeros\/\.git\/modules\/[0-9a-f]{64}$/);
      const reader = await workspace();
      await withSystemTx(pool, tx => insertWorkspaceSubmodules(tx, reader.id, [readable(LIB)]));
      const forked = await forks().prepare(reader) as { sandboxId: string };
      expect(boat.machine(forked.sandboxId)!.files.get("/home/user/zeros/zeros/lib/.git")).toBe(boat.machine(copy.machineId!)!.files.get("/home/user/zeros/zeros/lib/.git"));
      // A rebuild reads its levels from what is remembered.
      const before = gh.requests.length;
      // Turning it off then on again: the switch rebuilds as a setup change, named finer for the history.
      await pool.query("UPDATE cloud_project_repositories SET setup='pnpm install --frozen-lockfile' WHERE project_id=$1", [zeros]);
      await copyBuilder(gh.deps).reconcile(org, zeros, "submodules_changed");
      expect(await row(2)).toMatchObject({ trigger: "setup_changed", triggerDetail: "submodules_changed" });
      expect(readyCopyHistory([await row(2)], new Map())[0]).toMatchObject({ trigger: "setup_changed", triggerDetail: "submodules_changed" });
      // The history counts a copy's submodules; it never names one, so a member can't learn of a private one there.
      const history = readyCopyHistory([copy], new Map())[0]!;
      expect(history.repositories![0]).toMatchObject({ submoduleCounts: { fetched: 1, skipped: 1 } });
      expect(JSON.stringify(history)).not.toMatch(/acme\/secret|acme\/lib|no access/);
      await copyBuilder(gh.deps).tick();
      const rebuilt = await row(2);
      expect(rebuilt).toMatchObject({ state: "ready", builtFromBase: `copy:${copy.id}` });
      expect(boat.machine(rebuilt.machineId!)!.labels).toMatchObject({ "zeros-channel": "alpha", "zeros-kind": "ready-copy", "zeros-organization": org });
      // Forked from the previous copy, the submodule is already there and is kept at the planned commit.
      expect(rebuilt.result![0]!.submodules!.find(entry => entry.path === "lib")).toMatchObject({ fetched: true });
      // Remembered levels: no contents read. Visibility is GitHub's answer at each resolve, never remembered.
      expect(gh.requests.slice(before).map(request => request.path)).toEqual(["/repos/acme/lib", "/repos/acme/secret"]);
    });

    it("writes a create's submodules with the workspace, gives the worker its plan parents first, and names what it skipped", async () => {
      await liveBase();
      const base = (await copies.base(org))!;
      const id = randomUUID(), nested = `modules/${submoduleGitDirName("lib")}/modules/${submoduleGitDirName("inner")}`;
      await new CloudV2Store(pool).createWorkspace({ id, organizationId: org, creatorUserId: member, name: "zeros", repository: "withso/zeros", branch: "zeros/sub-1",
        baseBranch: "main", computerBuildId: base.buildId, projectId: zeros, ...one("withso/zeros", "zeros/sub-1"),
        submodules: [
          { position: 0, path: "lib/inner", status: "fetch", repository: "acme/inner", repositoryId: "503", commit: "d".repeat(40), gitDir: nested },
          readable(LIB),
          { position: 0, path: "secret", status: "skipped", repository: "acme/secret", reason: "no access" }] });
      await withSystemTx(pool, async tx => {
        const layout = await workerRepositories(tx, await new CloudV2Store(pool).get(id, member), { forked: false });
        expect(workerSubmodules(layout)).toEqual({ submodules: [
          { position: 0, path: "lib", repository: "acme/lib", commit: LIB, gitDir: `modules/${submoduleGitDirName("lib")}` },
          { position: 0, path: "lib/inner", repository: "acme/inner", commit: "d".repeat(40), gitDir: nested }] });
        // Only a planned submodule's repository is ever a token target, and never by another workspace.
        expect(await workspaceSubmoduleSource(tx, id, "Acme/Lib")).toEqual({ repository: "acme/lib", repositoryId: "501" });
        expect(await workspaceSubmoduleSource(tx, id, "acme/secret")).toBeNull();
      });
      // A row the schema can't hold fails the create with nothing written.
      await expect(new CloudV2Store(pool).createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: member, name: "zeros", repository: "withso/zeros",
        branch: "zeros/sub-2", baseBranch: "main", computerBuildId: base.buildId, projectId: zeros,
        ...one("withso/zeros", "zeros/sub-2"), submodules: [{ ...readable(LIB), gitDir: "../escape" }] })).rejects.toThrow();
      expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_workspaces WHERE branch='zeros/sub-2'")).rows[0].n).toBe(0);
    });

    it("fetches a public submodule of an account without the App at build with no token, and forks it for a member with no relation to its owner", async () => {
      await fetchSubmodulesOn();
      await liveBase();
      const gh = github(false, "public");
      await copyBuilder(gh.deps).tick();
      const copy = await row(1);
      expect(copy.state).toBe("ready");
      expect(copy.result![0]!.submodules!.find(entry => entry.path === "vendor")).toEqual({ path: "vendor", repository: "oss/vendor", repositoryId: "900",
        commit: VENDOR, gitDir: `modules/${submoduleGitDirName("vendor")}`, public: true, fetched: true });
      // Public from GitHub's own answer, read with the project's clone token: no installation lookup, no token for it.
      expect(gh.lookups).not.toContain("oss/vendor");
      expect(gh.requests.filter(request => request.path.includes("oss/vendor") || request.path.startsWith("/repositories/900/")).map(request => request.token))
        .toEqual(["synthetic-clone-token", "synthetic-clone-token"]);
      const own = boat.commands.filter(command => command.machineId === copy.machineId && command.command.includes("oss/vendor"));
      expect(own).toHaveLength(1);
      expect(own[0]!.input ?? "").toBe("");
      expect(own[0]!.command).not.toMatch(/extraHeader|ZEROS_GITHUB_AUTH_HEADER/);
      expect(boat.machine(copy.machineId!)!.files.get("/home/user/zeros/zeros/vendor/.git")).toMatch(/modules\/[0-9a-f]{64}$/);
      // A member who can read acme/lib, and has nothing to do with oss: their create checks oss/vendor's visibility
      // (with their own GitHub), never their access to it, and their machine descends from the copy.
      const asked: string[] = [];
      const rows = await resolveWorkspaceSubmodules({ position: 0, repository: "withso/zeros", repositoryId: repositoryId("withso/zeros"), baseCommit: COMMIT,
        fetchSubmodules: true, copy: { commit: COMMIT, submodules: copy.result![0]!.submodules! } }, {
        level: async () => { throw new Error("unmoved: no level read"); },
        resolve: async () => null,
        readable: async target => { asked.push(target.repository); if (target.repository !== "acme/lib") throw new HttpError(404, "not_found", "Not found"); },
        visibility: async target => target.repository === "oss/vendor" ? "public" : "private",
      });
      expect(asked).toEqual(["acme/lib"]);
      expect(rows.find(entry => entry.path === "vendor")).toMatchObject({ status: "fetch", repository: "oss/vendor", public: true });
      const member = await workspace();
      await withSystemTx(pool, tx => insertWorkspaceSubmodules(tx, member.id, rows));
      expect(await forks().prepare(member)).toMatchObject({ sandboxId: expect.any(String) });
      // Its plan reaches the worker as public; no token is ever minted for it.
      await withSystemTx(pool, async tx => {
        // The fixture's row has what workerRepositories reads: its project, checkout and repository.
        const layout = await workerRepositories(tx, member as unknown as import("./store.js").CloudV2Workspace, { forked: false });
        expect(workerSubmodules(layout).submodules!.find(entry => entry.path === "vendor")).toMatchObject({ repository: "oss/vendor", public: true });
        expect(await workspaceSubmoduleSource(tx, member.id, "oss/vendor")).toBeNull();
      });
    });

    it("never forks a copy whose fetched submodule has no repository id: nothing a create checked names it", async () => {
      const member = await workspace();
      await withSystemTx(pool, tx => insertWorkspaceSubmodules(tx, member.id, [readable(LIB)]));
      const result = (id?: string) => [{ repository: "withso/zeros", repositoryId: repositoryId("withso/zeros"), branch: "main", commit: COMMIT,
        submodules: [{ path: "lib", repository: "acme/lib", ...(id ? { repositoryId: id } : {}), commit: LIB, fetched: true }] }];
      expect(await copies.submodulesReadable(member.id, result("501"))).toBe(true);
      expect(await copies.submodulesReadable(member.id, result())).toBe(false);
      // Not fetched, it is on no disk: no reason to refuse.
      expect(await copies.submodulesReadable(member.id, [{ ...result()[0]!, submodules: [{ path: "lib", fetched: false, reason: "no access" }] }])).toBe(true);
    });

    it("keeps a submodule that was public and is now private to the access check: a member who can't read it never gets the copy", async () => {
      await fetchSubmodulesOn();
      await liveBase();
      await copyBuilder(github(false, "public").deps).tick();
      const copy = await row(1);
      const rows = await resolveWorkspaceSubmodules({ position: 0, repository: "withso/zeros", repositoryId: repositoryId("withso/zeros"), baseCommit: COMMIT,
        fetchSubmodules: true, copy: { commit: COMMIT, submodules: copy.result![0]!.submodules! } }, {
        level: async () => { throw new Error("unmoved: no level read"); }, resolve: async () => null,
        readable: async target => { if (target.repository !== "acme/lib") throw new HttpError(404, "not_found", "Not found"); },
        // Since the build, oss/vendor turned private.
        visibility: async () => "private",
      });
      expect(rows.find(entry => entry.path === "vendor")).toMatchObject({ status: "skipped", reason: "no access" });
      const member = await workspace();
      await withSystemTx(pool, tx => insertWorkspaceSubmodules(tx, member.id, rows));
      expect(await forks().prepare(member)).toBeNull();
      // And a build after the change treats it as any private repository: no installation, so it is skipped.
      const gh = github(false, "private");
      await copyBuilder(gh.deps).buildNow(org, zeros, admin);
      await copyBuilder(gh.deps).tick();
      expect((await row(2)).result![0]!.submodules!.find(entry => entry.path === "vendor")).toMatchObject({ fetched: false, reason: "no access" });
      expect(gh.lookups).toContain("oss/vendor");
    });

    it("makes no GitHub request and no lookup with the setting off", async () => {
      await liveBase();
      const gh = github();
      await copyBuilder(gh.deps).tick();
      expect((await row(1)).state).toBe("ready");
      expect((await row(1)).result![0]!.submodules).toBeUndefined();
      expect(gh.requests).toEqual([]);
      expect(gh.lookups).toEqual([]);
    });

    it("still builds when GitHub can't be read, and says so", async () => {
      await fetchSubmodulesOn();
      await liveBase();
      await copyBuilder(github(true).deps).tick();
      const copy = await row(1);
      expect(copy.state).toBe("ready");
      expect(copy.result![0]!.submodules).toEqual([{ path: ".gitmodules", fetched: false, reason: "GitHub could not be read" }]);
      expect(warnings).toContainEqual(expect.stringMatching(/could not read withso\/zeros's submodules/));
    });

    describe("the checkouts a backup covers (lifecycle checkouts and submoduleToken)", () => {
      const store = () => new CloudV2Store(pool);
      /** A workspace of the project withso/zeros + withso/web (or only withso/zeros), as a create lays it out. */
      async function made(submodules: Parameters<CloudV2Store["createWorkspace"]>[0]["submodules"] = [], several = true) {
        await liveBase();
        const base = (await copies.base(org))!, id = randomUUID(), branch = `zeros/b-${id.slice(0, 8)}`;
        const repositories = several ? [{ repository: "withso/zeros" }, { repository: "withso/web" }] : [{ repository: "withso/zeros" }];
        const app = await project(repositories, { name: `App ${id.slice(0, 8)}` });
        await store().createWorkspace({ id, organizationId: org, creatorUserId: member, name: "App", repository: "withso/zeros", branch,
          baseBranch: "main", computerBuildId: base.buildId, projectId: app, ...(several ? { folder: "app" } : {}), checkoutFolder: several ? "app/zeros" : "zeros/zeros",
          repositories: repositories.map(entry => ({ repository: entry.repository, repositoryId: repositoryId(entry.repository),
            folder: entry.repository.split("/")[1]!, branch, baseBranch: "main" })),
          ...(submodules?.length ? { submodules } : {}) });
        return id;
      }
      async function queries<T>(work: () => Promise<T>): Promise<{ result: T; count: number }> {
        const original = pg.Client.prototype.query;
        let count = 0;
        pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) { count++; return (original as (...a: unknown[]) => unknown).apply(this, args); } as never;
        try { return { result: await work(), count }; } finally { pg.Client.prototype.query = original; }
      }
      const inner = `modules/${submoduleGitDirName("lib")}/modules/${submoduleGitDirName("inner")}`;
      const vendor = { position: 1, path: "vendor", status: "fetch" as const, repository: "oss/vendor", repositoryId: "900", commit: VENDOR,
        gitDir: `modules/${submoduleGitDirName("vendor")}`, public: true as const };

      it("reads every repository after the first and each fetched submodule in one statement, parents first, as the worker fetches them", async () => {
        const id = await made([
          { position: 0, path: "lib/inner", status: "fetch", repository: "acme/inner", repositoryId: "503", commit: "d".repeat(40), gitDir: inner },
          readable(LIB), vendor,
          { position: 0, path: "secret", status: "skipped", repository: "acme/secret", reason: "no access" },
          { position: 1, path: "readonly", status: "readable", repositoryId: "504" }]);
        const lifecycle = (await store().lifecycleWorkspace(id))!;
        expect(lifecycle.submoduleFetches).toBe(3);
        expect((await store().claimPending(10, 60_000)).find(row => row.id === id)?.submoduleFetches).toBe(3);
        const { result, count } = await queries(() => lifecycleCheckouts(pool)(lifecycle));
        // The repositories exactly as otherRepositories reads them.
        expect(result.repositories).toEqual(await withSystemTx(pool, tx => otherRepositories(tx, lifecycle)));
        expect(result.submodules).toEqual([
          { position: 0, repository: "acme/lib", repositoryId: "501", checkoutFolder: "app/zeros/lib", repositoryFolder: "app/zeros", baseCommit: LIB,
            gitDir: `modules/${submoduleGitDirName("lib")}` },
          { position: 0, repository: "acme/inner", repositoryId: "503", checkoutFolder: "app/zeros/lib/inner", repositoryFolder: "app/zeros",
            baseCommit: "d".repeat(40), gitDir: inner },
          { position: 1, repository: "oss/vendor", repositoryId: "900", checkoutFolder: "app/web/vendor", repositoryFolder: "app/web", baseCommit: VENDOR,
            gitDir: `modules/${submoduleGitDirName("vendor")}`, public: true }]);
        // One transaction: its statement and the system context around it.
        expect(count).toBeLessThanOrEqual(4);
        const plan = await withSystemTx(pool, async tx => workerSubmodules(await workerRepositories(tx, await store().get(id, member), { forked: false })));
        expect(plan.submodules!.map(entry => [entry.position, entry.path])).toEqual(result.submodules.map(entry =>
          [entry.position, entry.checkoutFolder.slice(entry.repositoryFolder.length + 1)]));
      });

      it("keeps at most the 32 per repository the worker fetches", async () => {
        const id = await made(Array.from({ length: 33 }, (_, index) => ({ position: 0, path: `m${String(index).padStart(2, "0")}`, status: "fetch" as const,
          repository: `acme/m${index}`, repositoryId: String(600 + index), commit: LIB, gitDir: `modules/${submoduleGitDirName(`m${index}`)}` })));
        const listed = (await lifecycleCheckouts(pool)((await store().lifecycleWorkspace(id))!)).submodules;
        const plan = await withSystemTx(pool, async tx => workerSubmodules(await workerRepositories(tx, await store().get(id, member), { forked: false })));
        expect(listed.map(entry => entry.checkoutFolder)).toEqual(plan.submodules!.map(entry => `app/zeros/${entry.path}`));
        expect(listed).toHaveLength(32);
      });

      it("costs a workspace with one repository and no submodule, or none from before projects, no query at all", async () => {
        const one = (await store().lifecycleWorkspace(await made([], false)))!;
        // Counted, and zero: the only answer that skips the query.
        expect(one.submoduleFetches).toBe(0);
        expect(await queries(() => lifecycleCheckouts(pool)(one))).toEqual({ result: { repositories: [], submodules: [] }, count: 0 });
        const legacy = { ...one, projectId: undefined, checkoutFolder: undefined, folder: undefined };
        expect(await queries(() => lifecycleCheckouts(pool)(legacy))).toEqual({ result: { repositories: [], submodules: [] }, count: 0 });
        // One repository with a submodule: read, with its folder under that one checkout.
        const sub = (await store().lifecycleWorkspace(await made([readable(LIB)], false)))!;
        expect((await lifecycleCheckouts(pool)(sub)).submodules.map(entry => [entry.checkoutFolder, entry.repositoryFolder])).toEqual([["zeros/zeros/lib", "zeros/zeros"]]);
      });

      it("mints a submodule token only for a planned, non-public submodule, never for any other repository", async () => {
        const id = await made([readable(LIB), vendor, { position: 1, path: "readonly", status: "readable", repositoryId: "504", repository: "acme/readonly" },
          { position: 0, path: "secret", status: "skipped", repository: "acme/secret", reason: "no access" }]);
        const minted: unknown[] = [];
        const token = lifecycleSubmoduleToken(pool, async (_workspace: { id: string }, target) => { minted.push(target); return { token: "synthetic-sub", expiresAt: Date.now() + 3_600_000 }; });
        expect(await token({ id }, "Acme/Lib")).toMatchObject({ token: "synthetic-sub" });
        expect(minted).toEqual([{ repository: "acme/lib", repositoryId: "501" }]);
        for (const other of ["oss/vendor", "acme/readonly", "acme/secret", "withso/web", "withso/zeros", "acme/unknown"])
          await expect(token({ id }, other)).rejects.toMatchObject({ code: "github_repository_access_required" });
        expect(minted).toHaveLength(1);
        // Another workspace's submodule is never this one's.
        await expect(token({ id: randomUUID() }, "acme/lib")).rejects.toMatchObject({ code: "github_repository_access_required" });
      });
    });
  });

  describe("the ignored-file baseline (retention's stop probe)", () => {
    const BASELINE = "/home/user/.local/share/zeros/retention-baseline/";
    const baselines = (machineId: string) => [...boat.machine(machineId)!.files].filter(([path]) => path.startsWith(BASELINE)).sort();

    it("is recorded once, after the last setup and before the scrub, at the fork's paths; every fork inherits it", async () => {
      await liveBase();
      await copyBuilder().tick();
      const copy = await row(1);
      expect(copy.state).toBe("ready");
      const own = boat.commands.filter(command => command.machineId === copy.machineId).map(command => command.command);
      const recorded = own.flatMap((command, index) => command.includes("zeros-baseline recorded") ? [index] : []);
      expect(recorded).toHaveLength(1);
      expect(own[recorded[0]!]).toBe(readyCopyBaselineCommand({ name: "zeros", repositories: [{ repository: "withso/zeros" }] }));
      expect(own[recorded[0]!]).toContain(`/home/user/${readyCopyLayout({ name: "zeros", repositories: [{ repository: "withso/zeros" }] })[0]}`);
      expect(recorded[0]).toBeGreaterThan(own.findLastIndex(command => command.includes("pnpm install")));
      expect(recorded[0]).toBeLessThan(own.findIndex(command => command.includes("rm -rf /tmp/zeros-command-input-*")));
      // The scrub keeps it, so the stopped disk holds it, and a workspace's fork has it.
      expect(baselines(copy.machineId!)).toHaveLength(1);
      const forked = await forks().prepare(await workspace()) as { sandboxId: string };
      expect(baselines(forked.sandboxId)).toEqual(baselines(copy.machineId!));
    });

    it("never fails the build when it cannot be recorded: the probe's default covers a missing baseline", async () => {
      await liveBase();
      boat.script = (_machine, command) => command.includes("zeros-baseline recorded") ? { exitCode: 1, stdout: "", timedOut: false } : undefined;
      await copyBuilder().tick();
      const copy = await row(1);
      expect(copy.state).toBe("ready");
      expect(baselines(copy.machineId!)).toEqual([]);
      expect(warnings).toContainEqual(expect.stringMatching(/recorded no ignored-file baseline \(exit 1\)/));
    });

    it("records afresh on every build: a rebuild forked from the previous copy drops that copy's baseline; the base never holds one", async () => {
      const computers = computersWith(), projects = new CloudProjects(pool);
      await liveBase(computers);
      await copyBuilder().tick();
      const first = await row(1);
      // A new build machine from the base starts without one: the base never held a project.
      expect(baselines(first.machineId!)).toHaveLength(1);
      expect([...(boat.snapshots.values())].every(files => [...files.keys()].every(path => !path.startsWith(BASELINE)))).toBe(true);
      // A saved setup forks the previous copy: its baseline comes with the disk and is not replaced.
      await projects.update(org, admin, zeros, { repositories: [{ repository: "withso/zeros", repositoryId: repositoryId("withso/zeros"),
        setup: "pnpm install --frozen-lockfile" }] });
      await copyBuilder().reconcile(org, zeros, "setup_changed");
      await copyBuilder().tick();
      const second = await row(2);
      expect(second).toMatchObject({ state: "ready", builtFromBase: `copy:${first.id}` });
      const [[firstPath, firstEntry]] = baselines(first.machineId!), recorded = baselines(second.machineId!);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]![0]).toBe(firstPath);
      expect(recorded[0]![1]).not.toBe(firstEntry);
    });
  });

  it("stores why each generation ran, and rebuilds one project's copy when its setup, repositories or secrets are saved", async () => {
    const computers = computersWith(), projects = new CloudProjects(pool);
    await liveBase(computers);
    await copyBuilder().tick();
    expect(await row(1)).toMatchObject({ state: "ready", trigger: "computer_build" });
    // A saved setup rebuilds this project's copy alone, with no Cloud Computer build.
    const builds = (await pool.query("SELECT count(*)::int AS n FROM cloud_v2_computer_builds WHERE org_id=$1", [org])).rows[0].n;
    const saved = await projects.update(org, admin, zeros, { repositories: [{ repository: "withso/zeros", repositoryId: repositoryId("withso/zeros"),
      setup: "pnpm install --frozen-lockfile" }] });
    expect(saved.change).toBe("setup_changed");
    await copyBuilder().reconcile(org, zeros, "setup_changed");
    await copyBuilder().reconcile(org, zeros, "setup_changed");
    expect(await copies.list(org, zeros)).toHaveLength(2);
    await copyBuilder().tick();
    expect(await row(2)).toMatchObject({ state: "ready", trigger: "setup_changed", builtFromBase: `copy:${(await row(1)).id}` });
    const second = (await row(2)).machineId;
    expect(boat.commands.filter(command => command.machineId === second).some(command => command.command.includes("pnpm install --frozen-lockfile"))).toBe(true);
    expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_computer_builds WHERE org_id=$1", [org])).rows[0].n).toBe(builds);
    const keys = { keys: { 1: randomBytes(32).toString("base64url") }, currentKeyVersion: 1 };
    await new CloudV2ReadyCopySecrets(pool, keys).save(org, zeros, admin, { NPM_TOKEN: "npm_fixture_secret_hist" });
    await copyBuilder().reconcile(org, zeros, "secrets_changed");
    expect(await row(3)).toMatchObject({ trigger: "secrets_changed" });
    await copyBuilder().tick();
    // Another repository: the copy is rebuilt from the base, never forked from one without it.
    const added = await projects.update(org, admin, zeros, { repositories: [{ repository: "withso/zeros", repositoryId: repositoryId("withso/zeros"),
      setup: "pnpm install --frozen-lockfile" }, { repository: "withso/docs", repositoryId: repositoryId("withso/docs") }] });
    expect(added.change).toBe("repositories_changed");
    await copyBuilder().reconcile(org, zeros, "repositories_changed");
    expect(await row(4)).toMatchObject({ trigger: "repositories_changed", builtFromBase: expect.stringMatching(/^snapshot:/) });
    await copyBuilder().tick();
    clock += 7 * DAY + 60_000;
    await copyBuilder().maintain();
    expect(await row(5)).toMatchObject({ trigger: "weekly_update" });
    await copyBuilder().tick();
    // A new Cloud Computer base: every copy is rebuilt from it.
    await liveBase(computers);
    await copyBuilder().maintain();
    expect(await row(6)).toMatchObject({ trigger: "computer_build" });
    // A project created later gets its own first copy.
    const later = await project([{ repository: "withso/later" }]);
    await copyBuilder().reconcile(org, later, "project_created");
    expect(await row(1, later)).toMatchObject({ trigger: "project_created" });
  });

  it("keeps a failed setup's last output with every build secret redacted, and none for a build that passed", async () => {
    const keys = { keys: { 1: randomBytes(32).toString("base64url") }, currentKeyVersion: 1 };
    const secrets = new CloudV2ReadyCopySecrets(pool, keys), value = "s3cr3t/value+with=chars";
    await secrets.save(org, zeros, admin, { NPM_TOKEN: value });
    await liveBase();
    const echo = `installing\nraw ${value}\nb64 ${Buffer.from(value).toString("base64")}\nb64url ${Buffer.from(value).toString("base64url")}\nurl ${encodeURIComponent(value)}\nnpm ERR! failed\n`;
    boat.script = (_machine, command) => command.includes("pnpm install") ? { exitCode: 1, stdout: "x".repeat(40_000) + echo, timedOut: false } : undefined;
    await copyBuilder({ secrets: (organizationId, projectId) => secrets.open(organizationId, projectId) }).tick();
    const failed = await row(1);
    expect(failed.setupOutput).toContain("npm ERR! failed");
    expect(Buffer.byteLength(failed.setupOutput!)).toBeLessThanOrEqual(16 * 1024);
    for (const form of [value, Buffer.from(value).toString("base64"), Buffer.from(value).toString("base64url"), encodeURIComponent(value)])
      expect(failed.setupOutput).not.toContain(form);
    expect(failed.setupOutput!.match(/\[redacted\]/g)).toHaveLength(4);
    boat.script = null;
    await copyBuilder({ secrets: (organizationId, projectId) => secrets.open(organizationId, projectId) }).retryNow(org, zeros, admin);
    await copyBuilder({ secrets: (organizationId, projectId) => secrets.open(organizationId, projectId) }).tick();
    expect(await row(2)).toMatchObject({ state: "ready", setupOutput: null, trigger: "manual", triggeredBy: admin });
  });

  it("keeps the detail of the latest 20 generations, coalesces Build now with a running build, and limits it", async () => {
    await liveBase();
    await copyBuilder().tick();
    const builder = copyBuilder();
    const first = await builder.buildNow(org, zeros, admin);
    expect(await builder.buildNow(org, zeros, member)).toMatchObject({ id: first!.id });
    await builder.tick();
    await expect(builder.buildNow(org, zeros, admin)).rejects.toMatchObject({ code: "ready_copy_build_limited" });
    clock += 11 * 60_000;
    await pool.query("UPDATE cloud_v2_ready_copies SET created_at=$1 WHERE trigger='manual'", [new Date(clock - 11 * 60_000)]);
    expect(await builder.buildNow(org, zeros, admin)).toMatchObject({ trigger: "manual" });
    await builder.tick();
    // Older generations keep their result but lose their detail; their machines are cleaned as before.
    for (let generation = 0; generation < READY_COPY_HISTORY_LIMIT + 2; generation++)
      await pool.query(`INSERT INTO cloud_v2_ready_copies (id, org_id, project_id, generation, state, idempotency_key, failure_reason, failure_detail, setup_output, finished_at)
        VALUES ($1,$2,$3,$4,'failed',$5,'ready_copy_setup_failed','/home/user/x','output',now())`,
        [randomUUID(), org, zeros, 100 + generation, `fixture-${generation}`]);
    await copies.fail((await copies.request({ organizationId: org, projectId: zeros, createdBy: admin,
      computerBuildId: (await copies.base(org))!.buildId, builtFromBase: "snapshot:x" })).id, "ready_copy_setup_failed", new Date(clock));
    const kept = (await pool.query(`SELECT count(*)::int AS n FROM cloud_v2_ready_copies WHERE org_id=$1 AND detail_pruned_at IS NULL`, [org])).rows[0].n;
    expect(kept).toBe(READY_COPY_HISTORY_LIMIT);
    expect((await pool.query(`SELECT count(*)::int AS n FROM cloud_v2_ready_copies WHERE org_id=$1 AND detail_pruned_at IS NOT NULL
      AND (setup_output IS NOT NULL OR failure_detail IS NOT NULL)`, [org])).rows[0].n).toBe(0);
    expect(await copies.history(org, zeros)).toHaveLength(READY_COPY_HISTORY_LIMIT);
  });

  it("never stamps a workspace's activity when a copy is built or forked", async () => {
    await liveBase();
    await copyBuilder().tick();
    const store = new CloudV2Store(pool), id = randomUUID();
    const base = (await copies.base(org))!;
    await store.createWorkspace({ id, organizationId: org, creatorUserId: member, name: "zeros", repository: "withso/zeros",
      branch: "zeros/w", baseBranch: "main", computerBuildId: base.buildId, projectId: zeros, ...one("withso/zeros", "zeros/w") });
    const fetchBase = vi.fn(async () => true);
    const readyCopies = { prepare: (w: Parameters<CloudV2ReadyCopyForks["prepare"]>[0]) => forks().prepare(w), fetchBase,
      verify: (w: Parameters<CloudV2ReadyCopyForks["verify"]>[0], sandboxId: string) => forks().verify(w, sandboxId) };
    await new CloudV2Lifecycle({ store, compute: boat, readyCopies, runtime,
      publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()],
      sealPortToken: () => ({ encrypted: true }), stopWorker: async () => true, bootEnv: () => ({}),
      sandboxName: () => `zeros-fixture-${id}`, sleep: async () => {}, now: () => clock,
    }).tick();
    const workspaceRow = (await pool.query("SELECT boat_sandbox_id, active_at FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0];
    expect(workspaceRow.active_at).toBeNull();
    expect(boat.machine(workspaceRow.boat_sandbox_id)!.source).toBe((await row(1)).machineId);
    expect(boat.calls.filter(call => call.op === "create")).toHaveLength(2);
    expect(fetchBase).toHaveBeenCalledOnce();
    expect((await row(1)).lastForkedAt?.getTime()).toBe(clock);
    // Reading the fork's checkouts back costs a create one command and no wait: no read of the machine at all.
    const forked = workspaceRow.boat_sandbox_id;
    expect(boat.commands.filter(command => command.machineId === forked && command.command.includes("zeros-checkouts-read"))).toHaveLength(1);
    expect(boat.calls.filter(call => call.op === "inspect" && call.args[0] === forked)).toEqual([]);
  });

  it.each([true, false])("keeps the correct setup configuration on a clean replacement (empty copy: %s)", async empty => {
    await liveBase();
    if (empty) {
      boat.script = (machine, command) => {
        if (!command.includes(" clone ")) return;
        machine.files.set("/home/user/zeros/zeros/.git/HEAD", "unborn");
        return { exitCode: 0, stdout: "zeros-build-branch=main\n", timedOut: false };
      };
    }
    await copyBuilder().tick();
    const copy = await row(1);
    expect(copy).toMatchObject({ state: "ready", result: [{ commit: empty ? null : "c".repeat(40) }] });
    const store = new CloudV2Store(pool);
    const made = await workspace();
    const lost = boat.stopped("lost-workspace", {});
    boat.machine(lost)!.state = "deleted";
    await pool.query(`UPDATE cloud_v2_workspaces SET state='starting', boat_sandbox_id=$2,
      backup_probe='clean', backup_probe_generation=stop_generation WHERE id=$1`, [made.id, lost]);

    const prepareRepository = vi.fn(async () => {});
    await new CloudV2Lifecycle({
      store, compute: boat, readyCopies: forks(), runtime, prepareRepository, retention: true,
      restoreSource: readyCopyRestoreSource(copies, () => new Date(clock)),
      checkpoints: {
        storage: { uploadUrl: vi.fn(), downloadUrl: vi.fn(), size: vi.fn(), delete: vi.fn(), prune: vi.fn() },
        seal: vi.fn(), open: vi.fn(),
      },
      publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()],
      sealPortToken: () => ({ encrypted: true }), stopWorker: async () => true, bootEnv: () => ({}),
      sandboxName: () => `zeros-fixture-${made.id}`, sleep: async () => {}, now: () => clock, logger,
    }).tick();

    const current = await store.get(made.id, member);
    expect(current.state).toBe("starting");
    expect(current.boatSandboxId).not.toBe(lost);
    expect(await copies.forkOf(made.id)).toBeNull();
    const forked = await copies.isForkSandbox(current);
    const config = await withSystemTx(pool, tx => workerRepositories(tx, current, { forked }));
    expect(config.firstSetup).toEqual(empty ? { setup: "pnpm install" } : {});
    expect(forked).toBe(true);
    expect(boat.machine(current.boatSandboxId!)!.source).toBe(copy.machineId);
    expect(prepareRepository).not.toHaveBeenCalled();
  });

  it("keeps built packages and configures setup only for unborn repositories on mixed ready-copy recovery", async () => {
    const repositories = [
      { repository: "withso/api", setup: "make api" },
      { repository: "withso/web", setup: "make web" },
      { repository: "withso/docs", setup: "make docs" },
    ];
    const app = await project(repositories, { name: "app" });
    await liveBase();
    await pool.query("DELETE FROM cloud_v2_ready_copies WHERE project_id=$1", [zeros]);
    const installed = "/home/user/app/web/node_modules/fixture-private-package";
    const keys = { keys: { 1: randomBytes(32).toString("base64url") }, currentKeyVersion: 1 };
    const secrets = new CloudV2ReadyCopySecrets(pool, keys), value = "fixture-secret-only-for-ready-copy";
    await secrets.save(org, app, admin, { NPM_TOKEN: value });
    boat.script = (machine, command, input) => {
      if (command.includes("make web")) {
        expect(input).toContain(`NPM_TOKEN=${Buffer.from(value).toString("base64")}`);
        boat.write(machine.id, installed, "installed");
        return { exitCode: 0, stdout: "", timedOut: false };
      }
      if (!command.includes(" clone ")) return;
      const empty = ["api", "docs"].find(name => command.includes(`https://github.com/withso/${name}.git`));
      if (!empty) return;
      machine.files.set(`/home/user/app/${empty}/.git/HEAD`, "unborn");
      return { exitCode: 0, stdout: "zeros-build-branch=main\n", timedOut: false };
    };
    await copyBuilder({ secrets: (orgId, projectId) => secrets.open(orgId, projectId) }).tick();
    const copy = await row(1, app);
    expect(copy).toMatchObject({ state: "ready", result: [{ commit: null }, { commit: "c".repeat(40) }, { commit: null }] });
    expect(boat.machine(copy.machineId!)!.files.has(installed)).toBe(true);
    const store = new CloudV2Store(pool), base = (await copies.base(org))!, branch = "zeros/empty-fork";
    const made = await store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: member, name: "app",
      repository: "withso/api", branch, baseBranch: "main", computerBuildId: base.buildId, projectId: app,
      checkoutFolder: "app/api", folder: "app", repositories: repositories.map(({ repository }) => ({
        repository, repositoryId: repositoryId(repository), folder: repository.split("/")[1]!, branch, baseBranch: "main",
      })) });
    const lost = boat.stopped("lost-workspace", {});
    boat.machine(lost)!.state = "deleted";
    await pool.query(`UPDATE cloud_v2_workspaces SET state='starting', boat_sandbox_id=$2,
      backup_probe='clean', backup_probe_generation=stop_generation WHERE id=$1`, [made.id, lost]);
    const prepareRepository = vi.fn(async () => {});
    await new CloudV2Lifecycle({
      store, compute: boat, readyCopies: forks(), runtime, prepareRepository, retention: true,
      restoreSource: readyCopyRestoreSource(copies, () => new Date(clock)),
      repositories: async () => repositories.slice(1).map(({ repository }) => ({
        repository, checkoutFolder: `app/${repository.split("/")[1]}`, baseBranch: "main",
      })),
      checkpoints: { storage: { uploadUrl: vi.fn(), downloadUrl: vi.fn(), size: vi.fn(), delete: vi.fn(), prune: vi.fn() },
        seal: vi.fn(), open: vi.fn() },
      publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()],
      sealPortToken: () => ({ encrypted: true }), stopWorker: async () => true, bootEnv: () => ({}),
      sandboxName: () => `zeros-fixture-${made.id}`, sleep: async () => {}, now: () => clock, logger,
    }).tick();
    const current = await store.get(made.id, member);
    expect(current.state).toBe("starting");
    expect(current.boatSandboxId).not.toBe(lost);
    expect(await copies.forkOf(made.id)).toBeNull();
    const forked = await copies.isForkSandbox(current);
    const config = await withSystemTx(pool, tx => workerRepositories(tx, current, { forked }));
    const replacement = boat.machine(current.boatSandboxId!)!;
    expect({
      forked, source: replacement.source, clones: prepareRepository.mock.calls.length,
      installed: replacement.files.get(installed),
      setup: config.repositories?.map(repo => repo.setup ?? null),
    }).toEqual({
      forked: true, source: copy.machineId, clones: 0, installed: "installed",
      setup: ["make api", null, "make docs"],
    });
    expect(config.firstSetup).toEqual({ setup: "make api" });
    expect(replacement.env).not.toHaveProperty("NPM_TOKEN");
    expect(JSON.stringify(config)).not.toContain(value);
    const { rows: [provenance] } = await pool.query(`
      SELECT ready_copy_restore_sandbox_id, ready_copy_restore_empty_repository_ids
      FROM cloud_v2_workspaces WHERE id=$1`, [made.id]);
    expect(provenance).toEqual({
      ready_copy_restore_sandbox_id: current.boatSandboxId,
      ready_copy_restore_empty_repository_ids: [repositoryId("withso/api"), repositoryId("withso/docs")],
    });
  });

  it("keeps a removed project's workspaces working, private ones private, with nothing left on project_id", async () => {
    await liveBase();
    const mine = await project([{ repository: "withso/notes" }], { level: "personal", owner: member, name: "notes" });
    await copyBuilder().reconcile(org, mine, "project_created");
    await copyBuilder().tick();
    await copyBuilder().tick();
    const store = new CloudV2Store(pool), base = (await copies.base(org))!, projects = new CloudProjects(pool);
    const make = (projectId: string, repository: string, branch = `zeros/${randomUUID().slice(0, 8)}`) => store.createWorkspace({ id: randomUUID(),
      organizationId: org, creatorUserId: member, name: "w", repository, branch, baseBranch: "main", computerBuildId: base.buildId, projectId,
      ...one(repository, branch) });
    const shared = await make(zeros, "withso/zeros"), personal = await make(mine, "withso/notes");
    // Both forked their project's copy; a third is still waiting to be made.
    for (const made of [shared, personal]) expect(await forks().prepare({ ...made, boatSandboxId: null })).toHaveProperty("sandboxId");
    const waiting = await make(zeros, "withso/zeros");
    const images = { shared: await store.workspaceImage(shared.id), personal: await store.workspaceImage(personal.id) };
    const sandboxes = [(await copies.forkOf(shared.id))!.sandboxId!, (await copies.forkOf(personal.id))!.sandboxId!];
    const readyBuild = (await row(1)).machineId!;
    const stageCheckpoint = (id: string, sandboxId: string) => pool.query(`UPDATE cloud_v2_workspaces
      SET state='starting', boat_sandbox_id=$2, backup_probe='clean', backup_probe_generation=stop_generation,
        checkpoint_object=$3, checkpoint_key='{}', checkpoint_sha256=repeat('a',64), checkpoint_bytes=1,
        checkpoint_saved_at=clock_timestamp(), checkpoint_stop_generation=stop_generation
      WHERE id=$1`, [id, sandboxId, `cloud-v2/checkpoints/${id}/${randomUUID()}.zck`]);
    const restoring = await make(zeros, "withso/zeros");
    const original = await forks().prepare({ ...restoring, boatSandboxId: null });
    if (!original || !("sandboxId" in original)) throw new Error("Expected a ready-build fork for the restore fixture");
    await stageCheckpoint(restoring.id, original.sandboxId);
    const restoreSource = readyCopyRestoreSource(copies, () => new Date(clock));
    const selectedFork = await restoreSource(restoring);
    expect(selectedFork?.machineId).toBe(readyBuild);
    const journaledAttempt = randomUUID();
    expect(await store.beginRestore(restoring.id, original.sandboxId, {
      attempt: journaledAttempt, name: "fixture-restore", env: {}, fork: selectedFork!.machineId,
    })).toMatchObject({ create: { fork: readyBuild } });

    await projects.remove(org, admin, zeros);
    await projects.remove(org, member, mine);
    // Nothing points at the removed projects; the personal workspace stays its member's.
    expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_workspaces WHERE project_id = ANY($1::uuid[])", [[zeros, mine]])).rows[0].n).toBe(0);
    expect(await store.get(personal.id, member)).toMatchObject({ privateOwnerUserId: member });
    expect(await store.get(personal.id, member)).not.toHaveProperty("projectId");
    await expect(store.get(personal.id, admin)).rejects.toMatchObject({ status: 404 });
    // They keep working: the same machines and states, and a restore starts from the
    // same Cloud Computer base and clones, needing neither the project nor its copy.
    expect((await pool.query("SELECT state FROM cloud_v2_workspaces WHERE id = ANY($1::uuid[]) ORDER BY state", [[shared.id, personal.id]])).rows)
      .toEqual([{ state: "creating" }, { state: "creating" }]);
    expect({ shared: await store.workspaceImage(shared.id), personal: await store.workspaceImage(personal.id) }).toEqual(images);
    for (const sandbox of sandboxes) expect(boat.machine(sandbox)!.state).toBe("running");
    // A create still waiting clones directly: no fork, no copy needed.
    expect(await forks().prepare({ ...(await store.get(waiting.id, member)), boatSandboxId: null })).toBeNull();
    expect(await copies.forkOf(waiting.id)).toBeNull();
    const setupForCurrentSandbox = async (id = shared.id) => {
      const workspace = await store.get(id, member);
      const forked = await copies.isForkSandbox(workspace);
      return (await withSystemTx(pool, tx => workerRepositories(tx, workspace, { forked }))).firstSetup;
    };
    // Checkpoint replay can change dependencies even for a workspace originally forked from a ready build.
    expect(await restoreSource(await store.get(restoring.id, member))).toBeNull();
    expect(await store.replaceSandbox(restoring.id, journaledAttempt, "bx_journaled", new Date(clock))).toBe("starting");
    expect(await store.finishRestore(restoring.id, "bx_journaled")).toBe(true);
    expect(await setupForCurrentSandbox(restoring.id)).toEqual({ setup: "pnpm install" });

    await stageCheckpoint(shared.id, sandboxes[0]!);
    expect(await setupForCurrentSandbox()).toEqual({ setup: "pnpm install", builtCommit: "c".repeat(40) });
    const attempt = randomUUID();
    const restore = await store.beginRestore(shared.id, sandboxes[0]!, { attempt, name: "fixture-restore", env: {} });
    expect(restore).toMatchObject({ attempt });
    expect(restore).not.toHaveProperty("create.fork");
    expect(await store.replaceSandbox(shared.id, attempt, "bx_cloud_computer", new Date(clock))).toBe("starting");
    expect(await store.finishRestore(shared.id, "bx_cloud_computer")).toBe(true);
    expect(await setupForCurrentSandbox()).toEqual({ setup: "pnpm install" });
    expect(await store.replaceLostSandbox(shared.id, "bx_cloud_computer", "bx_ready_clean", new Date(clock), [])).toBe(true);
    expect(await setupForCurrentSandbox()).toEqual({});
    expect(await store.replaceLostSandbox(shared.id, "bx_ready_clean", "bx_fresh_clean", new Date(clock), null)).toBe(true);
    expect(await setupForCurrentSandbox()).toEqual({ setup: "pnpm install" });
    // The copies are retired and their machines deleted; the workspaces' forks are untouched.
    await copyBuilder().tick();
    for (const id of [zeros, mine]) expect((await copies.list(org, id)).map(row => row.state)).toEqual(["retired"]);
    for (const sandbox of sandboxes) expect(boat.machine(sandbox)!.state).toBe("running");
  });

  it("runs the setup in a workspace made while the build is running, and sends the build's commit to one made from the finished build", async () => {
    await liveBase();
    const store = new CloudV2Store(pool), base = (await copies.base(org))!;
    const make = async () => {
      const branch = `zeros/${randomUUID().slice(0, 8)}`;
      const made = await store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: member, name: "w", repository: "withso/zeros", branch,
        baseBranch: "main", computerBuildId: base.buildId, projectId: zeros, ...one("withso/zeros", branch) });
      return { made, outcome: await forks().prepare({ ...made, boatSandboxId: null }) };
    };
    const firstSetup = async (id: string, sandboxId: string) => {
      await pool.query("UPDATE cloud_v2_workspaces SET state='starting', boat_sandbox_id=$2 WHERE id=$1", [id, sandboxId]);
      const workspace = await store.get(id, member), forked = await copies.isForkSandbox(workspace);
      return (await withSystemTx(pool, tx => workerRepositories(tx, workspace, { forked }))).firstSetup;
    };
    expect(await copies.claim(new Date(clock))).toMatchObject({ generation: 1, projectId: zeros });
    const during = await make();
    expect(during.outcome).toBeNull();
    expect(await firstSetup(during.made.id, "bx_made_directly")).toEqual({ setup: "pnpm install" });
    await pool.query("UPDATE cloud_v2_ready_copies SET started_at=NULL WHERE project_id=$1", [zeros]);
    await copyBuilder().tick();
    const after = await make();
    expect(await firstSetup(after.made.id, (after.outcome as { sandboxId: string }).sandboxId)).toEqual({ setup: "pnpm install", builtCommit: "c".repeat(40) });
  });

  it("stores a workspace of several repositories: each in its folder, every source bound, and only the project's set", async () => {
    await liveBase();
    const app = await project([{ repository: "withso/api" }, { repository: "withso/web" }, { repository: "acme/web" }], { name: "Zeros App" });
    const store = new CloudV2Store(pool), base = (await copies.base(org))!, id = randomUUID();
    const repositories = [["withso/api", "api", "release"], ["withso/web", "web", "main"], ["acme/web", "web-acme", "next"]].map(([repository, folder, baseBranch], index) =>
      ({ repository: repository!, repositoryId: repositoryId(repository!), folder: folder!, branch: "zeros/app-1", baseBranch: baseBranch!, baseCommit: String(index).repeat(40) }));
    const input = { organizationId: org, creatorUserId: member, name: "Zeros App", repository: "withso/api", branch: "zeros/app-1", baseBranch: "release",
      computerBuildId: base.buildId, projectId: app, checkoutFolder: "zeros-app/api", folder: "zeros-app" };
    const created = await store.createWorkspace({ id, ...input, repositories });
    expect(created).toMatchObject({ repository: "withso/api", branch: "zeros/app-1", baseBranch: "release", folder: "zeros-app", checkoutFolder: "zeros-app/api", projectId: app });
    expect((await pool.query(`SELECT position, repository, repository_id::text AS id, folder, branch, base_branch, base_commit
      FROM cloud_v2_workspace_repositories WHERE workspace_id=$1 ORDER BY position`, [id])).rows).toEqual(repositories.map((entry, position) => ({
      position, repository: entry.repository, id: entry.repositoryId, folder: entry.folder, branch: "zeros/app-1", base_branch: entry.baseBranch, base_commit: entry.baseCommit })));
    expect((await pool.query("SELECT source_repository, repository_id::text AS id FROM cloud_v2_github_sources WHERE workspace_id=$1 ORDER BY source_repository", [id])).rows)
      .toEqual(repositories.map(entry => ({ source_repository: entry.repository, id: entry.repositoryId })).sort((a, b) => a.source_repository.localeCompare(b.source_repository)));
    expect((await pool.query("SELECT source_repositories FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0].source_repositories).toEqual(repositories.map(entry => entry.repository));
    // Anything but the project's repositories in its order is refused.
    for (const wrong of [repositories.slice(0, 2), [repositories[1]!, repositories[0]!, repositories[2]!], [...repositories.slice(0, 2), { ...repositories[2]!, repositoryId: "77" }]])
      await expect(store.createWorkspace({ id: randomUUID(), ...input, repository: wrong[0]!.repository, repositories: wrong })).rejects.toMatchObject({ code: "project_unavailable" });
  });

  it("retains a removed project's multi-repository checkout plan for pending creates and restores", async () => {
    await liveBase();
    const app = await project([{ repository: "withso/api", setup: "make api" }, { repository: "withso/web" }], { name: "Zeros App" });
    await pool.query("UPDATE cloud_project_repositories SET setup_script=$2 WHERE project_id=$1 AND position=1",
      [app, "bin/setup-web.sh"]);
    const base = (await copies.base(org))!, id = randomUUID(), branch = "zeros/app-1";
    const repositories = ["withso/api", "withso/web"].map(repository => ({
      repository, repositoryId: repositoryId(repository), folder: repository.split("/")[1]!, branch, baseBranch: "main",
    }));
    const store = new CloudV2Store(pool);
    await store.createWorkspace({ id, organizationId: org, creatorUserId: member, name: "App", repository: "withso/api",
      branch, baseBranch: "main", computerBuildId: base.buildId, projectId: app, folder: "app", checkoutFolder: "app/api", repositories });
    await pool.query("UPDATE cloud_v2_workspace_repositories SET repository_id=NULL WHERE workspace_id=$1 AND position=0", [id]);
    await new CloudProjects(pool).remove(org, admin, app);

    const workspace = (await store.lifecycleWorkspace(id))!;
    expect(workspace).not.toHaveProperty("projectId");
    const additional = [{ repository: "withso/web", repositoryId: repositoryId("withso/web"), checkoutFolder: "app/web", baseBranch: "main" }];
    expect((await lifecycleCheckouts(pool)(workspace)).repositories).toEqual(additional);
    expect(await withSystemTx(pool, tx => otherRepositories(tx, workspace))).toEqual(additional);
    const config = await withSystemTx(pool, tx => workerRepositories(tx, workspace, { forked: false }));
    expect(config.root).toBe("/home/user/app");
    expect(config.repositories?.map(row => row.repository)).toEqual(["withso/api", "withso/web"]);
    expect(config.firstSetup).toEqual({ setup: "make api" });
    expect(config.repositories?.[1]?.setupScript).toBe("bin/setup-web.sh");
    const forked = await withSystemTx(pool, tx => workerRepositories(tx, workspace, { forked: true }));
    expect(forked.firstSetup).toEqual({});
    expect(forked.repositories?.[1]).not.toHaveProperty("setupScript");
  });

  it("configures a worker with each repository's checkout, identity and, unless forked from the copy, its setup from the project", async () => {
    await liveBase();
    const app = await project([{ repository: "withso/api", setup: "make api" }, { repository: "withso/web" }, { repository: "acme/web", setup: "make acme" }],
      { name: "Zeros App" });
    const store = new CloudV2Store(pool), base = (await copies.base(org))!, id = randomUUID();
    const repositories = [["withso/api", "api"], ["withso/web", "web"], ["acme/web", "web-acme"]].map(([repository, folder]) =>
      ({ repository: repository!, repositoryId: repositoryId(repository!), folder: folder!, branch: "zeros/app-1", baseBranch: "main", baseCommit: "c".repeat(40) }));
    const workspace = await store.createWorkspace({ id, organizationId: org, creatorUserId: member, name: "Zeros App", repository: "withso/api", branch: "zeros/app-1",
      baseBranch: "main", computerBuildId: base.buildId, projectId: app, checkoutFolder: "zeros-app/api", folder: "zeros-app", repositories });
    const direct = await withSystemTx(pool, tx => workerRepositories(tx, workspace, { forked: false }));
    expect(direct).toEqual({ root: "/home/user/zeros-app", firstSetup: { setup: "make api" }, repositories: [
      { repository: "withso/api", checkoutPath: "/home/user/zeros-app/api", branch: "zeros/app-1", baseBranch: "main", baseCommit: "c".repeat(40), setup: "make api",
        github: { repositoryId: repositoryId("withso/api"), repository: "withso/api", previousRepositories: ["withso/api"] } },
      { repository: "withso/web", checkoutPath: "/home/user/zeros-app/web", branch: "zeros/app-1", baseBranch: "main", baseCommit: "c".repeat(40),
        github: { repositoryId: repositoryId("withso/web"), repository: "withso/web", previousRepositories: ["withso/web"] } },
      { repository: "acme/web", checkoutPath: "/home/user/zeros-app/web-acme", branch: "zeros/app-1", baseBranch: "main", baseCommit: "c".repeat(40), setup: "make acme",
        github: { repositoryId: repositoryId("acme/web"), repository: "acme/web", previousRepositories: ["acme/web"] } }] });
    // The direct clone path prepares the others, each in its folder.
    expect(await withSystemTx(pool, tx => otherRepositories(tx, workspace))).toEqual([
      { repository: "withso/web", repositoryId: repositoryId("withso/web"), checkoutFolder: "zeros-app/web", baseBranch: "main" },
      { repository: "acme/web", repositoryId: repositoryId("acme/web"), checkoutFolder: "zeros-app/web-acme", baseBranch: "main" }]);
    // The copy's build already ran them: a fork gets no setup.
    const forked = await withSystemTx(pool, tx => workerRepositories(tx, workspace, { forked: true }));
    expect(forked.firstSetup).toEqual({});
    for (const entry of forked.repositories!) expect(entry).not.toHaveProperty("setup");
    // A one-repository project's workspace: no root or list, only its setup.
    const single = await store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: member, name: "zeros", repository: "withso/zeros",
      branch: "zeros/z-1", baseBranch: "main", computerBuildId: base.buildId, projectId: zeros, ...one("withso/zeros", "zeros/z-1") });
    expect(await withSystemTx(pool, tx => workerRepositories(tx, single, { forked: false }))).toEqual({ firstSetup: { setup: "pnpm install" } });
    // A workspace made before projects: nothing changes.
    expect(await withSystemTx(pool, tx => workerRepositories(tx, { ...single, projectId: undefined, checkoutFolder: undefined }, { forked: false }))).toEqual({});
  });

  it("keeps setup for empty repositories of a ready-copy fork and names the build of those it already ran for", async () => {
    const repositories = [
      { repository: "withso/api", setup: "make api" },
      { repository: "withso/web", setup: "make web" },
      { repository: "withso/docs", setup: "make docs" },
    ];
    const app = await project(repositories, { name: "app" });
    await liveBase();
    await pool.query("DELETE FROM cloud_v2_ready_copies WHERE project_id=$1", [zeros]);
    boat.script = (machine, command) => {
      if (!command.includes(" clone ")) return;
      const empty = ["api", "docs"].find(name => command.includes(`https://github.com/withso/${name}.git`));
      if (!empty) return;
      machine.files.set(`/home/user/app/${empty}/.git/HEAD`, "unborn");
      return { exitCode: 0, stdout: "zeros-build-branch=main\n", timedOut: false };
    };
    await copyBuilder().tick();
    const copy = await row(1, app);
    expect(copy).toMatchObject({ state: "ready", result: [{ commit: null }, { commit: "c".repeat(40) }, { commit: null }] });
    const buildCommands = boat.commands.filter(command => command.machineId === copy.machineId).map(command => command.command);
    expect(buildCommands.some(command => command.includes("make web"))).toBe(true);
    expect(buildCommands.some(command => command.includes("make api") || command.includes("make docs"))).toBe(false);

    const store = new CloudV2Store(pool), base = (await copies.base(org))!, branch = "zeros/empty-fork";
    const made = await store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: member, name: "app",
      repository: "withso/api", branch, baseBranch: "main", computerBuildId: base.buildId, projectId: app,
      checkoutFolder: "app/api", folder: "app", repositories: repositories.map(({ repository }) => ({
        repository, repositoryId: repositoryId(repository), folder: repository.split("/")[1]!, branch, baseBranch: "main",
        baseCommit: "e".repeat(40),
      })) });
    const fork = await forks().prepare({ ...made, boatSandboxId: null });
    if (!fork || !("sandboxId" in fork)) throw new Error("Expected a ready-copy fork");
    await pool.query("UPDATE cloud_v2_workspaces SET boat_sandbox_id=$2 WHERE id=$1", [made.id, fork.sandboxId]);
    const current = await store.get(made.id, member);
    expect(await copies.isForkSandbox(current)).toBe(true);
    const config = await withSystemTx(pool, tx => workerRepositories(tx, current, { forked: true }));
    expect(config.firstSetup).toEqual({ setup: "make api" });
    // What the build ran already comes only with the build's commit, for code that is newer.
    expect(config.repositories?.map(({ setup, builtCommit }) => [setup, builtCommit]))
      .toEqual([["make api", undefined], ["make web", "c".repeat(40)], ["make docs", undefined]]);
    const prs = new CloudGithubPrStore(pool), token = await store.rotateWorkerToken(made.id), boot = randomUUID();
    await store.acceptWorkerHello(token, boot);
    await prs.checkout(token, boot, { sequence: 1, branch, baseBranch: "main", headSha: null });
    const apiId = repositoryId("withso/api");
    expect(await prs.documents([current])).toMatchObject([{ github: { repositoryId: apiId, headSha: null },
      repositories: [{ github: { repositoryId: apiId } }, expect.anything(), expect.anything()] }]);
    expect(await prs.context(made.id, member)).toMatchObject({ repositoryId: apiId, repositoryBound: false });
  });

  it("updates every repository of a fork to its base branch with its own token, one failing fetch stopping no other, and never forks a copy laid out otherwise", async () => {
    await liveBase();
    const app = await project([{ repository: "withso/api" }, { repository: "withso/web" }, { repository: "acme/web" }], { name: "Zeros App" });
    await pool.query("DELETE FROM cloud_v2_ready_copies WHERE project_id=$1", [zeros]);
    await copyBuilder().reconcile(org, app, "project_created");
    await copyBuilder().tick();
    expect((await copies.list(org, app))[0]!.result!.map(entry => entry.checkoutFolder)).toEqual(["zeros-app/api", "zeros-app/web", "zeros-app/web-acme"]);
    const store = new CloudV2Store(pool), base = (await copies.base(org))!;
    const make = (folder: string, bases: string[]) => store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: member, name: "Zeros App",
      repository: "withso/api", branch: "zeros/app-1", baseBranch: bases[0]!, computerBuildId: base.buildId, projectId: app, checkoutFolder: `${folder}/api`, folder,
      repositories: [["withso/api", "api"], ["withso/web", "web"], ["acme/web", "web-acme"]].map(([repository, name], index) => ({ repository: repository!,
        repositoryId: repositoryId(repository!), folder: name!, branch: "zeros/app-1", baseBranch: bases[index]!, baseCommit: "c".repeat(40) })) });
    const workspace = await make("zeros-app", ["main", "next", "release"]);
    const githubToken = vi.fn(async (_workspace: unknown, repository?: string) => ({ token: `synthetic-${repository ?? "first"}` }));
    const forks = new CloudV2ReadyCopyForks({ copies, compute: boat, now: () => clock, logger, githubToken });
    const forked = await forks.prepare({ ...workspace, boatSandboxId: null }) as { sandboxId: string };
    expect(forked).toHaveProperty("sandboxId");
    boat.script = (_machine, command) => command.includes("web-acme") ? { exitCode: 128, stdout: "", timedOut: false } : undefined;
    expect(await forks.fetchBase({ ...workspace, boatSandboxId: forked.sandboxId }, forked.sandboxId)).toBe(false);
    boat.script = null;
    const fetches = boat.commands.filter(command => command.machineId === forked.sandboxId && command.command.includes(" fetch "));
    expect(fetches.map(command => [/\/home\/user\/[^']+/.exec(command.command)![0], /refs\/heads\/([^:]+):/.exec(command.command)![1]])).toEqual([
      ["/home/user/zeros-app/api", "main"], ["/home/user/zeros-app/web", "next"], ["/home/user/zeros-app/web-acme", "release"]]);
    expect(fetches.map(command => Buffer.from(command.input!.slice("Authorization: Basic ".length).trim(), "base64").toString())).toEqual([
      "x-access-token:synthetic-first", "x-access-token:synthetic-withso/web", "x-access-token:synthetic-acme/web"]);
    expect(warnings.filter(line => line.includes("opens on the copy's commit"))).toHaveLength(1);
    // The project renamed after its copy was built: a new workspace's folder differs, so it clones directly.
    const renamed = await make("zeros-studio", ["main", "main", "main"]);
    expect(await forks.prepare({ ...renamed, boatSandboxId: null })).toBeNull();
    expect(await copies.forkOf(renamed.id)).toBeNull();
  });

  it("pins each later repository's environment at create to its creator's own current version", async () => {
    await liveBase();
    const app = await project([{ repository: "withso/api" }, { repository: "withso/web" }], { name: "Zeros App" });
    const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
    const environments = new CloudEnvironments(pool, keys, async (_org, _user, repository) => ({ repositoryId: repositoryId(repository), assertCurrent: async () => {}, assertReadable: async () => {} }));
    const web = await environments.patch(org, member, repositoryId("withso/web"), "withso/web", { expectedRevision: 0, variables: { WEB_VALUE: "synthetic-web" } });
    const store = new CloudV2Store(pool), base = (await copies.base(org))!, id = randomUUID();
    await store.createWorkspace({ id, organizationId: org, creatorUserId: member, name: "Zeros App", repository: "withso/api", branch: "zeros/app-1",
      baseBranch: "main", computerBuildId: base.buildId, projectId: app, checkoutFolder: "zeros-app/api", folder: "zeros-app",
      repositories: [["withso/api", "api"], ["withso/web", "web"]].map(([repository, folder]) => ({ repository: repository!, repositoryId: repositoryId(repository!),
        folder: folder!, branch: "zeros/app-1", baseBranch: "main", baseCommit: "c".repeat(40) })) });
    expect((await pool.query("SELECT repository_id::text, owner_user_id, version_id FROM cloud_workspace_environment_repository_pins WHERE workspace_id=$1", [id])).rows)
      .toEqual([{ repository_id: repositoryId("withso/web"), owner_user_id: member, version_id: web.versionId }]);
  });

  it("keeps each repository's checkout and pull request in its own row, and shows every repository with its own pull request", async () => {
    await liveBase();
    const app = await project([{ repository: "withso/api" }, { repository: "withso/web" }], { name: "Zeros App" });
    const store = new CloudV2Store(pool), base = (await copies.base(org))!, id = randomUUID(), boot = randomUUID(), token = "synthetic-worker-token";
    const workspace = await store.createWorkspace({ id, organizationId: org, creatorUserId: member, name: "Zeros App", repository: "withso/api", branch: "zeros/app-1",
      baseBranch: "main", computerBuildId: base.buildId, projectId: app, checkoutFolder: "zeros-app/api", folder: "zeros-app",
      repositories: [["withso/api", "api"], ["withso/web", "web"]].map(([repository, folder]) => ({ repository: repository!, repositoryId: repositoryId(repository!),
        folder: folder!, branch: "zeros/app-1", baseBranch: "main", baseCommit: "c".repeat(40) })) });
    await pool.query("UPDATE cloud_v2_workspaces SET state='running', worker_token_hash=$2, worker_boot_id=$3 WHERE id=$1", [id, hashCloudV2Token(token), boot]);
    const prs = new CloudGithubPrStore(pool);
    await prs.checkout(token, boot, { sequence: 1, branch: "zeros/app-1", baseBranch: "main", headSha: "a".repeat(40) });
    await prs.checkout(token, boot, { sequence: 1, branch: "zeros/app-1", baseBranch: "release", headSha: "b".repeat(40), repository: "withso/web" });
    await expect(prs.checkout(token, boot, { sequence: 2, branch: "x", baseBranch: "main", headSha: null, repository: "acme/other" })).rejects.toMatchObject({ status: 404 });
    const first = await prs.context(id, member), web = await prs.context(id, member, undefined, "Withso/Web");
    expect(first).not.toHaveProperty("other");
    expect(web).toMatchObject({ other: { repository: "withso/web", repositoryId: repositoryId("withso/web") }, repository: "withso/web", baseBranch: "release",
      headSha: "b".repeat(40), revision: `${boot}:1` });
    // The first repository's identity is bound by a pull request read, as today.
    await prs.repository(first, { repositoryId: repositoryId("withso/api"), repository: "withso/api" });
    await prs.recordPr(web, { number: 7, state: "draft", url: "https://github.com/withso/web/pull/7" } as never, "generation-1");
    expect((await pool.query("SELECT pr_number FROM cloud_v2_github_workspaces WHERE workspace_id=$1", [id])).rows[0].pr_number).toBeNull();
    const [document] = await prs.documents([workspace]);
    expect(document).toMatchObject({ root: "/home/user/zeros-app", checkoutPath: "/home/user/zeros-app/api", repositories: [
      { repository: "withso/api", checkoutPath: "/home/user/zeros-app/api", github: { headSha: "a".repeat(40), prNumber: null } },
      { repository: "withso/web", checkoutPath: "/home/user/zeros-app/web", baseBranch: "main",
        github: { repositoryId: repositoryId("withso/web"), baseBranch: "release", headSha: "b".repeat(40), prNumber: 7, prState: "draft" } }] });
    expect(document).not.toHaveProperty("checkoutFolder");
    expect(document!.project).toEqual({ id: app, name: "Zeros App" });
    // A renamed project shows its new name; the workspace's folder keeps the old one.
    await pool.query("UPDATE cloud_projects SET name='Zeros Studio' WHERE id=$1", [app]);
    expect((await prs.documents([workspace]))[0]).toMatchObject({ project: { id: app, name: "Zeros Studio" }, root: "/home/user/zeros-app" });
    // Each repository's context has the same access rule as the first's: only its creator outside shared execution.
    for (const repository of [undefined, "withso/web"]) await expect(prs.context(id, admin, undefined, repository)).rejects.toMatchObject({ status: 404 });
  });

  it("binds every repository a worker or client names to the workspace's own: anything else is refused and changes nothing, and the first's own name is no name", async () => {
    await liveBase();
    const app = await project([{ repository: "withso/api" }, { repository: "withso/web" }], { name: "Zeros App" });
    const docs = await project([{ repository: "withso/docs" }, { repository: "withso/site" }], { name: "Docs" });
    const store = new CloudV2Store(pool), base = (await copies.base(org))!, prs = new CloudGithubPrStore(pool);
    const make = async (projectId: string, folder: string, repositories: [string, string][], token: string) => {
      const id = randomUUID(), boot = randomUUID();
      await store.createWorkspace({ id, organizationId: org, creatorUserId: member, name: folder, repository: repositories[0]![0], branch: "zeros/app-1",
        baseBranch: "main", computerBuildId: base.buildId, projectId, checkoutFolder: `${folder}/${repositories[0]![1]}`, folder,
        repositories: repositories.map(([repository, name]) => ({ repository, repositoryId: repositoryId(repository), folder: name, branch: "zeros/app-1",
          baseBranch: "main", baseCommit: "c".repeat(40) })) });
      await pool.query("UPDATE cloud_v2_workspaces SET state='running', worker_token_hash=$2, worker_boot_id=$3 WHERE id=$1", [id, hashCloudV2Token(token), boot]);
      for (const [repository] of repositories)
        await pool.query(`INSERT INTO cloud_v2_github_sources(workspace_id,source_repository,repository_id) VALUES($1,lower($2),$3) ON CONFLICT DO NOTHING`,
          [id, repository, repositoryId(repository)]);
      return { id, boot, token };
    };
    const a = await make(app, "zeros-app", [["withso/api", "api"], ["withso/web", "web"]], "synthetic-worker-token-a");
    const b = await make(docs, "docs", [["withso/docs", "docs"], ["withso/site", "site"]], "synthetic-worker-token-b");
    const report = (sequence: number, headSha: string) => ({ sequence, branch: "zeros/app-1", baseBranch: "main", headSha });
    for (const workspace of [a, b]) await prs.checkout(workspace.token, workspace.boot, report(1, "a".repeat(40)));
    await prs.checkout(a.token, a.boot, { ...report(1, "b".repeat(40)), repository: "withso/web" });
    await prs.checkout(b.token, b.boot, { ...report(1, "b".repeat(40)), repository: "withso/site" });
    await pool.query("UPDATE cloud_v2_github_workspaces SET pr_number=5, pr_state='draft', pr_url='https://github.com/withso/api/pull/5' WHERE workspace_id=$1", [a.id]);
    await pool.query("UPDATE cloud_v2_github_workspace_repositories SET pr_number=6, pr_state='draft', pr_url='https://github.com/withso/web/pull/6' WHERE workspace_id=$1", [a.id]);
    // A source outside the workspace's repositories (an older access scope) is not one of its repositories either.
    await pool.query("INSERT INTO cloud_v2_github_sources(workspace_id,source_repository,repository_id) VALUES($1,'withso/extra',$2)", [a.id, repositoryId("withso/extra")]);
    const state = async () => (await pool.query(`SELECT 'first' AS kind, row_to_json(g.*)::text AS row FROM cloud_v2_github_workspaces g WHERE workspace_id = ANY($1::uuid[])
      UNION ALL SELECT 'other', row_to_json(g.*)::text FROM cloud_v2_github_workspace_repositories g WHERE workspace_id = ANY($1::uuid[])
      UNION ALL SELECT 'workspace', concat_ws(' ', id, repository, branch, base_branch, updated_at) FROM cloud_v2_workspaces WHERE id = ANY($1::uuid[]) ORDER BY 1, 2`,
      [[a.id, b.id]])).rows;
    const before = await state();

    // Checkout reports carry the worker's configured names exactly: another workspace's, an unknown one, and case variants are refused.
    for (const repository of ["acme/other", "withso/docs", "withso/site", "withso/extra", "Withso/Web", "WITHSO/WEB", "Withso/api"])
      await expect(prs.checkout(a.token, a.boot, { ...report(2, "d".repeat(40)), branch: "elsewhere", repository }), repository).rejects.toMatchObject({ status: 404 });
    // Unicode look-alikes (Cyrillic e, a zero-width space, a fullwidth w) never parse.
    for (const repository of ["withso/w\u0435b", "withso/web\u200b", "\uff57ithso/web"])
      await expect(Promise.resolve().then(() => prs.checkout(a.token, a.boot, { ...report(2, "d".repeat(40)), repository }))).rejects.toThrow(/pattern/);
    expect(await state()).toEqual(before);

    // Pull request requests name a repository as the client shows it (GitHub's casing, a renamed repository's new name),
    // and only ever one of this workspace's own; never the first one in its place.
    for (const repository of ["acme/other", "withso/docs", "Withso/Docs", "withso/site", "withso/extra"])
      await expect(prs.context(a.id, member, undefined, repository), repository).rejects.toMatchObject({ status: 404 });
    expect(await prs.context(a.id, member, undefined, "WITHSO/API")).not.toHaveProperty("other");
    expect(await prs.context(a.id, member, undefined, "Withso/Web")).toMatchObject({ other: { repository: "withso/web" } });
    await pool.query("UPDATE cloud_v2_github_workspace_repositories SET canonical_repository='withso/web-next' WHERE workspace_id=$1", [a.id]);
    expect(await prs.context(a.id, member, undefined, "withso/web-next")).toMatchObject({ other: { repository: "withso/web" }, repository: "withso/web-next" });
    await pool.query("UPDATE cloud_v2_github_workspace_repositories SET canonical_repository='withso/web' WHERE workspace_id=$1", [a.id]);

    // A token is minted only for one of the workspace's repositories that is also one of its sources.
    const source = (workspace: string, repository: string | null) => withSystemTx(pool, tx => workspaceTokenSource(tx, workspace, repository));
    expect(await source(a.id, null)).toEqual({ repository: "withso/api", repositoryId: repositoryId("withso/api") });
    expect(await source(a.id, "withso/web")).toEqual({ repository: "withso/web", repositoryId: repositoryId("withso/web") });
    expect(await source(a.id, "Withso/Web")).toEqual({ repository: "withso/web", repositoryId: repositoryId("withso/web") });
    for (const repository of ["acme/other", "withso/docs", "withso/site", "withso/extra"]) expect(await source(a.id, repository), repository).toBeNull();
    expect(await source(b.id, "withso/web")).toBeNull();
    expect(await state()).toEqual(before);

    // The first repository named by its own name is the same report as one without a name: one sequence, one row.
    await prs.checkout(a.token, a.boot, { ...report(2, "e".repeat(40)), repository: "withso/api" });
    await prs.checkout(a.token, a.boot, report(2, "e".repeat(40)));
    for (const named of [{}, { repository: "withso/api" }])
      await expect(prs.checkout(a.token, a.boot, { ...report(2, "f".repeat(40)), ...named })).rejects.toMatchObject({ status: 409 });
    const first = (await pool.query("SELECT checkout_sequence, head_sha, pr_number FROM cloud_v2_github_workspaces WHERE workspace_id=$1", [a.id])).rows[0];
    expect(first).toEqual({ checkout_sequence: "2", head_sha: "e".repeat(40), pr_number: 5 });
    expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_github_workspace_repositories WHERE workspace_id=$1 AND repository_id=$2",
      [a.id, repositoryId("withso/api")])).rows[0].n).toBe(0);
    const after = await state();
    expect(after.filter(row => !row.row.includes(`"workspace_id":"${a.id}"`) || row.kind === "other")).toEqual(
      before.filter(row => !row.row.includes(`"workspace_id":"${a.id}"`) || row.kind === "other"));
  });
});
