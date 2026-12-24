import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ALPHA_TEST_STAFF, AlphaTestStaffError, changeAlphaTestStaff } from "./alpha-test-staff.js";
import { resetMigratedTestDatabase } from "./test-database.js";

const url = process.env.TEST_DATABASE_URL;
(url ? describe : describe.skip)("the staff role of two Alpha test accounts", () => {
  const pool = new pg.Pool({ connectionString: url, max: 3 }), owner = randomUUID(), other = randomUUID();
  const [seven, eight] = ALPHA_TEST_STAFF;
  const roles = async () => (await pool.query("SELECT id, staff_role FROM users WHERE id = ANY($1::uuid[])", [[seven.id, eight.id, other]])).rows
    .reduce<Record<string, string | null>>((all, row) => ({ ...all, [row.id]: row.staff_role }), {});
  const add = (id: string, email: string, role: string | null = null) => pool.query("INSERT INTO users(id,email,display_name,staff_role) VALUES($1,$2,'Test',$3)", [id, email, role]);
  const change = (next: "give" | "take", apply = true) => changeAlphaTestStaff(pool, url!, next, apply);
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    await add(owner, "owner@example.test", "platform_owner"); await add(other, "user-9@zeros.build");
    await add(seven.id, seven.email); await add(eight.id, eight.email);
  });
  afterAll(() => pool.end());

  it("only looks, gives both the role, takes it away again and records who answers for it", async () => {
    const none = { [seven.id]: null, [eight.id]: null, [other]: null };
    expect(await change("give", false)).toEqual([{ email: seven.email, before: null, now: null }, { email: eight.email, before: null, now: null }]);
    expect(await roles()).toEqual(none);
    expect(await change("give")).toEqual([{ email: seven.email, before: null, now: "developer" }, { email: eight.email, before: null, now: "developer" }]);
    expect(await roles()).toEqual({ [seven.id]: "developer", [eight.id]: "developer", [other]: null });
    // A second time there is nothing to do.
    expect((await change("give")).map(account => account.before)).toEqual(["developer", "developer"]);
    expect((await change("take")).map(account => account.now)).toEqual([null, null]);
    expect(await roles()).toEqual(none);
    const { rows } = await pool.query("SELECT subject_user_id, actor_user_id, previous_role, next_role, deployment_channel FROM staff_role_changes ORDER BY created_at, subject_user_id");
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row).toMatchObject({ actor_user_id: owner, deployment_channel: "alpha" });
    expect(rows.map(row => row.next_role)).toEqual(["developer", "developer", null, null]);
  });

  it("finishes what an interrupted run began", async () => {
    await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [seven.id]);
    expect((await change("take")).map(({ before, now }) => [before, now])).toEqual([["developer", null], [null, null]]);
  });

  it("changes nothing when an account isn't the one that is meant, or holds another role", async () => {
    await pool.query("UPDATE users SET email='someone@example.test' WHERE id=$1", [eight.id]);
    await expect(change("give")).rejects.toBeInstanceOf(AlphaTestStaffError);
    await pool.query("UPDATE users SET email=$2, staff_role='platform_owner' WHERE id=$1", [eight.id, eight.email]);
    await expect(change("take")).rejects.toThrow("a role this never gives");
    expect(await roles()).toEqual({ [seven.id]: null, [eight.id]: "platform_owner", [other]: null });
  });

  it("says so when a role isn't as asked after the change", async () => {
    await pool.query(`CREATE FUNCTION keep_test_role() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.staff_role = OLD.staff_role; RETURN NEW; END $$`);
    try {
      await pool.query(`CREATE TRIGGER keep_test_role BEFORE UPDATE ON users FOR EACH ROW WHEN (OLD.id = '${eight.id}') EXECUTE FUNCTION keep_test_role()`);
      await expect(change("give")).rejects.toThrow("not as asked after the change");
    } finally { await pool.query("DROP FUNCTION keep_test_role() CASCADE"); }
  });

  it("needs exactly one active platform owner to answer for it", async () => {
    await pool.query("UPDATE users SET staff_role='platform_owner' WHERE id=$1", [other]);
    await expect(change("give")).rejects.toThrow("not exactly one active platform owner");
    await pool.query("UPDATE users SET staff_role=NULL WHERE id=ANY($1::uuid[])", [[other, owner]]);
    await expect(change("give")).rejects.toThrow("not exactly one active platform owner");
    expect(await roles()).toEqual({ [seven.id]: null, [eight.id]: null, [other]: null });
  });
});
