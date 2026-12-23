import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createCloudV2WorkerRoutes } from "../worker-routes.js";
import { localCommandsFixture, type LocalCommandsFixture } from "./test-fixture.js";
import { WORKSPACE_COMMAND_APPROVALS_FEATURE } from "./workspace-contract.js";

const FEATURES = "prompt-outbox-v1,local-commands-v1,device-commands-v1,workspace-commands-v1";
type Json = any;
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("commands in another workspace (CLOUD_V2_WORKSPACE_COMMANDS)", () => {
  let pool: pg.Pool, f: LocalCommandsFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  afterEach(async () => { await f?.signals.close(); });
  afterAll(() => pool.end());

  /** A worker that said hello in `workspaceId`, on the release that knows these commands unless `features` says otherwise. */
  async function boot(workspaceId: string, features = FEATURES) {
    const token = await f.store.rotateWorkerToken(workspaceId), id = randomUUID();
    // As the hello route: what a worker can do is known before it counts as running.
    await f.store.beginWorkerHello(token, id);
    await f.requests.advertise(token, id, true, undefined, undefined, features.includes("workspace-commands-v1"));
    await f.store.acceptWorkerHello(token, id);
    const call = async (path: string, method = "GET", body?: unknown) => {
      const response = await f.call(`/v2/cloud/worker/${path}`, method, body, { authorization: `Bearer ${token}`, "x-zeros-worker-boot": id, "x-zeros-worker-features": features });
      return { status: response.status, body: response.status === 204 ? null : await response.json() as Json };
    };
    return { token, id, call, start: async (startId = randomUUID()) => (await call("workspace-commands/start", "POST", { startId })).body.command as Json,
      report: (command: Json, result: unknown) => call(`workspace-commands/${command.workspaceId}/${command.requestId}/result`, "POST", result),
      running: async (command: Json) => (await f.workspaces!.running(token, id, command.workspaceId, command.requestId)).running };
  }
  const state = async (id: string) => (await pool.query("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0].state as string;
  const label = async (id: string) => `w-${(await pool.query("SELECT number FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0].number}`;
  async function another(title: string | null = "Fix export", creator = f.owner.id) {
    const made = await f.store.createWorkspace({ id: randomUUID(), organizationId: f.organizationId, creatorUserId: creator, name: "Other",
      repository: "example/other", branch: "work", baseBranch: "main", computerBuildId: null });
    await f.store.transition(made.id, ["creating"], "stopped");
    await pool.query("UPDATE cloud_v2_workspaces SET title=$2 WHERE id=$1", [made.id, title]);
    return made.id;
  }
  /** The asking workspace awake, its latest message from the owner's Mac app, and a sleeping second workspace. */
  async function setup(app = WORKSPACE_COMMAND_APPROVALS_FEATURE) {
    f = await localCommandsFixture(pool, { deviceCommands: true, workspaceCommands: true });
    f.app.route("/", createCloudV2WorkerRoutes({ store: f.store, runtimeSha256: "a".repeat(64), promptOutbox: true,
      localCommands: { requests: f.requests, signals: f.signals, workspaces: f.workspaces! },
      config: async () => { throw new Error("unused fixture config"); }, githubToken: async () => { throw new Error("unused fixture credential"); } } as never));
    const mac = await f.register(randomUUID(), f.owner, randomUUID(), "Fixture Mac", app);
    await f.submit(f.prompt(), mac.headers);
    const asker = await boot(f.workspaceId), target = await another(), name = await label(target);
    const ask = async (input: Record<string, unknown> = {}) => {
      const requestId = randomUUID();
      const reply = await asker.call("local-commands", "POST", { requestId, chatId: "chat", executionId: "native", input: { command: "pnpm test", workspace: name, ...input } });
      return { requestId, status: reply.status, ...reply.body as Json };
    };
    const questions = async (headers: Record<string, string> = mac.headers) => (await (await f.call("/v1/cloud-v2/device-approvals", "GET", undefined, headers)).json() as Json).workspaces as Json[] | undefined;
    const answer = async (requestId: string, decision: "approve" | "deny", over: Record<string, unknown> = {}, headers: Record<string, string> = mac.headers) => {
      const digest = (await questions())?.find(view => view.requestId === requestId)?.digest ?? "0".repeat(64);
      const response = await f.call(`/v1/cloud-v2/workspaces/${f.workspaceId}/command-approvals/${requestId}`, "POST", { decision, digest, ...over }, headers);
      return { status: response.status, body: await response.json() as Json };
    };
    const outcome = async (requestId: string) => (await asker.call(`local-commands/${requestId}`)).body as Json;
    return { mac, asker, target, name, ask, questions, answer, outcome };
  }

  it("asks, wakes the workspace only after the yes, runs the command once and returns its output", async () => {
    const s = await setup(), asked = await s.ask({ cwd: "packages/app", description: "Run the tests" });
    expect(asked).toMatchObject({ status: 201, state: "pending", mac: s.name });
    expect(await state(s.target)).toBe("stopped");
    expect(await s.questions()).toEqual([expect.objectContaining({ requestId: asked.requestId, workspace: expect.objectContaining({ id: f.workspaceId }),
      input: { command: "pnpm test", workspace: s.name, cwd: "packages/app", description: "Run the tests" },
      target: { id: s.target, name: s.name, title: "Fix export", asleep: true, cwd: "/home/user/example/other/packages/app" } })]);

    expect((await s.answer(asked.requestId, "approve")).status).toBe(200);
    expect(await state(s.target)).toBe("starting");
    expect(await s.outcome(asked.requestId)).toMatchObject({ state: "claimed", result: null });
    expect(await s.questions()).toEqual([]);

    const worker = await boot(s.target);
    expect((await worker.call("prompts/pull", "POST", { waitMs: 0 })).body).toMatchObject({ prompts: [], commands: true });
    const startId = randomUUID(), command = await worker.start(startId);
    expect(command).toEqual({ workspaceId: f.workspaceId, requestId: asked.requestId, command: "pnpm test", cwd: "/home/user/example/other/packages/app", timeoutMs: 60_000 });
    // A lost reply repeats its own start; no other start gets the command again.
    expect(await worker.start(startId)).toEqual(command);
    expect(await worker.start()).toBeNull();
    expect((await worker.call("prompts/pull", "POST", { waitMs: 0 })).body.commands).toBeUndefined();
    expect(await worker.running(command)).toBe(true);
    expect((await worker.report(command, { outcome: "completed", code: 0, stdout: "ok\n" })).status).toBe(204);
    expect((await worker.report(command, { outcome: "completed", code: 0, stdout: "ok\n" })).status).toBe(204);
    expect((await worker.report(command, { outcome: "completed", code: 1 })).status).toBe(409);
    expect(await s.outcome(asked.requestId)).toMatchObject({ state: "terminal", result: { outcome: "completed", code: 0, stdout: "ok\n", mac: s.name } });
  });

  it.each([
    ["a no", async (s: Awaited<ReturnType<typeof setup>>, id: string) => { await s.answer(id, "deny"); }, { outcome: "denied" }],
    ["no answer in time", async (_s, id) => { await pool.query("UPDATE local_command_requests SET approval_deadline=clock_timestamp()-interval '1 second' WHERE request_id=$1", [id]); }, { outcome: "approval_timed_out" }],
    ["Stop in the asking chat", async (s, id) => { await s.asker.call(`local-commands/${id}/cancel`, "POST", {}); }, { outcome: "cancelled" }],
    ["an archive meanwhile", async (s, _id) => { await pool.query("UPDATE cloud_v2_workspaces SET archived_at=clock_timestamp() WHERE id=$1", [s.target]); }, { outcome: "failed", error: "workspace_not_started" }],
    ["a new owner meanwhile", async (s, _id) => { await pool.query("UPDATE cloud_v2_workspaces SET creator_user_id=$2 WHERE id=$1", [s.target, f.other.id]); }, { outcome: "failed", error: "workspace_not_started" }],
    ["commands turned off meanwhile", async (_s, _id) => { await pool.query("UPDATE organizations SET local_commands_allowed=false WHERE id=$1", [f.organizationId]); }, { outcome: "disabled" }],
  ] as Array<[string, (s: Awaited<ReturnType<typeof setup>>, id: string) => Promise<void>, object]>)("never wakes the workspace after %s", async (_name, happens, result) => {
    const s = await setup(), { requestId } = await s.ask(), [view] = (await s.questions())!;
    await happens(s, requestId);
    expect(await s.outcome(requestId)).toMatchObject({ state: "terminal", result });
    expect((await s.answer(requestId, "approve", { digest: view.digest })).status).toBeGreaterThanOrEqual(400);
    expect(await state(s.target)).toBe("stopped");
  });

  it("carries a command from the real asking worker to the real running one, and Stop there ends its processes", async () => {
    const worker = new URL("../../../../cloud-worker/src/local-commands/", import.meta.url), load = (name: string) => import(new URL(name, worker).href) as Promise<Json>;
    const [{ requestLocalCommand }, { WorkspaceCommands }, { runCommand }] = await Promise.all(["client.ts", "workspace-commands.ts", "runner.ts"].map(load));
    const s = await setup(), folder = await realpath(await mkdtemp(join(tmpdir(), "other-workspace-")));
    const over = (side: Awaited<ReturnType<typeof boot>>) => async (method: string, path: string, body: unknown) => {
      const reply = await side.call(path, method, method === "POST" ? body ?? {} : undefined);
      if (reply.status >= 400) throw Object.assign(new Error("refused"), { status: reply.status });
      return reply.body ?? {};
    };
    let commands: Json;
    const asks = (command: string, signal: AbortSignal) => requestLocalCommand(over(s.asker), { chatId: "chat", executionId: "native", input: { command, workspace: s.name, cwd: folder } }, signal) as Promise<Json>;
    const yes = async () => { await expect.poll(async () => (await s.questions())?.length).toBe(1); await s.answer((await s.questions())![0]!.requestId, "approve"); };
    try {
      const first = asks("pwd; echo oops >&2; exit 4", new AbortController().signal);
      await yes();
      commands = new WorkspaceCommands({ call: over(await boot(s.target)), admit: () => () => {}, changed: () => {},
        run: (item: Json, signal: AbortSignal) => runCommand(item, { signal, env: { PATH: process.env.PATH }, redact: (text: string) => text }) });
      commands.hint();
      expect((await first).result).toMatchObject({ outcome: "completed", code: 4, cwd: folder, stdout: `${folder}\n`, stderr: "oops\n", mac: s.name });
      const stop = new AbortController(), second = asks("echo $$ > pid; sleep 300", stop.signal);
      await yes(); commands.hint();
      const pid = async () => Number(await readFile(join(folder, "pid"), "utf8").catch(() => ""));
      await expect.poll(pid, { timeout: 10_000 }).toBeGreaterThan(0);
      stop.abort();
      expect((await second).result).toMatchObject({ outcome: "cancelled" });
      await expect.poll(async () => { try { process.kill(await pid(), 0); return "runs"; } catch { return "gone"; } }, { timeout: 10_000 }).toBe("gone");
      await expect.poll(() => commands.busy).toBe(false);
    } finally { await commands?.dispose(); await rm(folder, { recursive: true, force: true }); }
  }, 30_000);

  it("counts a wake against the organization's rules and says that nothing ran", async () => {
    const s = await setup(), { requestId } = await s.ask(), [view] = (await s.questions())!;
    f.workspaces!["wake" as never] = (async () => { const { HttpError } = await import("../../authz.js"); throw new HttpError(402, "pro_required", "Pro is required"); }) as never;
    expect((await s.answer(requestId, "approve", { digest: view.digest })).status).toBe(200);
    expect(await s.outcome(requestId)).toMatchObject({ state: "terminal", result: { outcome: "failed", error: "workspace_not_started", mac: s.name } });
    expect(await state(s.target)).toBe("stopped");
  });

  it("wakes once for two commands and runs each once", async () => {
    const s = await setup(), first = await s.ask(), second = await s.ask({ command: "pnpm lint" });
    await Promise.all([s.answer(first.requestId, "approve"), s.answer(second.requestId, "approve")]);
    // A yes twice is one yes.
    expect((await s.answer(first.requestId, "approve")).status).toBe(200);
    expect((await s.answer(first.requestId, "deny")).body.error.code).toBe("approval_decided");
    const worker = await boot(s.target), started = [await worker.start(), await worker.start(), await worker.start()];
    expect(started.map(command => command?.command ?? null).sort()).toEqual([null, "pnpm lint", "pnpm test"].sort());
  });

  it("wakes a workspace that is still stopping once it has stopped", async () => {
    const s = await setup();
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopping' WHERE id=$1", [s.target]);
    const { requestId } = await s.ask();
    await s.answer(requestId, "approve");
    expect(await s.outcome(requestId)).toMatchObject({ state: "claimed" });
    const generation = (await pool.query("SELECT stop_generation::text AS g FROM cloud_v2_workspaces WHERE id=$1", [s.target])).rows[0].g;
    await f.store.transition(s.target, ["stopping"], "stopped", { stopGeneration: generation, revoke: true });
    expect(await state(s.target)).toBe("starting");
  });

  it("asks only an app that knows the question, and takes an answer only from one", async () => {
    const s = await setup("");
    expect(await s.ask()).toMatchObject({ state: "terminal", result: { outcome: "failed", error: "no_approver", mac: s.name } });
    expect(await s.questions()).toBeUndefined();
    const capable = await f.register(randomUUID(), f.owner, randomUUID(), "New Mac", WORKSPACE_COMMAND_APPROVALS_FEATURE), { requestId } = await s.ask(), [view] = (await s.questions(capable.headers))!;
    expect((await s.answer(requestId, "approve", { digest: view.digest })).body.error.code).toBe("client_update_required");
    // A computer's registration is no app, and another person's app finds nothing.
    const machineId = await f.machines.create(f.owner, { publicKey: "A".repeat(43), name: "Box", platform: "linux", shell: "posix", hardwareHash: null });
    await pool.query("UPDATE local_command_devices SET machine_ref=$2,workspace_commands_instance_id=instance_id WHERE device_id=$1", [s.mac.device.deviceId, machineId]);
    expect((await s.answer(requestId, "approve", { digest: view.digest })).body.error.code).toBe("approver_not_an_app");
    const theirs = await f.register(randomUUID(), f.other, randomUUID(), "Their Mac", WORKSPACE_COMMAND_APPROVALS_FEATURE);
    expect((await s.answer(requestId, "approve", { digest: view.digest }, theirs.headers)).status).toBe(404);
    expect(await state(s.target)).toBe("stopped");
    expect((await s.answer(requestId, "approve", { digest: view.digest }, capable.headers)).status).toBe(200);
  });

  it("takes a yes only for the command that was shown", async () => {
    const s = await setup(), first = await s.ask(), second = await s.ask({ command: "rm -rf build" });
    const shown = (await s.questions())!.find(view => view.requestId === first.requestId);
    expect((await s.answer(second.requestId, "approve", { digest: shown.digest })).body.error.code).toBe("approval_changed");
    expect(await state(s.target)).toBe("stopped");
  });

  it("finds the person's own workspaces by name or title, and names those a title fits", async () => {
    const s = await setup(), twin = await another("Fix export"), theirs = await another("Their work", f.other.id);
    expect((await s.ask({ workspace: "Fix export" })).result).toEqual({ outcome: "failed", error: "workspace_ambiguous",
      workspaces: expect.arrayContaining([`${s.name} · Fix export`, `${await label(twin)} · Fix export`]) });
    expect(await s.ask({ workspace: `${s.name} · Fix export` })).toMatchObject({ state: "pending", mac: s.name });
    for (const workspace of [await label(theirs), "Their work", await label(f.workspaceId), "w-999"])
      expect((await s.ask({ workspace })).result).toEqual({ outcome: "failed", error: "workspace_not_found" });
    const listed = (await s.asker.call("local-commands/targets", "POST", { chatId: "chat" })).body.targets.filter((target: Json) => target.kind === "workspace");
    expect(listed).toEqual(expect.arrayContaining([{ kind: "workspace", name: s.name, title: "Fix export", state: "sleeping" }]));
    expect(listed).toHaveLength(2);
  });

  it("neither offers nor asks for a workspace awake on an older worker, and offers nothing to one", async () => {
    const s = await setup();
    await f.store.transition(s.target, ["stopped"], "starting");
    await boot(s.target, "prompt-outbox-v1,local-commands-v1");
    expect((await s.ask()).result).toEqual({ outcome: "failed", error: "workspace_outdated", mac: s.name });
    expect((await s.asker.call("local-commands/targets", "POST", { chatId: "chat" })).body.targets.some((target: Json) => target.kind === "workspace")).toBe(false);
    const old = await boot(f.workspaceId, "prompt-outbox-v1,local-commands-v1,device-commands-v1");
    expect((await old.call("local-commands", "POST", { requestId: randomUUID(), chatId: "chat", executionId: "native", input: { command: "x", workspace: s.name } })).status).toBe(400);
    expect((await old.call("workspace-commands/start", "POST", { startId: randomUUID() })).status).toBe(401);
  });

  it("says that it can't run there yet when the workspace came up on an older worker", async () => {
    const s = await setup(), { requestId } = await s.ask();
    await s.answer(requestId, "approve");
    await boot(s.target, "prompt-outbox-v1,local-commands-v1");
    expect(await s.outcome(requestId)).toMatchObject({ state: "terminal", result: { outcome: "failed", error: "workspace_outdated" } });
  });

  it("counts Stop while the workspace wakes and while the command runs", async () => {
    const s = await setup(), first = await s.ask(), second = await s.ask({ command: "sleep 60" });
    await s.answer(first.requestId, "approve"); await s.answer(second.requestId, "approve");
    await s.asker.call(`local-commands/${first.requestId}/cancel`, "POST", {});
    const worker = await boot(s.target), command = await worker.start();
    expect(command.command).toBe("sleep 60");
    expect(await worker.start()).toBeNull();
    const ends = worker.call(`workspace-commands/${command.workspaceId}/${command.requestId}`);
    await s.asker.call(`local-commands/${second.requestId}/cancel`, "POST", {});
    expect((await ends).body).toEqual({ running: false });
    expect(await s.outcome(second.requestId)).toMatchObject({ result: { outcome: "cancelled" } });
  });

  it("ends the waking after its time, or when the workspace is stopped again", async () => {
    const s = await setup(), first = await s.ask();
    await s.answer(first.requestId, "approve");
    const { run_deadline, claimed_at } = (await pool.query("SELECT run_deadline,claimed_at FROM local_command_requests WHERE request_id=$1", [first.requestId])).rows[0];
    expect(Math.round((run_deadline - claimed_at) / 1000)).toBe(300);
    await pool.query("UPDATE local_command_requests SET run_deadline=clock_timestamp()-interval '1 second' WHERE request_id=$1", [first.requestId]);
    expect(await s.outcome(first.requestId)).toMatchObject({ result: { outcome: "failed", error: "workspace_not_started" } });
    expect(await (await boot(s.target)).start()).toBeNull();
    const second = await s.ask();
    await s.answer(second.requestId, "approve");
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [s.target]);
    expect(await s.outcome(second.requestId)).toMatchObject({ result: { outcome: "failed", error: "workspace_not_started" } });
  });

  it("gives a command that never started to the next worker, and never one that did", async () => {
    const s = await setup(), { requestId } = await s.ask();
    await s.answer(requestId, "approve");
    await boot(s.target);
    const second = await boot(s.target), command = await second.start();
    expect(command.requestId).toBe(requestId);
    const third = await boot(s.target);
    expect(await third.start()).toBeNull();
    expect(await s.outcome(requestId)).toMatchObject({ state: "terminal", result: { outcome: "interrupted", mayHaveRun: true, mac: s.name } });
    expect((await third.report(command, { outcome: "completed", code: 0 })).status).toBe(404);
  });

  it("does nothing of this while the switch is off", async () => {
    const s = await setup();
    f.requests.workspaceTargets = false;
    expect((await s.ask()).status).toBe(400);
    expect((await s.asker.call("local-commands/targets", "POST", { chatId: "chat" })).body.targets.some((target: Json) => target.kind === "workspace")).toBe(false);
  });
});
