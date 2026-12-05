import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PREPARED_STATEMENTS_PER_CONNECTION, createPool, isCachedPlanResultChange } from "./db.js";

type Sent = { name?: string; text: string; values?: unknown[] } | string;

/** The pool's own client class, with the driver's query port recorded instead of sent. */
function client() {
  const pool = createPool("postgres://runtime@database.test/zeros", { workload: "api" });
  const Client = (pool as unknown as { Client: typeof pg.Client }).Client;
  const sent: Sent[] = [];
  const port = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (config: unknown, values?: unknown) {
    sent.push(typeof config === "string" && Array.isArray(values) ? { text: config, values } : config as Sent);
    return Promise.resolve({ rows: [] }) as never;
  });
  return { subject: new Client(), sent, port };
}

const ACCESS = "SELECT id FROM cloud_v2_workspaces w WHERE w.id = $1 AND w.creator_user_id = $2";

describe("parameterized statements reuse their plan on a warm connection", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("names a parameterized statement by its text, so the server plans it once per connection", async () => {
    const { subject, sent } = client();
    await subject.query(ACCESS, ["w1", "u1"]);
    await subject.query(ACCESS, ["w2", "u2"]);
    await subject.query(`${ACCESS} FOR UPDATE OF w`, ["w1", "u1"]);
    const [first, second, third] = sent as Array<{ name: string; text: string; values: unknown[] }>;
    expect(first).toEqual({ name: expect.stringMatching(/^zeros_[0-9a-f]{24}$/), text: ACCESS, values: ["w1", "u1"] });
    expect(second).toEqual({ name: first!.name, text: ACCESS, values: ["w2", "u2"] });
    expect(third!.name).not.toBe(first!.name);
  });

  it("leaves batches, configured queries and statements without parameters on the unnamed path", async () => {
    const { subject, sent } = client();
    await subject.query("BEGIN; SET LOCAL ROLE zeros_app");
    await subject.query({ text: ACCESS, values: ["w1", "u1"], rowMode: "array" });
    expect(sent).toEqual(["BEGIN; SET LOCAL ROLE zeros_app", { text: ACCESS, values: ["w1", "u1"], rowMode: "array" }]);
  });

  it("never caches a plan whose columns a migration could widen", async () => {
    const { subject, sent } = client();
    for (const text of [
      "SELECT * FROM cloud_v2_workspaces WHERE id=$1",
      "SELECT w.* FROM cloud_v2_workspaces w WHERE id=$1",
      "SELECT DISTINCT * FROM t WHERE id=$1",
      "SELECT id, w.* FROM cloud_v2_workspaces w WHERE id=$1",
      "UPDATE t SET a=$1 RETURNING *",
      "update t set a=$1 returning t.*",
    ]) await subject.query(text, [1]);
    for (const query of sent) expect(query).not.toHaveProperty("name");
  });

  it("still names a count(*) or a whole-row argument, whose result type a migration cannot change", async () => {
    const { subject, sent } = client();
    await subject.query("SELECT count(*)::int AS n FROM t WHERE org_id=$1", [1]);
    await subject.query("SELECT cloud_organization_enabled(o) FROM organizations o WHERE o.id=$1", [1]);
    for (const query of sent) expect(query).toHaveProperty("name");
  });

  it("bounds the plans one connection holds; later statements stay unnamed", async () => {
    const { subject, sent } = client();
    for (let index = 0; index <= PREPARED_STATEMENTS_PER_CONNECTION; index++)
      await subject.query(`SELECT $1::int + ${index}`, [index]);
    await subject.query("SELECT $1::int + 0", [7]);
    const named = sent.filter(query => typeof query === "object" && "name" in query);
    expect(named).toHaveLength(PREPARED_STATEMENTS_PER_CONNECTION + 1);
    expect(sent.at(-2)).not.toHaveProperty("name");
    // A statement the connection already holds stays named past the bound.
    expect(sent.at(-1)).toHaveProperty("name", (sent[0] as { name: string }).name);
  });

  it("keeps the driver's callback form", async () => {
    const { subject, port } = client();
    const callback = vi.fn();
    subject.query(ACCESS, ["w1", "u1"], callback);
    expect(port).toHaveBeenCalledWith(expect.objectContaining({ text: ACCESS }), callback);
  });

  it("recognizes the server's refusal to reuse a plan whose result type changed", () => {
    expect(isCachedPlanResultChange(Object.assign(new Error("cached plan must not change result type"), { code: "0A000" }))).toBe(true);
    expect(isCachedPlanResultChange(Object.assign(new Error("other feature"), { code: "0A000" }))).toBe(false);
    expect(isCachedPlanResultChange(new Error("cached plan must not change result type"))).toBe(false);
  });
});
