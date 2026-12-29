import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { executionFixture } from "./execution/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

suite("notes at each place work starts", () => {
  let pool: pg.Pool;
  const scope = new AsyncLocalStorage<string[]>(), original = pg.Client.prototype.query;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 });
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const first = args[0] as string | { text?: string };
      scope.getStore()?.push(typeof first === "string" ? first : first?.text ?? "");
      return (original as (...values: unknown[]) => unknown).apply(this, args);
    } as never;
  });
  afterAll(async () => { pg.Client.prototype.query = original; vi.unstubAllGlobals(); await pool.end(); });

  it.each([true, false])("starts notes on every server and the minute count only with lifecycle (%s)", async lifecycle => {
    const f = await executionFixture(pool, { lifecycle });
    try {
      const start = vi.spyOn(f.cp.organizationLimits, "start").mockReturnValue(async () => {});
      const stop = f.cp.startOrganizationLimits();
      expect(start).toHaveBeenCalledExactlyOnceWith({ count: lifecycle });
      await stop();
    } finally { await f.close(); }
  });

  /** Everything a person or their machine is told, with only what is new on each run made equal. */
  function words(value: string, names: Map<string, string>) {
    const name = (kind: string) => (match: string) => names.get(match) ?? names.set(match, `${kind}${names.size}`).get(match)!;
    return value.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, name("id"))
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "time").replace(/[\w-]{40,}(\.[\w-]+)*/g, "secret").replace(/"(\w*(?:At|Ms|until))":\d+/g, '"$1":0');
  }

  async function run(mode: "baseline" | "normal" | "table" | "function") {
    await resetMigratedTestDatabase(pool);
    const f = await executionFixture(pool, { teamOwnership: true });
    // Compare with the original answers by omitting the checks only in this fixture.
    if (mode === "baseline") {
      vi.spyOn(f.cp.organizationLimits, "ask").mockResolvedValue(undefined);
      vi.spyOn(f.cp.organizationLimits, "askWaking").mockResolvedValue(undefined);
    }
    f.cp.organizationLimits.askTimeoutMs = 60_000; // A busy test computer isn't a slow database.
    const id = f.workspace.id, path = `/v1/cloud-v2/workspaces/${id}`, names = new Map<string, string>();
    const steps: Record<string, { answer: string; queries: string[] }> = {};
    const step = async (name: string, act: () => Promise<unknown>, status?: number) => {
      const queries: string[] = [];
      const value = await scope.run(queries, act);
      if (status !== undefined) expect((value as Response).status, name).toBe(status);
      const answer = value instanceof Response
        ? JSON.stringify([value.status, [...value.headers].filter(([key]) => key !== "x-request-id"), await value.text()]) : JSON.stringify(value) ?? "";
      steps[name] = { answer: words(answer, names), queries };
    };
    const asleep = () => pool.query("UPDATE cloud_v2_workspaces SET state='stopped',stopped_at=clock_timestamp() WHERE id=$1", [id]);
    try {
      // Used up in every plan, counted just now.
      await pool.query(`INSERT INTO organization_cloud_usage(org_id,period_start,seconds_by_size,cloud_minutes,counted_at)
        VALUES($1,date_trunc('month',now(),'UTC'),'{}',9000000,now())`, [f.organizationId]);
      if (mode === "function") await pool.query("ALTER FUNCTION organization_work_check(uuid,jsonb,jsonb) RENAME TO unavailable_check");
      if (mode === "table") await pool.query("ALTER TABLE organization_cloud_usage RENAME TO broken_usage");
      await step("create", () => f.cp.store.createWorkspace({ id: randomUUID(), organizationId: f.organizationId, creatorUserId: f.creator.id, name: "Second",
        repository: "example/project", branch: "second", baseBranch: "main", computerBuildId: null }));
      await step("send", () => f.call(`${path}/prompts`, "POST", f.prompt()), 201);
      await step("send(again)", async () => {
        const input = f.prompt();
        await f.call(`${path}/prompts`, "POST", input);
        return f.call(`${path}/prompts`, "POST", input);
      }, 200);
      expect((await f.hello()).status).toBe(200);
      let held: string[] = [];
      await step("pull", async () => {
        const reply = await f.worker("prompts/pull", { waitMs: 0, held });
        held = (await reply.clone().json() as { prompts: { receipt: { userMessageId: string } }[] }).prompts.map(prompt => prompt.receipt.userMessageId);
        expect(held).toHaveLength(1);
        return reply;
      }, 200);
      await step("pull(nothing new)", () => f.worker("prompts/pull", { waitMs: 0, held }), 200);
      await asleep();
      await step("open", () => f.call(`${path}/connect`, "POST", { wake: true }), 200);
      await asleep();
      await step("start", () => f.call(`${path}/start`, "POST", {}), 202);
      await step("start(already starting)", () => f.call(`${path}/start`, "POST", {}), 200);
      await pool.query("UPDATE cloud_v2_workspaces SET state='stopping' WHERE id=$1", [id]);
      await step("send(while it stops)", () => f.call(`${path}/prompts`, "POST", f.prompt()), 201);
      await asleep();
      await step("wake", () => f.cp.store.prompts.wakePending());
      expect((await pool.query("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [id])).rows).toEqual([{ state: "starting" }]);
      await step("wake(nothing waits)", () => f.cp.store.prompts.wakePending());
      await f.cp.organizationLimits.writeNotes();
      const notes = (await pool.query("SELECT moment,times::int FROM organization_limit_notes ORDER BY moment")).rows as { moment: string; times: number }[];
      return { steps, notes: Object.fromEntries(notes.map(note => [note.moment, note.times])) };
    } finally {
      if (mode === "function") await pool.query("ALTER FUNCTION unavailable_check(uuid,jsonb,jsonb) RENAME TO organization_work_check");
      if (mode === "table") await pool.query("ALTER TABLE broken_usage RENAME TO organization_cloud_usage");
      await f.close();
    }
  }

  it("gives everybody the same answer, asks once at each of the six and nowhere else", async () => {
    const off = await run("baseline"), on = await run("normal");
    const asks = (queries: string[]) => queries.filter(text => text.includes("organization_work_check")).length;
    const transactions = (queries: string[]) => queries.filter(text => text.trimStart().startsWith("BEGIN")).length;

    for (const [name, step] of Object.entries(off.steps)) {
      expect(on.steps[name]!.answer, name).toBe(step.answer);
      expect(asks(step.queries), name).toBe(0);
      // Each question adds one query to the same transaction.
      expect(on.steps[name]!.queries.length - asks(on.steps[name]!.queries), name).toBe(step.queries.length);
      expect(transactions(on.steps[name]!.queries), name).toBe(transactions(step.queries));
    }
    expect(Object.fromEntries(Object.entries(on.steps).map(([name, step]) => [name, asks(step.queries)]))).toEqual({
      create: 1, send: 1, "send(again)": 1, pull: 1, "pull(nothing new)": 0, open: 1, start: 1, "start(already starting)": 0,
      "send(while it stops)": 1, wake: 1, "wake(nothing waits)": 0,
    });
    // The same again where the question can't be answered at all.
    for (const failure of ["table", "function"] as const) {
      const broken = await run(failure);
      for (const [name, step] of Object.entries(off.steps)) expect(broken.steps[name]!.answer, name).toBe(step.answer);
      expect(broken.notes).toEqual({});
    }
    expect(off.notes).toEqual({});
    expect(on.notes).toEqual({ create: 1, send: 3, pull: 1, open: 1, start: 1, wake: 1 });
  });
});
