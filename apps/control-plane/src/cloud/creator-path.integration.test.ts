import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { observeTransactionTiming } from "../request-timing.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

/** A creator (legacy) workspace's send and begin: the folded reads answer exactly as the separate ones. */
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("creator path statement folds", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(() => pool.end());
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });

  const legacyFeatures = () => f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",");
  const setup = async (mode: "off" | "shadow" | "on" = "off") => {
    f = await executionFixture(pool, { teamOwnership: true, authorityRevisionCache: mode });
    await f.login(f.creator, "codex");
    expect((await f.hello(legacyFeatures())).status).toBe(200);
    if (mode !== "off") await vi.waitFor(() => expect(f.cp.authorityRevisions?.cache.healthy()).toBe(true), { timeout: 10_000 });
  };
  const measured = async (run: () => Promise<Response>) => {
    let transactions = -1;
    const response = await observeTransactionTiming(run, summary => { transactions = summary.transactions; });
    const text = await response.text();
    return { status: response.status, code: response.status >= 300 ? (JSON.parse(text) as { error?: { code?: string } }).error?.code : undefined,
      body: text, transactions };
  };
  /** A delivered, acknowledged message ready to begin; `pull` false skips the pull that tells this process the mode. */
  const delivered = async () => {
    const input = f.prompt(randomUUID(), { agentId: "codex" });
    expect([200, 201]).toContain((await f.send(input)).status);
    const pulled = await f.worker("prompts/pull", { waitMs: 0, held: [] }, { features: legacyFeatures() });
    const delivery = (await pulled.json() as { prompts: Array<{ deliveryId: string; payload: { userMessageId: string } }> }).prompts
      .find(item => item.payload.userMessageId === input.userMessageId)!;
    expect((await f.worker("prompts/ack", { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId }, { features: legacyFeatures() })).status).toBe(200);
    return { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId, dispatchId: randomUUID() };
  };
  const begin = (value: { userMessageId: string; deliveryId: string; dispatchId: string }) =>
    measured(() => f.worker("prompts/begin", value, { features: legacyFeatures() }));
  const hold = (x: ExecutionFixture) => pool.query(`INSERT INTO organization_member_seat_periods(org_id,user_id,pro_periods,hold_periods)
    VALUES($1,$2,tstzmultirange(),tstzmultirange(tstzrange(now()-interval '1 day',NULL)))
    ON CONFLICT (org_id,user_id) DO UPDATE SET pro_periods=EXCLUDED.pro_periods, hold_periods=EXCLUDED.hold_periods`, [x.organizationId, x.creator.id]);

  describe("legacy begin", () => {
    it("begins through the outbox alone once a pull showed the mode, with the same reply and replay", async () => {
      await setup();
      const value = await delivered();
      const first = await begin(value);
      expect(first).toMatchObject({ status: 200, transactions: 1 });
      expect(JSON.parse(first.body)).toEqual({ dispatch: true, state: "dispatching" });
      const replay = await begin(value);
      expect(replay).toMatchObject({ status: 200, transactions: 1 });
      expect(JSON.parse(replay.body)).toEqual({ dispatch: true, state: "dispatching" });
    });

    it("refuses a stale dispatch and an unauthorized worker as before", async () => {
      await setup();
      const value = await delivered();
      expect((await begin({ ...value, deliveryId: randomUUID() })).code).toBe("prompt_conflict");
      const refused = await measured(() => f.worker("prompts/begin", value, { features: legacyFeatures(), boot: randomUUID() }));
      expect(refused).toMatchObject({ status: 401, code: "worker_unauthorized" });
      await hold(f);
      expect(await begin(value)).toMatchObject({ status: 401, code: "worker_unauthorized" });
    });

    it("answers with execution's begin, writing nothing through the outbox, when the workspace became active after the pull", async () => {
      await setup();
      const value = await delivered();
      await f.activate();
      const stale = await begin(value);
      // The outbox refused under the workspace lock; execution's begin answered, as an unhinted begin does.
      expect(stale.transactions).toBeGreaterThanOrEqual(2);
      const row = (await pool.query<{ state: string; dispatch_id: string | null }>(
        "SELECT state,dispatch_id FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND user_message_id=$2", [f.workspace.id, value.userMessageId])).rows[0]!;
      expect(row).toEqual({ state: "inboxed", dispatch_id: null });
      const again = await begin(value);
      expect({ status: again.status, code: again.code }).toEqual({ status: stale.status, code: stale.code });
      expect(stale.code).toBe("worker_update_required");
    });
  });

  describe("send", () => {
    const outcomes = async (mode: "off" | "on") => {
      await setup(mode);
      const send = async (user = f.creator) => measured(() => f.send(f.prompt(randomUUID(), { agentId: "codex" }), user));
      const result = { creator: await send(), viewer: await send(f.viewer), outsider: await send(f.outsider) };
      await hold(f);
      const held = await send();
      await f.close();
      return { ...result, held };
    };

    it("answers every sender as the separate checks did, with one statement fewer per check", async () => {
      const off = await outcomes("off"), on = await outcomes("on");
      for (const key of ["creator", "viewer", "outsider", "held"] as const)
        expect({ status: on[key].status, code: on[key].code }, key).toEqual({ status: off[key].status, code: off[key].code });
      expect(off.held.code).toBe("organization_member_on_hold");
      expect(on.creator.transactions).toBe(off.creator.transactions - 2);
    });

    it("refuses the creator's next send as soon as they are put on Hold", async () => {
      await setup("on");
      expect((await measured(() => f.send(f.prompt(randomUUID(), { agentId: "codex" })))).status).toBe(201);
      await hold(f);
      expect((await measured(() => f.send(f.prompt(randomUUID(), { agentId: "codex" })))).code).toBe("organization_member_on_hold");
    });

    it("reports no disagreement in shadow mode for allowed and refused sends", async () => {
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((line: unknown) => { lines.push(String(line)); });
      await setup("shadow");
      expect((await measured(() => f.send(f.prompt(randomUUID(), { agentId: "codex" })))).status).toBe(201);
      await measured(() => f.send(f.prompt(randomUUID(), { agentId: "codex" }), f.viewer));
      await hold(f);
      expect((await measured(() => f.send(f.prompt(randomUUID(), { agentId: "codex" })))).code).toBe("organization_member_on_hold");
      expect(lines.filter(line => line.includes("prompt-gate"))).toEqual([]);
    });
  });
});
