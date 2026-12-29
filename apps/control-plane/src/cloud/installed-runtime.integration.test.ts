import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installedRuntime, requiredWakeFeatures } from "./installed-runtime.js";
import { recordReleasedRuntime } from "./released-runtimes.js";
import { teamSharingFixture } from "./team-sharing/test-fixture.js";

const current = "a".repeat(64), previous = "b".repeat(64), older = "c".repeat(64);
const features = [...requiredWakeFeatures(false)];
const read = vi.fn(async (_pin: string): Promise<readonly string[] | undefined> => features);
const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;

d("installed worker releases", () => {
  let pool: pg.Pool, id: string, select: ReturnType<typeof installedRuntime>;
  const candidate = (sha: string | null) => pool.query("UPDATE cloud_v2_workspaces SET worker_runtime_sha256=$2 WHERE id=$1", [id, sha]);
  const age = (days: number) => pool.query(`UPDATE cloud_v2_released_runtimes SET
    first_current_at=now()-interval '30 days', last_current_at=now()-$1*interval '1 day' WHERE sha256=$2`, [days, older]);
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, idleTimeoutMillis: 0 }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    const { workspace } = await teamSharingFixture(pool);
    id = workspace.id;
    read.mockReset();
    select = installedRuntime(pool, { sha256: current, previousSha256: previous }, read);
    await recordReleasedRuntime(pool, current);
    await candidate(older);
  });

  it("falls back for a project Bot when an installed release supports Claude 5.6 but skips reply reminders", async () => {
    await recordReleasedRuntime(pool, older);
    await age(6);
    const legacy = [...features, "bot-parent-v1", "agent-interactions-v1", "bot-claude-56-v1"];
    read.mockResolvedValue(legacy);
    expect(await select(id, false)).toBe(older);
    expect(await select(id, true)).toBeUndefined();
    expect(await select(id, true, { installed: older })).toBeUndefined();

    const updated = [...legacy, "bot-claude-reply-v1"];
    const compatible = installedRuntime(pool, { sha256: current }, async () => updated);
    expect(await compatible(id, true)).toBe(older);
    expect(await compatible(id, true, { sha256: older, features: new Set(legacy) })).toBeUndefined();
    expect(await compatible(id, true, { sha256: older, features: new Set(updated) })).toBe(older);
  });

  it("a new copy must have the exact release chosen for it, even during rollout", async () => {
    await pool.query("UPDATE cloud_v2_workspaces SET state='creating', worker_runtime_sha256=NULL WHERE id=$1", [id]);
    expect(await select(id, false, { sha256: previous, features: new Set(features) })).toBeUndefined();
    await recordReleasedRuntime(pool, older);
    await age(6);
    expect(await select(id, false, { installed: older })).toBe(older);
    await candidate(older);
    expect(await select(id, false, { sha256: previous, features: new Set(features) })).toBeUndefined();
    expect(await select(id, false, { sha256: older, features: new Set(features) })).toBe(older);
    await age(15);
    expect(await select(id, false, { installed: older })).toBeUndefined();
    await age(6);
    await pool.query("UPDATE cloud_v2_released_runtimes SET blocked_at=now() WHERE sha256=$1", [older]);
    expect(await select(id, false, { installed: older })).toBeUndefined();
  });

  it("checks age, membership and a new block on each call, even with a warm feature cache", async () => {
    expect(await select(id, false)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    await recordReleasedRuntime(pool, older);
    await age(15);
    expect(await select(id, false)).toBeUndefined();
    await age(13);
    expect(await select(id, false)).toBe(older);
    expect(await select(id, false, { sha256: older, features: new Set(features) })).toBe(older);
    expect(await select(id, false, { sha256: previous, features: new Set(features) })).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    await pool.query("UPDATE cloud_v2_released_runtimes SET blocked_at=now() WHERE sha256=$1", [older]);
    expect(await select(id, false, { sha256: older, features: new Set(features) })).toBeUndefined();
    await recordReleasedRuntime(pool, older);
    expect(await select(id, false)).toBeUndefined();
  });

  it("applies a date cut without restarting, including the rollout exception for a missing previous release", async () => {
    await candidate(null);
    expect(await select(id, false)).toBe(previous);
    await recordReleasedRuntime(pool, older);
    await age(5);
    await candidate(older);
    expect(await select(id, false)).toBe(older);
    await pool.query("UPDATE cloud_v2_released_runtimes SET blocked_at=now() WHERE last_current_at < now()-interval '3 days'");
    expect(await select(id, false)).toBeUndefined();
    await candidate(previous);
    expect(await select(id, false)).toBeUndefined();
    await recordReleasedRuntime(pool, previous);
    expect(await select(id, false)).toBe(previous);
    await pool.query("UPDATE cloud_v2_released_runtimes SET blocked_at=now() WHERE sha256=$1", [previous]);
    expect(await select(id, false)).toBeUndefined();
  });

  it("retires the previous pin exception after the first fortnight and skips the current pin", async () => {
    await candidate(previous);
    await pool.query("UPDATE cloud_v2_released_runtimes SET first_current_at=now()-interval '15 days'");
    expect(await select(id, false)).toBeUndefined();
    await candidate(current);
    expect(await select(id, false)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it("retries unavailable evidence, fails closed on missing features, and checks what hello offers", async () => {
    await recordReleasedRuntime(pool, older);
    read.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce(undefined);
    expect(await select(id, false)).toBeUndefined();
    expect(await select(id, false)).toBeUndefined();
    for (const missing of features) {
      const short = features.filter(name => name !== missing);
      const legacy = installedRuntime(pool, { sha256: current }, async () => short);
      expect(await legacy(id, false), missing).toBeUndefined();
      expect(await select(id, false, { sha256: older, features: new Set(short) }), missing).toBeUndefined();
    }
    expect(await select(id, true)).toBeUndefined();
    expect(await select(id, false)).toBe(older);
  });
});
