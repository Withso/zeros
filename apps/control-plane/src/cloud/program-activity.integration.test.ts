import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CursorBackgroundShells } from "../../../cloud-worker/src/drivers/cursor/background-shells.js";
import { cursorProjectSlug } from "../../../cloud-worker/src/drivers/cursor/subagent-transcript.js";
import { ProgramActivity } from "../../../cloud-worker/src/resources/program-activity.js";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { cloudV2LifecycleDue } from "./lifecycle.js";
import { CloudV2Store } from "./store.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("program activity while a cloud workspace is unattended", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  async function age(elapsed: string) {
    await pool.query(`UPDATE cloud_v2_workspaces SET running_at=now()-$2::interval,
      active_at=now()-$2::interval,machine_person_activity_at=NULL WHERE id=$1`, [f.workspace.id, elapsed]);
  }
  async function running(enabled = true, agentProgress = false, personal = false) {
    f = await executionFixture(pool, { programActivity: enabled, agentProgress, ...(personal ? { personal } : {}) });
    await f.login();
    if (!personal) await f.activate();
    expect((await (await f.hello()).json()).programActivity).toBe(enabled ? true : undefined);
    // The fixture just booted. Let setup expire as it would during the idle period.
    await pool.query("UPDATE cloud_v2_execution_contexts SET expires_at=now() WHERE workspace_id=$1 AND kind='bootstrap'", [f.workspace.id]);
    await age("20 minutes");
  }
  async function checkStop(due: boolean, enabled = true, progress = false) {
    const before = new Date(Date.now() - 900_000), id = f.workspace.id;
    const store = enabled ? f.cp.store : new CloudV2Store(pool);
    const probe = cloudV2LifecycleDue(new Date(), progress, false, enabled);
    expect((await withSystemTx(pool, tx => tx.query(`SELECT ${probe.text} AS due`))).rows[0].due).toBe(due);
    expect((await store.idleSince(before)).some(w => w.id === id)).toBe(due);
    await store.stopIdle(id, before);
    expect((await pool.query("SELECT state, machine_person_activity_at FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0])
      .toEqual({ state: due ? "stopping" : "running", machine_person_activity_at: null });
  }
  const rows = async () => (await pool.query("SELECT xmin,program_at FROM cloud_v2_machine_activity WHERE workspace_id=$1", [f.workspace.id])).rows;
  const report = () => f.worker("program-activity", {});

  it.each([false, true])("a Cursor shell without a recorded PID after its turn depends on program activity (working=%s)", async working => {
    await running();
    const home = await mkdtemp(join(tmpdir(), "cursor-program-"));
    const shells = new CursorBackgroundShells(home, home, undefined, vi.fn());
    try {
      const folder = join(home, ".cursor", "projects", cursorProjectSlug(home), "terminals");
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, "12345.txt"), '---\ncwd: "."\ncommand: "build"\nstatus: running\n---\n');
      await shells.afterTurn();
      expect(shells.busy).toBe(false);

      // No terminal, live turn or other job. The driver still owns its child
      // in the process tree, even though Cursor cannot identify it by PID.
      let ticks = 0;
      const progress = vi.fn(), reports: ReturnType<typeof report>[] = [];
      const monitor = new ProgramActivity({
        workspaceId: f.workspace.id, terminals: () => new Map(), turn: () => undefined,
        progress, program: () => { reports.push(report()); },
      }, async () => ({ agents: new Map([[20, "chat"]]), rows: [{ pid: 21, ppid: 20, start: "1", ticks }] }));
      await monitor.sample();
      await age("14 minutes");
      await checkStop(false);
      for (const elapsed of ["15 minutes", "23 hours 59 minutes", "24 hours"]) {
        await age(elapsed);
        ticks += working ? 400 : 1;
        await monitor.sample();
        expect(reports).toHaveLength(working ? 1 : 0);
        if (working) expect((await reports.pop()!).status).toBe(200);
        await checkStop(!working || elapsed === "24 hours");
        if (!working) break;
      }
      expect(progress).not.toHaveBeenCalled();
    } finally {
      shells.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each([false, true])("protects a silent build after 20 minutes and 13 hours, never at 24 hours (personal=%s)", async personal => {
    await running(true, false, personal);
    expect((await report()).status).toBe(200);
    const marks = await rows();
    expect(marks).toHaveLength(1);
    await report();
    expect(await rows()).toEqual(marks);
    await checkStop(false);
    await age("13 hours");
    await checkStop(false);
    await age("24 hours");
    await pool.query("UPDATE cloud_v2_machine_activity SET program_at=now()-interval '1 minute'");
    const expired = await rows();
    await report();
    expect(await rows()).toEqual(expired);
    await checkStop(true);
  });
  async function agentTurn() {
    await running(true, true);
    const turn = await f.dispatch();
    expect((await f.worker("turn-lease", turn.lease)).status).toBe(200);
    const { userMessageId, dispatchId } = turn.begin;
    expect((await f.worker("prompts/outcome", { userMessageId, dispatchId, state: "accepted" })).status).toBe(200);
    return turn;
  }
  it("gives a surviving program 24 hours from the last progress of a finished agent on this boot", async () => {
    const { begin: { deliveryId } } = await agentTurn();
    await f.worker("agent-progress", { deliveryId });
    await pool.query("UPDATE cloud_v2_prompt_outbox SET state='completed',terminal_at=now() WHERE workspace_id=$1", [f.workspace.id]);
    await age("26 hours");
    const progressAge = (elapsed: string) => pool.query(
      "UPDATE cloud_v2_agent_progress SET progress_at=now()-$2::interval WHERE workspace_id=$1", [f.workspace.id, elapsed]);
    await progressAge("1 hour");
    await report();
    expect(await rows()).toHaveLength(1);
    await checkStop(false, true, true);
    const withoutAgent = new CloudV2Store(pool, undefined, undefined, undefined, false, false, true);
    expect((await withoutAgent.idleSince(new Date())).some(w => w.id === f.workspace.id)).toBe(true);
    await progressAge("24 hours");
    await checkStop(true, true, true);
  });
  it("ignores agent progress on an earlier boot when dating the program deadline", async () => {
    const { begin: { deliveryId } } = await agentTurn();
    await f.worker("agent-progress", { deliveryId });
    await pool.query("UPDATE cloud_v2_agent_progress SET worker_boot_id=gen_random_uuid() WHERE workspace_id=$1", [f.workspace.id]);
    await age("26 hours");
    await report();
    expect(await rows()).toHaveLength(0);
    await checkStop(true, true, true);
  });
  it("at 25 hours only the live delivery of a busy build can extend the turn", async () => {
    const turn = await agentTurn();
    const { deliveryId } = turn.begin;
    await age("25 hours");
    await pool.query("UPDATE cloud_v2_prompt_outbox SET updated_at=now()-interval '25 hours' WHERE workspace_id=$1", [f.workspace.id]);
    await report();
    expect(await rows()).toHaveLength(0);
    const before = new Date(Date.now() - 900_000);
    expect((await f.cp.store.idleSince(before)).some(w => w.id === f.workspace.id)).toBe(true);
    await f.worker("agent-progress", { deliveryId });
    await f.cp.store.stopIdle(f.workspace.id, before);
    const renewed = await f.worker("execution-leases/renew", { contextIds: [turn.begun.contextId] });
    expect((await renewed.json()).leases).toEqual([{ contextId: turn.begun.contextId, expiresAt: expect.any(Number) }]);
  });
  it("resumes normal sleep five minutes after the last observation", async () => {
    await running();
    await report();
    await pool.query("UPDATE cloud_v2_machine_activity SET program_at=now()-interval '5 minutes'");
    await checkStop(true);
  });
  it("ignores another boot and refuses machine timestamps", async () => {
    await running();
    expect((await f.worker("program-activity", { at: Date.now() })).status).toBe(400);
    await report();
    await pool.query("UPDATE cloud_v2_machine_activity SET program_boot_id=gen_random_uuid()");
    await checkStop(true);
  });
  it.each([false, true])("sleeps with a waiting server or an older worker (personal=%s)", async personal => {
    await running(true, false, personal);
    await checkStop(true);
  });
  it("makes no write when disabled", async () => {
    await running(false);
    await report();
    expect(await rows()).toHaveLength(0);
    await checkStop(true, false);
  });
  it("ignores an existing observation immediately after disabling", async () => {
    await running();
    await report();
    await checkStop(true, false);
  });
});
