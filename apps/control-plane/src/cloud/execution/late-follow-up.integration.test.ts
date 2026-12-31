import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthedUser } from "../../auth.js";
import { withSystemTx } from "../../db.js";
import { cloudAgentModels } from "../../agent-credentials/agent-models.js";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

// As worker-clients.integration.test.ts: a separate worktree can pin the worker's revision.
const root = new URL(process.env.CLOUD_EXECUTION_TEST_CLIENT_ROOT ?? "../../../../../", import.meta.url);
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
type Provider = "claude" | "codex" | "cursor";

database("a follow-up that comes too late for the running turn, with the real worker and PostgreSQL", () => {
  // The whole worker is loaded from source.
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });
  let pool: pg.Pool, f: ExecutionFixture, directory: string, state: string, worker: any, network: { cut: boolean };
  let clients: { HybridTransport: any; CloudWorker: any; FakeDriver: any };
  let drivers: any[], begins: Array<{ userMessageId: string; status: number; reply: any }>, failures: string[];
  /** Runs before a begin reaches the server, so a test can end or stop a turn exactly there. */
  let beforeBegin: ((userMessageId: string) => Promise<void>) | undefined;
  /** What becomes of the worker's report that a steer was declined: "refused" as by an older control plane (and as an
   * older worker, which sends none), "unanswered" when the server's first reply is lost. */
  let report: "answered" | "unanswered" | "refused";
  /** Runs before that report reaches the server. */
  let beforeReport: (() => Promise<void>) | undefined;
  /** The first begin of this message stays on its way: the worker asks again, and `arrive` brings the first one in. */
  let delayed: string | undefined, arrive: () => Promise<Response>;
  /** Ends a steer that its agent never answers. */
  let release: (() => void) | undefined;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 });
    clients = { ...await import(new URL("apps/cloud-worker/src/hybrid-transport.ts", root).href),
      ...await import(new URL("apps/cloud-worker/src/worker.ts", root).href),
      ...await import(new URL("apps/cloud-worker/src/__tests__/worker-fixtures.ts", root).href) };
  });
  const start = async () => {
    const own = network = { cut: false };
    const tokenFile = join(directory, "token"), checkoutPath = join(directory, "checkout"), homeDirectory = join(directory, "home");
    await writeFile(tokenFile, f.token, { mode: 0o600 });
    const transport = new clients.HybridTransport({ apiUrl: "https://api.example.test", workspaceId: f.workspace.id, tokenFile, port: 0, runtimeSha256: "b".repeat(64),
      publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()],
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init), path = new URL(request.url).pathname;
        if (!path.startsWith("/v2/cloud/worker/")) return f.fetcher(input, init);
        if (own.cut) throw new TypeError("This process is gone");
        const body = path.endsWith("/prompts/begin") ? await request.clone().json() as { userMessageId: string } : undefined;
        if (body && body.userMessageId === delayed) {
          delayed = undefined; const late = request.clone(); arrive = async () => f.app.fetch(late);
          throw new TypeError("No answer in time");
        }
        if (body) await beforeBegin?.(body.userMessageId);
        const declined = path.endsWith("/prompts/ack") && "declinedDispatchId" in await request.clone().json() as object;
        if (declined && report === "refused") return Response.json({ error: { code: "invalid_request" } }, { status: 400 });
        if (declined) { await beforeReport?.(); beforeReport = undefined; }
        const response = await f.app.fetch(request);
        if (declined && report === "unanswered") { report = "answered"; throw new TypeError("The answer was lost"); }
        if (body) begins.push({ userMessageId: body.userMessageId, status: response.status, reply: await response.clone().json() });
        return response;
      } });
    const open = transport.start.bind(transport);
    transport.start = (handlers: any) => open({ open: () => handlers.open(), close: () => handlers.close(), stop: (...args: unknown[]) => handlers.stop?.(...args),
      frame: (frame: any) => handlers.frame(frame.t === "config" ? { ...frame, workspace: { ...frame.workspace, checkoutPath } } : frame) });
    const driver = () => { const value = new clients.FakeDriver(); drivers.push(value); return value; };
    worker = new clients.CloudWorker({ directory: state, homeDirectory, transport, workspaceId: f.workspace.id, sharedMemory: join(directory, "shm"),
      githubFetch: async () => new Response(null, { status: 200 }), prepareCheckout: async () => ({ createdBranch: true }), bootClean: async () => 0,
      log: (line: string) => { if (line.startsWith("turn")) failures.push(line); }, drivers: { claude: driver, codex: driver, cursor: driver } });
    worker.start();
  };
  /** The process dies as it is: its disk stays, and nothing it does afterwards reaches the server. */
  const crash = async () => {
    network.cut = true;
    const next = `${state}-next`;
    await cp(state, next, { recursive: true, filter: path => !path.endsWith(".tmp") }); state = next;
    release?.(); await worker.dispose();
  };
  beforeEach(async () => {
    drivers = []; begins = []; failures = []; beforeBegin = beforeReport = release = delayed = undefined; report = "answered";
    directory = await mkdtemp(join(tmpdir(), "late-follow-up-")); state = join(directory, "state");
    await mkdir(state);
    await mkdir(join(directory, "home")); await mkdir(join(directory, "checkout"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], { cwd: join(directory, "checkout") });
    git("init", "-q", "-b", "work"); git("commit", "-q", "--allow-empty", "-m", "Initial");
    f = await executionFixture(pool); await f.activate();
  });
  afterEach(async () => {
    await worker?.dispose(); worker = undefined; await f?.close();
    await rm(directory, { recursive: true, force: true });
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  });
  afterAll(() => pool.end());

  const picture = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
  const message = (text: string, provider: Provider, extra: Record<string, unknown> = {}) => f.prompt(randomUUID(), {
    agentId: provider, model: cloudAgentModels(provider)[0], effort: "low", prompt: [{ type: "text", text }], ...extra });
  const send = async (input: ReturnType<typeof message>, user: AuthedUser) => { expect((await f.send(input as never, user)).status).toBe(201); return input.userMessageId; };
  const row = async (id: string) => (await pool.query(`SELECT state,dispatch_id,execution_context_id,execution_parent_context_id,cancel_requested
    FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND user_message_id=$2`, [f.workspace.id, id])).rows[0];
  const texts = (kind: "prompts" | "steers") => drivers.flatMap(driver => driver[kind].map((content: any[]) => content.map(part => part.text ?? part.type)
    .filter(text => !/^Message from .+:$/.test(text.trim())).join(" ")));
  const until = (read: () => unknown) => expect.poll(read, { timeout: 8_000, interval: 10 });
  const current = () => drivers.findLast(driver => !driver.disposed);

  const late = (provider: Provider = "claude") => message("late", provider, { mode: "steer", prompt: [{ type: "text", text: "late" }, picture] });
  const stop = async (user: AuthedUser, throughEpoch = "0") => expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/prompts/stop`, "POST",
    { chatId: "chat", throughEpoch }, user, { "X-Zeros-Team-Sharing": "1" })).status).toBe(200);
  /** A runs; B is handed to it, and its agent says that the turn is over. */
  const declined = async (user = f.creator, provider: Provider = "claude", on: { arrivesLate?: boolean; state?: string } = {}) => {
    await f.login(f.creator, provider); await start();
    const first = await send(message("first", provider), user);
    await until(() => texts("prompts")).toEqual(["first"]);
    current().steerResult = "queued";
    const input = late(provider);
    if (on.arrivesLate) delayed = input.userMessageId;
    const second = await send(input, user);
    await until(() => texts("steers")).toEqual(["late image"]);
    // Reported at once: it waits on the server like any other message. Without the report it stays linked to the turn.
    if (report === "refused") expect(await row(second)).toMatchObject({ state: "dispatching", execution_parent_context_id: expect.any(String) });
    else await until(() => row(second)).toEqual({ state: on.state ?? "inboxed", dispatch_id: null, execution_context_id: null, execution_parent_context_id: null,
      cancel_requested: on.state === "cancelled" });
    return { first, second };
  };
  const runsNext = async (id: string) => {
    await until(() => texts("prompts")).toEqual(["first", "late image"]);
    expect(await row(id)).toMatchObject({ state: "dispatching", execution_parent_context_id: null });
    current().complete();
    await until(async () => (await row(id)).state).toBe("completed");
    expect(texts("prompts")).toEqual(["first", "late image"]);
    expect(failures).toEqual([]);
  };
  /** The chat goes on: the next message is not held up. */
  const goesOn = async (user = f.creator, before = ["first", "late image"]) => {
    const next = await send(message("next", "claude"), user);
    await until(() => texts("prompts")).toEqual([...before, "next"]);
    current().complete();
    await until(async () => (await row(next)).state).toBe("completed");
  };
  /** Longer than the worker needs to begin a waiting message. */
  const settle = () => new Promise(resolve => setTimeout(resolve, 1_500));

  it.each((["claude", "codex", "cursor"] as const).flatMap(provider => (["creator", "member"] as const).flatMap(who =>
    (["answered", "refused"] as const).map(reported => ({ provider, who, reported })))))(
    "starts as the next turn by itself, once ($provider, $who, report $reported)", async ({ provider, who, reported }) => {
      report = reported;
      const { first, second } = await declined(who === "creator" ? f.creator : f.viewer, provider);
      current().complete();
      await runsNext(second);
      expect((await row(first)).state).toBe("completed");
    });

  it("starts as the next turn when the running one ends while the hand-over is on its way", async () => {
    await f.login(); await start();
    const first = await send(message("first", "claude"), f.creator);
    await until(() => texts("prompts")).toEqual(["first"]);
    const second = late();
    beforeBegin = async id => { if (id === second.userMessageId) { beforeBegin = undefined; current().complete(); } };
    await send(second, f.creator);
    await runsNext(second.userMessageId);
    expect(texts("steers")).toEqual([]);
    expect((await row(first)).state).toBe("completed");
  });

  it("starts as the next turn, once, when the answer to its report is lost", async () => {
    report = "unanswered";
    const { second } = await declined();
    current().complete();
    await runsNext(second);
  });

  it.each(["answered", "refused"] as const)("starts as the next turn after the running one failed (report %s)", async reported => {
    report = reported;
    const { first, second } = await declined();
    current().fail();
    await until(() => texts("prompts")).toEqual(["first", "late image"]);
    current().complete();
    await until(async () => (await row(second)).state).toBe("completed");
    expect((await row(first)).state).toBe("failed");
    expect(failures).toHaveLength(1);
  });

  it.each(["answered", "refused"] as const)("continues in the turn's own process while its background work runs (report %s)", async reported => {
    report = reported;
    const { second } = await declined();
    current().emit({ sessionUpdate: "background_tasks_update", tasks: [
      { taskId: "server", taskType: "local_bash", name: "Dev server", command: "npm run dev", startedAt: 1, updatedAt: 1 }], waiting: true, activity: { state: "idle", startedAt: 1 } });
    current().complete();
    await until(() => texts("prompts")).toEqual(["first", "late image"]);
    expect(drivers).toHaveLength(1);
    expect(begins.at(-1)).toMatchObject({ userMessageId: second, status: 200, reply: { mode: "follow-up" } });
    current().complete();
    await until(async () => (await row(second)).state).toBe("completed");
    expect(failures).toEqual([]);
  });

  it.each([
    { when: "while the turn runs", reported: "answered" }, { when: "while the turn runs", reported: "refused" },
    { when: "at the second hand-over", reported: "answered" }, { when: "at the second hand-over", reported: "refused" },
  ] as const)("never starts after Stop ($when, report $reported)", async ({ when, reported }) => {
    report = reported;
    const { second } = await declined(f.viewer);
    if (when === "while the turn runs") await stop(f.viewer);
    else { beforeBegin = async () => { beforeBegin = undefined; await stop(f.viewer); }; current().complete(); }
    await until(async () => (await row(second)).state).toBe("cancelled");
    await settle();
    expect(texts("prompts")).toEqual(["first"]);
    expect(failures).toEqual([]);
  });

  it.each([{ who: "creator", reported: "answered" }, { who: "member", reported: "answered" }, { who: "member", reported: "unanswered" }] as const)(
    "starts by itself, once, after the worker restarted in between ($who, report $reported)", async ({ who, reported }) => {
    report = reported;
    const { first, second } = await declined(who === "creator" ? f.creator : f.viewer);
    await crash(); await start();
    await runsNext(second);
    expect((await row(first)).state).toBe("interrupted");
  });

  it("ends as interrupted, for its sender to send again, when the worker dies before the server knows", async () => {
    report = "refused";
    const { second } = await declined();
    await crash(); await start();
    await until(async () => (await row(second)).state).toBe("interrupted");
    await settle();
    expect(texts("prompts")).toEqual(["first"]);
  });

  it("does not start after a restart when Stop came first", async () => {
    const { second } = await declined();
    await crash(); await stop(f.creator); await start();
    await until(async () => (await row(second)).state).toBe("cancelled");
    await settle();
    expect(texts("prompts")).toEqual(["first"]);
  });

  it("leaves a follow-up that its agent may have read interrupted after a restart", async () => {
    await f.login(); await start();
    await send(message("first", "claude"), f.creator);
    await until(() => texts("prompts")).toEqual(["first"]);
    current().steerResult = new Promise(resolve => { release = () => resolve("interrupted"); });
    const second = await send(late(), f.creator);
    await until(() => texts("steers")).toEqual(["late image"]);
    await crash(); await start();
    await until(async () => (await row(second)).state).toBe("interrupted");
    await settle();
    expect(texts("prompts")).toEqual(["first"]);
  });

  it.each([{ restart: false }, { restart: true }])("refuses a hand-over that arrives after its message was declined (restart: $restart)", async ({ restart }) => {
    const { second } = await declined(f.viewer, "claude", { arrivesLate: true });
    expect((await arrive()).status).toBe(409);
    expect(await row(second)).toMatchObject({ state: "inboxed", dispatch_id: null });
    if (restart) { await crash(); await start(); } else current().complete();
    await runsNext(second);
    await goesOn();
  });

  it.each(["answered", "unanswered"] as const)("refuses a hand-over that arrives once the turn is over (report %s)", async reported => {
    report = reported;
    const { second } = await declined(f.creator, "claude", { arrivesLate: true });
    let status = 0;
    beforeBegin = async () => { beforeBegin = undefined; status = (await arrive()).status; };
    current().complete();
    await runsNext(second);
    expect(status).toBe(409);
    await goesOn();
  });

  it("lets the turn end while its report has no answer yet, and starts the message only then", async () => {
    const answer = Promise.withResolvers<void>();
    await f.login(); await start();
    const first = await send(message("first", "claude"), f.creator);
    await until(() => texts("prompts")).toEqual(["first"]);
    current().steerResult = "queued";
    beforeReport = () => answer.promise;
    const second = await send(late(), f.creator);
    await until(() => texts("steers")).toEqual(["late image"]);
    current().complete();
    await until(async () => (await row(first)).state).toBe("completed");
    await settle();
    expect(begins.filter(begin => begin.userMessageId === second)).toHaveLength(1);
    answer.resolve();
    await runsNext(second);
  });

  it("never starts after a Stop that comes while its report has no answer yet", async () => {
    const answer = Promise.withResolvers<void>();
    await f.login(); await start();
    const first = await send(message("first", "claude"), f.viewer);
    await until(() => texts("prompts")).toEqual(["first"]);
    current().steerResult = "queued";
    beforeReport = () => answer.promise;
    const second = await send(late(), f.viewer);
    await until(() => texts("steers")).toEqual(["late image"]);
    current().complete();
    await until(async () => (await row(first)).state).toBe("completed");
    await stop(f.viewer);
    await until(async () => (await pool.query("SELECT stop_acked_epoch=epoch AS done FROM cloud_v2_prompt_chats WHERE workspace_id=$1", [f.workspace.id])).rows[0].done).toBe(true);
    answer.resolve();
    await until(async () => (await row(second)).state).toBe("cancelled");
    await settle();
    expect(texts("prompts")).toEqual(["first"]);
    expect(failures).toEqual([]);
    await goesOn(f.viewer, ["first"]);
  });

  it.each(["while the turn runs", "after the turn"] as const)("holds up no other message when it was stopped and its report never gets an answer (stopped %s)", async when => {
    const answer = Promise.withResolvers<void>();
    await f.login(); await start();
    const first = await send(message("first", "claude"), f.viewer);
    await until(() => texts("prompts")).toEqual(["first"]);
    current().steerResult = "queued";
    beforeReport = () => answer.promise;
    const second = await send(late(), f.viewer);
    await until(() => texts("steers")).toEqual(["late image"]);
    if (when === "after the turn") {
      current().complete();
      await until(async () => (await row(first)).state).toBe("completed");
      await settle();
    }
    await stop(f.viewer);
    await until(async () => (await row(second)).state).toBe("cancelled");
    try { await goesOn(f.viewer, ["first"]); } finally { answer.resolve(); }
    expect(begins.filter(begin => begin.userMessageId === second)).toHaveLength(1);
    expect(failures).toEqual([]);
  });

  it("runs once when its first hand-over arrives after the turn, but before its report", async () => {
    const answer = Promise.withResolvers<void>();
    await f.login(); await start();
    const first = await send(message("first", "claude"), f.creator);
    await until(() => texts("prompts")).toEqual(["first"]);
    current().steerResult = "queued";
    beforeReport = () => answer.promise;
    const second = late(); delayed = second.userMessageId;
    await send(second, f.creator);
    await until(() => texts("steers")).toEqual(["late image"]);
    current().complete();
    await until(async () => (await pool.query("SELECT c.state FROM cloud_v2_execution_contexts c WHERE c.workspace_id=$1 AND c.user_message_id=$2", [f.workspace.id, first])).rows[0].state).toBe("retired");
    expect((await arrive()).status).toBe(200);
    answer.resolve();
    await runsNext(second.userMessageId);
    await goesOn();
  });

  const leave = async () => {
    await withSystemTx(pool, tx => tx.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]));
    await f.cp.execution.maintenance.workspace(f.workspace.id);
    await withSystemTx(pool, tx => tx.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [f.organizationId, f.viewer.id]));
  };
  it.each(["answered", "unanswered", "refused"] as const)("never starts for a member who was removed and came back in between (report %s)", async reported => {
    report = reported; beforeReport = leave;
    const { first, second } = await declined(f.viewer, "claude", { state: "cancelled" });
    if (reported === "refused") await leave();
    current().complete();
    await until(async () => (await row(first)).state).toBe("completed");
    await until(async () => (await row(second)).state).toBe("cancelled");
    await settle();
    expect(texts("prompts")).toEqual(["first"]);
    expect(failures).toEqual([]);
    await goesOn(f.viewer, ["first"]);
  });

  it.each(["answered", "refused"] as const)("still starts for a member who signed out on a device in between (report %s)", async reported => {
    report = reported;
    const signOut = async () => { await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=clock_timestamp() WHERE provider_session_id=$1", [f.viewer.authentication!.sessionId]);
      await f.cp.execution.maintenance.workspace(f.workspace.id); };
    beforeReport = signOut;
    const { second } = await declined(f.viewer);
    if (reported === "refused") await signOut();
    current().complete();
    await runsNext(second);
  });
});
