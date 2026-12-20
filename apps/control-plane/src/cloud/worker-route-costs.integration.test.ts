import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { observeTransactionTiming } from "../request-timing.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

// Database transactions per worker request. A change that adds one must change these numbers on purpose.
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("worker route transaction costs", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  const features = () => `${f.features},history-replace-v1,history-digest-v1,chat-edit-v1,history-batch-v1,turn-events-v1,message-authority-v1,push-signals-v1,workspace-environment-reload-v1`;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    await f.login(f.creator, "codex"); await f.activate();
    expect((await f.hello(features())).status).toBe(200);
  });
  afterEach(async () => { await f?.close(); });

  const cost = async (run: () => Promise<Response>) => {
    let transactions = -1;
    const response = await observeTransactionTiming(run, summary => { transactions = summary.transactions; });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    return { transactions, response };
  };
  const pull = () => f.worker("prompts/pull", { waitMs: 0, held: [] }, { features: features() });

  it("pulls in one transaction, a boot's first pull included", async () => {
    expect((await cost(pull)).transactions).toBe(1);
    expect((await cost(pull)).transactions).toBe(1);
    expect((await cost(pull)).transactions).toBe(1);
  });

  it("acks, begins and writes a history batch in one transaction each", async () => {
    const input = f.prompt(randomUUID(), { agentId: "codex" });
    expect((await f.send(input)).status).toBeLessThan(300);
    const delivery = (await (await pull()).json()).prompts[0];
    expect((await cost(() => f.worker("prompts/ack", { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId }, { features: features() }))).transactions).toBe(1);
    const begin = { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId, dispatchId: randomUUID() };
    expect((await cost(() => f.worker("prompts/begin", begin, { features: features() }))).transactions).toBe(1);
    const row = { msgId: "answer", kind: "text", payload: JSON.stringify({ text: "answer" }), createdAt: 1 };
    expect((await cost(() => f.worker("history/batch", { bootId: f.boot, sequence: 1, frames: [{ chats: [{ id: "chat" }] }, { messages: { chatId: "chat", rows: [row] } }], events: [] },
      { features: features() }))).transactions).toBe(1);
  });

  it("reports activity in two transactions in active mode and answers an environment reload in one", async () => {
    // The session read and active mark share one; the login refresh stays its own serializable transaction.
    expect((await cost(() => f.worker("activity", { idle: true }, { features: features() }))).transactions).toBe(2);
    expect((await cost(() => f.worker("environment-reload", { known: [], waitMs: 0 }, { features: features() }))).transactions).toBe(1);
  });
});

suite("worker route transaction costs (legacy workspace)", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  const features = () => `${f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",")},workspace-environment-reload-v1`;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    expect((await f.hello(features())).status).toBe(200);
  });
  afterEach(async () => { await f?.close(); });

  it("reads an environment reload in one transaction", async () => {
    const reload = async () => {
      let transactions = -1;
      const response = await observeTransactionTiming(() => f.worker("environment-reload", { known: [], waitMs: 0 }, { features: features() }),
        summary => { transactions = summary.transactions; });
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toEqual({ updates: [] });
      return transactions;
    };
    expect(await reload()).toBe(1);
    expect(await reload()).toBe(1);
  });
});

suite("environment reload long poll cost (legacy workspace)", () => {
  let pool: pg.Pool, listeners: pg.Pool, f: ExecutionFixture;
  const features = () => `${f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",")},workspace-environment-reload-v1`;
  // This suite's LISTEN session is named, so ending it never touches another file's session in the shared database.
  const listenerName = `environment-reload-cost-${randomUUID().slice(0, 8)}`;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 });
    listeners = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, application_name: listenerName });
  });
  afterAll(async () => { await pool.end(); await listeners.end(); });
  afterEach(async () => { await f?.close(); });
  /** `proofMs`: the listener's shared deliveryProof beat, set through the worker-session cache in shadow. */
  const setup = async (environmentReloadQuiet: boolean, options: { listenerPool?: pg.Pool; proofMs?: number } = {}) => {
    f = await executionFixture(pool, { teamOwnership: true, environmentReloadQuiet, listenerPool: options.listenerPool ?? listeners,
      ...(options.proofMs ? { workerSessionCache: "shadow" as const, workerSessionHeartbeatMs: options.proofMs } : {}) });
    await f.cp.loginChanges.start();
    expect((await f.hello(features())).status).toBe(200);
    // Quiet only once the session is proven to hear: until then a poll that runs out reads again.
    if (environmentReloadQuiet) await expect.poll(() => held(50), { timeout: 15_000 }).toBe(1);
  };
  /** One held poll's transactions; `during` runs while it waits. */
  const held = async (waitMs: number, during?: () => Promise<void>) => {
    let transactions = -1;
    const response = await observeTransactionTiming(async () => {
      const pending = f.worker("environment-reload", { known: [], waitMs }, { features: features() });
      if (during) { await new Promise(resolve => setTimeout(resolve, 150)); await during(); }
      return pending;
    }, summary => { transactions = summary.transactions; });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({ updates: [] });
    return transactions;
  };
  const notify = () => pool.query("SELECT pg_notify('zeros_cloud_environment_reload',$1)", [f.workspace.id]).then(() => {});

  it("reads twice when a held poll runs out with the flag off (today)", async () => {
    await setup(false);
    expect(await held(400)).toBe(2);
  });

  it("answers a held poll that runs out with no wake in one transaction, under a healthy LISTEN session", async () => {
    await setup(true);
    expect(await held(400)).toBe(1);
    expect(await held(400)).toBe(1);
  });

  it("reads again after a reload notice, which ends the wait early", { timeout: 30_000 }, async () => {
    await setup(true);
    const started = Date.now();
    expect(await held(20_000, notify)).toBe(2);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("reads again when the LISTEN session goes deaf with its socket up, during the wait or before it", { timeout: 30_000 }, async () => {
    // A pool of its own: a replaced deaf session backs off the next replacement on the same listener.
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, application_name: `${listenerName}-deaf` });
    const sessions: pg.PoolClient[] = [];
    own.on("acquire", client => sessions.push(client));
    try {
      await setup(true, { listenerPool: own, proofMs: 300 });
      const started = Date.now();
      // Deaf, a notice would be lost; losing proof (three beats) wakes the held poll to read again.
      expect(await held(10_000, async () => { await sessions.at(-1)!.query("UNLISTEN *"); })).toBe(2);
      expect(Date.now() - started).toBeLessThan(3_000);
      // Replaced and proven again: quiet once more.
      await expect.poll(() => held(50), { timeout: 10_000 }).toBe(1);
      expect(sessions.length).toBeGreaterThan(1);
      // Deaf again: the replacement backs off, so the session stays deaf. A poll that starts after proof lapsed is not
      // quiet: it reads again when it runs out.
      await sessions.at(-1)!.query("UNLISTEN *");
      await new Promise(resolve => setTimeout(resolve, 1_500));
      expect(await held(400)).toBe(2);
    } finally { await f.close(); await own.end(); }
  });

  it("reads again when the LISTEN session is lost during the wait, or was not listening", async () => {
    await setup(true);
    // A lost connection, as the database or network would end it: the session's disconnect wakes the held poll.
    const lose = async () => {
      const ended = await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname=current_database() AND application_name=$1 AND query ILIKE '%LISTEN %zeros_cloud_environment_reload%'`, [listenerName]);
      expect(ended.rowCount).toBe(1);
    };
    const started = Date.now();
    expect(await held(20_000, lose)).toBe(2);
    expect(Date.now() - started).toBeLessThan(10_000);
    // Stopped, the session is not listening when the next poll starts.
    await f.cp.loginChanges.stop();
    expect(await held(400)).toBe(2);
  }, 30_000);
});

// A creator workspace's GitHub credential: the session and authority read, then one recheck after GitHub's answers.
suite("worker GitHub credential (legacy workspace)", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  const features = () => `${f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",")},github-token-hold-v1`;
  const request = () => f.worker("github-token", { purpose: "git" }, { features: features() });
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    expect((await f.hello(features())).status).toBe(200);
    expect((await request()).status).toBe(200);
  });
  afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await f?.close(); });
  /** Runs `change` once GitHub is asked for the branches, after the authority read and before the final recheck. A
   * change that fails fails the test (its rejection would otherwise surface as a GitHub failure). */
  let changed: Promise<unknown> | undefined, warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { changed = undefined; warn = vi.spyOn(console, "warn"); });
  const during = (change: () => Promise<unknown>) => {
    const answer = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (value, init) => {
      if (new URL(String(value)).pathname.endsWith("/branches")) {
        f.fetcher.mockImplementation(answer);
        changed = change();
        await changed.catch(() => {});
      }
      return answer(value, init);
    });
  };
  /** A 409 refusal's logged cause: the recheck's own error, not a GitHub failure. */
  const refusedCause = async (response: Response) => {
    await changed;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "github_token_unavailable" } });
    return (warn.mock.calls.find(([message]) => message === "[cloud-v2] GitHub credential unavailable")?.[1] as { cause?: string } | undefined)?.cause;
  };
  const cost = async () => {
    let transactions = -1;
    const response = await observeTransactionTiming(request, summary => { transactions = summary.transactions; });
    return { transactions, response };
  };

  it("grants the creator's credential in two transactions, minutes later too", async () => {
    const first = await cost();
    expect(first.transactions).toBe(2);
    expect(await first.response.json()).toMatchObject({ token: `synthetic-${f.creator.id}` });
    // Minutes later the in-memory source lease has run out while the stored verification is still fresh (the workspace's
    // other source checks renew it; Run 11's 11-transaction requests). A due verification is the last case below.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 9 * 60_000 });
    const later = await cost();
    expect(later.response.status).toBe(200);
    expect(later.transactions).toBe(2);
  });

  it("grants a github-token-hold-v2 worker two hours in the same two transactions, where v1 gets 15 minutes", async () => {
    const at = Date.now();
    expect((await (await request()).json()).expiresAt).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
    let transactions = -1;
    const response = await observeTransactionTiming(() => f.worker("github-token", { purpose: "git" }, { features: `${features()},github-token-hold-v2` }),
      summary => { transactions = summary.transactions; });
    expect(transactions).toBe(2);
    // The fixture's PAT never expires: the grant is the full two-hour hold, ten times fewer requests than v1's.
    expect((await response.json()).expiresAt).toBeGreaterThanOrEqual(at + 2 * 60 * 60_000);
  });

  it("refuses a credential whose GitHub connection changed while GitHub was asked", async () => {
    during(() => pool.query("UPDATE cloud_github_credentials SET generation=gen_random_uuid() WHERE owner_user_id=$1", [f.creator.id]));
    expect(await refusedCause((await cost()).response)).toBe("github_authorization_changed");
  });

  it("refuses a credential whose source denial was recorded while GitHub was asked", async () => {
    during(() => pool.query("UPDATE cloud_github_source_verifications SET failure_code='github_repository_unavailable',failure_status=404 WHERE owner_user_id=$1", [f.creator.id]));
    expect(await refusedCause((await cost()).response)).toBe("github_verification_expired");
  });

  it.each([
    ["the workspace's access changed", () => pool.query("UPDATE cloud_v2_workspaces SET access_epoch=access_epoch+1 WHERE id=$1", [f.workspace.id])],
    ["the creator left the organization", () => pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.creator.id])],
    ["the worker's token was replaced", () => f.cp.store.rotateWorkerToken(f.workspace.id)],
  ])("refuses the worker when %s while GitHub was asked", async (_name, change) => {
    during(change);
    const { response } = await cost();
    await changed;
    expect(response.status).toBe(401);
    expect(JSON.stringify(await response.json())).not.toContain("synthetic-");
  });

  describe("once the stored verification is past its grace", () => {
    // The request verifies the source itself, then reads its authority again through the worker's session.
    const expire = async () => {
      await pool.query("UPDATE cloud_github_source_verifications SET verified_at=clock_timestamp()-interval '2 hours' WHERE owner_user_id=$1", [f.creator.id]);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60 * 60_000 });
    };

    it("verifies the source and grants through the session's own reads", async () => {
      await expire();
      const { response } = await cost();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ token: `synthetic-${f.creator.id}` });
      expect((await pool.query("SELECT verified_at > clock_timestamp()-interval '1 minute' AS fresh FROM cloud_github_source_verifications WHERE owner_user_id=$1",
        [f.creator.id])).rows).toEqual([{ fresh: true }]);
    });

    it("refuses the worker when its access changed while the source was verified", async () => {
      await expire();
      during(() => pool.query("UPDATE cloud_v2_workspaces SET access_epoch=access_epoch+1 WHERE id=$1", [f.workspace.id]));
      const { response } = await cost();
      await changed;
      expect(response.status).toBe(401);
      expect(JSON.stringify(await response.json())).not.toContain("synthetic-");
    });

    it("records no positive for a GitHub connection that changed while the source was verified", async () => {
      await expire();
      during(() => pool.query("UPDATE cloud_github_credentials SET generation=gen_random_uuid() WHERE owner_user_id=$1", [f.creator.id]));
      const { response } = await cost();
      await changed;
      expect(response.status).toBe(409);
      expect(JSON.stringify(await response.json())).not.toContain("synthetic-");
      expect((await pool.query("SELECT verified_at > clock_timestamp()-interval '1 minute' AS fresh FROM cloud_github_source_verifications WHERE owner_user_id=$1",
        [f.creator.id])).rows).not.toContainEqual({ fresh: true });
    });
  });

  it("renews a source verification that is due through the source lease and still grants", async () => {
    await pool.query("UPDATE cloud_github_source_verifications SET verified_at=verified_at-interval '9 minutes' WHERE owner_user_id=$1", [f.creator.id]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 9 * 60_000 });
    const { response, transactions } = await cost();
    expect(response.status).toBe(200);
    expect(transactions).toBeGreaterThan(2);
    // The lease renews in the background while the previous verification still admits the request.
    await expect.poll(async () => (await pool.query("SELECT verified_at > clock_timestamp()-interval '1 minute' AS fresh FROM cloud_github_source_verifications WHERE owner_user_id=$1", [f.creator.id])).rows)
      .toEqual([{ fresh: true }]);
  });
});

// prompt-begin-ack-v1: a delivery is begun without an ack; a long poll that runs out with nothing to offer reads once.
suite("worker prompt inbox costs", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  afterEach(async () => { await f?.close(); });
  const setup = async (mode: "legacy" | "active", extra = "") => {
    f = await executionFixture(pool, { teamOwnership: true });
    const base = mode === "active" ? f.features : f.features.split(",").filter(value => value !== "acting-user-v1").join(",");
    if (mode === "active") { await f.login(f.creator, "codex"); await f.activate(); }
    const features = `${base},push-signals-v1,chat-edit-v1${extra}`;
    expect((await f.hello(features)).status).toBe(200);
    return features;
  };
  const cost = async (run: () => Promise<Response>) => {
    let transactions = -1;
    const response = await observeTransactionTiming(run, summary => { transactions = summary.transactions; });
    return { transactions, response };
  };
  const delivered = async (features: string, input = f.prompt(randomUUID(), { agentId: "codex" })) => {
    expect((await f.send(input)).status).toBeLessThan(300);
    const reply = await (await f.worker("prompts/pull", { waitMs: 0, held: [] }, { features })).json();
    return { input, reply, deliveryId: reply.prompts[0].deliveryId as string };
  };

  it.each(["legacy", "active"] as const)("begins a pulled delivery without an ack in one transaction (%s)", async mode => {
    const features = await setup(mode, ",prompt-begin-ack-v1");
    const { input, reply, deliveryId } = await delivered(features);
    expect(reply.beginAcks).toBe(true);
    const begun = await cost(() => f.worker("prompts/begin", { userMessageId: input.userMessageId, deliveryId, dispatchId: randomUUID() }, { features }));
    expect(begun.response.status, await begun.response.clone().text()).toBe(200);
    expect(begun.transactions).toBe(1);
    expect((await pool.query("SELECT state FROM cloud_v2_prompt_outbox WHERE user_message_id=$1", [input.userMessageId])).rows[0].state).toBe("dispatching");
  });

  it.each(["legacy", "active"] as const)("still requires the ack from a worker that does not advertise it (%s)", async mode => {
    const features = await setup(mode);
    const { input, reply, deliveryId } = await delivered(features);
    expect(reply).not.toHaveProperty("beginAcks");
    const begin = { userMessageId: input.userMessageId, deliveryId, dispatchId: randomUUID() };
    const refused = await f.worker("prompts/begin", begin, { features });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe("prompt_inbox_required");
    expect((await f.worker("prompts/ack", { userMessageId: input.userMessageId, deliveryId }, { features })).status).toBe(200);
    expect((await f.worker("prompts/begin", begin, { features })).status).toBe(200);
  });

  it("refuses a begin that names another delivery, even when it acknowledges", async () => {
    const features = await setup("legacy", ",prompt-begin-ack-v1");
    const { input } = await delivered(features);
    const begun = await f.worker("prompts/begin", { userMessageId: input.userMessageId, deliveryId: randomUUID(), dispatchId: randomUUID() }, { features });
    expect(begun.status).toBe(409);
    expect((await pool.query("SELECT state FROM cloud_v2_prompt_outbox WHERE user_message_id=$1", [input.userMessageId])).rows[0].state).toBe("queued");
  });

  const held = (features: string, waitMs: number) => cost(() => f.worker("prompts/pull", { waitMs, held: [] }, { features }));

  it("answers a long poll that runs out with nothing to offer in one transaction", async () => {
    const features = await setup("legacy");
    const { transactions, response } = await held(features, 300);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ prompts: [], stops: [], chatEdits: [] });
    expect(transactions).toBe(1);
  });

  it("reads again when a send wakes the long poll, and delivers it", { timeout: 30_000 }, async () => {
    const features = await setup("legacy");
    const input = f.prompt(randomUUID(), { agentId: "codex" });
    const started = Date.now();
    const { transactions, response } = await cost(async () => {
      const pending = f.worker("prompts/pull", { waitMs: 20_000, held: [] }, { features });
      await new Promise(resolve => setTimeout(resolve, 150));
      expect((await f.send(input)).status).toBeLessThan(300);
      return pending;
    });
    expect(response.status).toBe(200);
    expect((await response.json()).prompts.map((item: { payload: { userMessageId: string } }) => item.payload.userMessageId)).toEqual([input.userMessageId]);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(transactions).toBeGreaterThanOrEqual(2);
  });

  it("reads again when the poll runs out while a chat edit waits for its acknowledgement", async () => {
    const features = await setup("legacy");
    const row = { id: "chat-edit" };
    await pool.query("INSERT INTO cloud_v2_chats(workspace_id,chat_id,row) VALUES($1,$2,$3)", [f.workspace.id, row.id, JSON.stringify({ id: row.id, title: "Before" })]);
    await pool.query("INSERT INTO cloud_v2_chat_edits(workspace_id,chat_id,version,title) VALUES($1,$2,1,'After')", [f.workspace.id, row.id]);
    expect((await (await f.worker("prompts/pull", { waitMs: 0, held: [] }, { features })).json()).chatEdits).toHaveLength(1);
    // Offered and not yet acknowledged: once due it is offered again with no notification, so the run-out poll reads again.
    await pool.query("UPDATE cloud_v2_chat_edits SET last_offered_at=clock_timestamp()-interval '31 seconds'");
    const { transactions, response } = await held(features, 300);
    expect(response.status).toBe(200);
    expect((await response.json()).chatEdits).toEqual([{ chatId: row.id, version: "1", title: "After" }]);
    expect(transactions).toBe(2);
  });
});

suite("worker activity cost (legacy workspace)", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => { f = await executionFixture(pool, { teamOwnership: true }); expect((await f.hello(f.features.split(",").filter(value => value !== "acting-user-v1").join(","))).status).toBe(200); });
  afterEach(async () => { await f?.close(); });
  it("reports activity in one transaction", async () => {
    let transactions = -1;
    const response = await observeTransactionTiming(() => f.worker("activity", { idle: false }, { features: f.features.split(",").filter(value => value !== "acting-user-v1").join(",") }),
      summary => { transactions = summary.transactions; });
    expect(response.status).toBe(200);
    expect(transactions).toBe(1);
  });
});

// A wake's registration: hello (bind, configuration, acceptance) and a later configuration read.
suite("worker boot transaction costs", () => {
  let pool: pg.Pool, f: ExecutionFixture | undefined;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  afterEach(async () => { await f?.close(); f = undefined; });
  const cost = async (run: () => Promise<Response>) => {
    let transactions = -1;
    const response = await observeTransactionTiming(run, summary => { transactions = summary.transactions; });
    expect(response.status, await response.clone().text()).toBe(200);
    return transactions;
  };

  it.each([
    // Legacy: the configuration also records the MCP servers it delivers (D87, recordWorkspaceMcpDelivery), one write the read-only read cannot hold.
    { mode: "legacy", hello: 12, config: 9 },
    { mode: "active", hello: 7, config: 3 },
  ])("registers a $mode boot without reading its session twice", async ({ mode, hello, config }) => {
    const fixture = f = await executionFixture(pool, { teamOwnership: true });
    await fixture.login(fixture.creator, "codex");
    if (mode === "active") await fixture.activate();
    const features = mode === "active" ? fixture.features : fixture.features.split(",").filter(feature => feature !== "acting-user-v1").join(",");
    expect(await cost(() => fixture.worker("hello", { protocol: 2, bootId: fixture.boot, runtimeSha256: "b".repeat(64) }, { features }))).toBe(hello);
    if (mode === "active") expect((await fixture.worker("execution-leases/boot-clean", { retirementId: randomUUID(), processes: 0, legacyMaterial: "none" }, { features })).ok).toBe(true);
    expect(await cost(() => fixture.worker("config", undefined, { features, method: "GET" }))).toBe(config);
  });
});
