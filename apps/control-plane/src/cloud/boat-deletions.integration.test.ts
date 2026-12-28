import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { BoatCloudV2Compute, deleteBoatMachine, type BoatDeletion } from "./boat.js";
import { CloudV2DeletionReceipts } from "./boat-deletions.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const id = `bdop_${"a".repeat(32)}`, sandbox = "bx_child123";
const machine = { kind: "workspace", workspaceId: randomUUID(), organizationId: randomUUID() } as const;
const receipt = (changes: Partial<BoatDeletion> = {}): BoatDeletion => ({
  id, targetId: sandbox, status: "pending", stage: "removing", kind: "sandbox",
  requestedAt: new Date().toISOString(), completedAt: null, ...changes,
});

d("Boat deletion receipts", () => {
  let pool: pg.Pool, receipts: CloudV2DeletionReceipts;
  const warn = vi.fn(), lookup = vi.fn<BoatCloudV2Compute["deletionOperation"]>();
  const row = async () => (await pool.query(`SELECT *, extract(epoch FROM (next_check_at - now()))::int AS seconds
    FROM cloud_v2_deletion_receipts WHERE operation_id=$1`, [id])).rows[0];
  const sweep = () => receipts.sweep({ deletionOperation: lookup });
  const due = async () => {
    await pool.query("UPDATE cloud_v2_deletion_receipts SET next_check_at = now() WHERE next_check_at IS NOT NULL");
    await sweep();
  };
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    warn.mockReset(); lookup.mockReset();
    receipts = new CloudV2DeletionReceipts(pool, warn);
  });

  it("keeps the receipt independently of the owner and stops at completion, including on replay", async () => {
    const operation = receipt(), request = vi.fn().mockResolvedValue({ operation });
    const compute = new BoatCloudV2Compute({ request }, undefined, undefined, {
      channel: "alpha", recordDeletion: (op, owner) => receipts.record(op, owner),
    });
    await deleteBoatMachine(compute, sandbox, machine);
    expect(await row()).toMatchObject({ sandbox_id: sandbox, workspace_id: machine.workspaceId, org_id: machine.organizationId,
      kind: "workspace", status: "pending", requested_at: new Date(operation.requestedAt), last_checked_at: null, completed_at: null });
    expect((await row()).seconds).toBeCloseTo(300, -1);
    await sweep();
    expect(lookup).not.toHaveBeenCalled();
    const completedAt = new Date();
    lookup.mockResolvedValueOnce(receipt({ status: "completed", stage: "completed", completedAt: completedAt.toISOString() }));
    await due();
    await deleteBoatMachine(compute, sandbox, machine);
    await due();
    expect(lookup).toHaveBeenCalledExactlyOnceWith(id, sandbox);
    expect(await row()).toMatchObject({ status: "completed", completed_at: completedAt, stage: "completed", last_checked_at: expect.any(Date), next_check_at: null });
    expect(warn).not.toHaveBeenCalled();
  });

  it("retains a completed receipt even if Boat supplied no timestamp", async () => {
    await receipts.record(receipt({ status: "completed", stage: "completed", completedAt: null }), machine);
    await due();
    expect(lookup).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({ status: "completed", completed_at: null, next_check_at: null });
  });

  it("waits for the last upload, backing off to hourly even on failed requests", async () => {
    const expectedBy = new Date(Date.now() + 6 * 3_600_000);
    await receipts.record(receipt(), { kind: "base-build" });
    lookup.mockResolvedValueOnce(receipt({ status: "processing", stage: "waiting_for_uploads", expectedBy: expectedBy.toISOString() }))
      .mockRejectedValue(new Error("unreachable"));
    for (const wait of [900, 1800, 3600, 3600]) {
      await due();
      const current = await row();
      expect(current).toMatchObject({ kind: "base-build", workspace_id: null, org_id: null, stage: "waiting_for_uploads",
        status: "processing", expected_by: expectedBy, completed_at: null, alerted_at: null });
      expect(current.seconds).toBeCloseTo(wait, -1);
    }
  });

  it("ignores a late pending reply after the next worker has confirmed deletion", async () => {
    await receipts.record(receipt(), machine);
    const late = Promise.withResolvers<BoatDeletion>();
    lookup.mockReturnValueOnce(late.promise).mockResolvedValueOnce(receipt({
      status: "completed", stage: "completed", completedAt: new Date().toISOString(),
    }));
    const first = due();
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    await due();
    late.resolve(receipt());
    await first;
    expect(await row()).toMatchObject({ checks: 2, status: "completed", completed_at: expect.any(Date), next_check_at: null });
  });

  it("runs one scan at a time and drains it on shutdown", async () => {
    const pending = Promise.withResolvers<void>();
    const scan = vi.spyOn(receipts, "sweep").mockReturnValue(pending.promise);
    vi.useFakeTimers();
    try {
      const stop = receipts.start({ deletionOperation: lookup });
      await vi.advanceTimersByTimeAsync(180_000);
      expect(scan).toHaveBeenCalledOnce();
      const drained = vi.fn();
      const finished = stop().then(drained);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(drained).not.toHaveBeenCalled();
      pending.resolve();
      await finished;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(scan).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("marks an unknown receipt on 404 and never infers completion", async () => {
    await receipts.record(receipt(), { kind: "computer-build", organizationId: machine.organizationId });
    lookup.mockResolvedValue(null);
    await due(); await due();
    expect(lookup).toHaveBeenCalledOnce();
    expect(await row()).toMatchObject({ status: "unknown", workspace_id: null, org_id: machine.organizationId,
      completed_at: null, last_checked_at: expect.any(Date), next_check_at: null });
  });

  it.each(["blocked", "overdue"] as const)("flags a %s purge once and keeps checking", async reason => {
    await receipts.record(receipt(), machine);
    if (reason === "overdue") await pool.query("UPDATE cloud_v2_deletion_receipts SET requested_at=now()-interval '25 hours'");
    lookup.mockResolvedValue(receipt({ status: reason === "blocked" ? "blocked" : "processing", stage: "retrying" }));
    await due(); await due();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(await row()).toMatchObject({ alerted_at: expect.any(Date), next_check_at: expect.any(Date) });
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason));
  });

  it("warns once when Boat reports a block on acceptance, and keeps an overdue receipt visible when a read fails", async () => {
    await receipts.record(receipt({ status: "blocked" }), machine);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("blocked"));
    lookup.mockRejectedValue(new Error("unavailable"));
    await due();
    expect(warn).toHaveBeenCalledOnce();
    await receipts.record(receipt({ id: `bdop_${"b".repeat(32)}` }), machine);
    await pool.query("UPDATE cloud_v2_deletion_receipts SET requested_at=now()-interval '25 hours'");
    await due();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("overdue"));
  });

  it("claims small disjoint batches across workers, then continues with the oldest left", async () => {
    await pool.query(`INSERT INTO cloud_v2_deletion_receipts(operation_id,sandbox_id,kind,status,requested_at,next_check_at)
      SELECT 'bdop_' || lpad(i::text,32,'0'), 'bx_' || lpad(i::text,4,'0'), 'base-build','pending',now(),now()
      FROM generate_series(1,1000) i`);
    lookup.mockResolvedValue(null);
    await Promise.all([sweep(), sweep()]);
    expect(lookup).toHaveBeenCalledTimes(40);
    await sweep();
    expect(new Set(lookup.mock.calls.map(([operation]) => operation))).toHaveLength(60);
    expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_deletion_receipts WHERE status='pending'")).rows[0].n).toBe(940);
  });
});
