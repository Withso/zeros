import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const pools = vi.hoisted(() => ({ options: [] as Record<string, unknown>[] }));
vi.mock("pg", () => ({
  default: {
    Client: class extends EventEmitter {},
    Pool: class extends EventEmitter {
      constructor(options: Record<string, unknown>) {
        super();
        pools.options.push(options);
      }
    },
  },
}));

import { DATABASE_TICK_IDLE_TIMEOUT_MS, createPool, createMigrationPool, withSystemStatement, withSystemTx, withUserTx } from "./db.js";
import { configureOrganizationPlans, operatorDatabaseContext, parameterizedUserContext, userContextWithLiteral } from "./db-context.js";
import type pg from "pg";
import type { RequestDatabaseTiming } from "./database-timing.js";
import { observeBackgroundDatabaseTiming } from "./request-timing.js";
import { sql } from "./sql-fragment.js";

afterEach(() => vi.restoreAllMocks());

describe("database connection resilience", () => {
  it.each(["user", "system"] as const)("OF19 normalizes raw %s pool acquire failure before any callback", async kind => {
    const work = vi.fn();
    for (const error of [new Error("timeout exceeded when trying to connect"), new Error("Connection terminated due to connection timeout")]) {
      const pool = { connect: vi.fn().mockRejectedValue(error) } as unknown as ReturnType<typeof createPool>;
      await expect(kind === "user" ? withUserTx(pool, "user-1", work) : withSystemTx(pool, work))
        .rejects.toMatchObject({ code: "database_acquire_timeout" });
      expect(pool.connect).toHaveBeenCalledOnce();
    }
    for (const code of ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN"]) {
      const pool = { connect: vi.fn().mockRejectedValue(Object.assign(new Error("private-acquire-detail"), { code })) } as unknown as ReturnType<typeof createPool>;
      await expect(kind === "user" ? withUserTx(pool, "user-1", work) : withSystemTx(pool, work))
        .rejects.toMatchObject({ code: "database_acquire_unavailable", message: "Database connection is temporarily unavailable" });
      expect(pool.connect).toHaveBeenCalledOnce();
    }
    expect(work).not.toHaveBeenCalled();
  });

  it("OF19 does not normalize authentication or unknown pool failures", async () => {
    for (const error of [Object.assign(new Error("private-auth-detail"), { code: "28P01" }), new Error("private-unknown-detail")]) {
      const pool = { connect: vi.fn().mockRejectedValue(error) } as unknown as ReturnType<typeof createPool>;
      const work = vi.fn();
      await expect(withSystemTx(pool, work)).rejects.toBe(error);
      expect(work).not.toHaveBeenCalled();
    }
  });

  it("reserves separate bounded pools without giving workers the interactive deadline", async () => {
    createPool("postgres://operator@database.test/zeros", { workload: "api" });
    expect(pools.options.at(-1)).toMatchObject({ max: 6, connectionTimeoutMillis: 1_000, statement_timeout: 5_000 });
    createPool("postgres://operator@database.test/zeros", { workload: "worker" });
    expect(pools.options.at(-1)).toMatchObject({ max: 2, connectionTimeoutMillis: 10_000, statement_timeout: 30_000 });
    createPool("postgres://operator@database.test/zeros", { workload: "retirement-lock" });
    expect(pools.options.at(-1)).toMatchObject({ max: 1, connectionTimeoutMillis: 10_000, statement_timeout: 30_000 });
    createPool("postgres://operator@database.test/zeros", { workload: "advisory-lock" });
    expect(pools.options.at(-1)).toMatchObject({ max: 2, connectionTimeoutMillis: 10_000, statement_timeout: 30_000 });
    createPool("postgres://operator@database.test/zeros", { workload: "lease" });
    // Kept between renewals (every 15 s), never reopened for each.
    expect(pools.options.at(-1)).toMatchObject({ max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 5_000,
      idleTimeoutMillis: DATABASE_TICK_IDLE_TIMEOUT_MS, keepAlive: true });
    createPool("postgres://operator@database.test/zeros", { workload: "listener" });
    expect(pools.options.at(-1)).toMatchObject({ max: 2 });
    createMigrationPool("postgres://operator@database.test/zeros");
    expect(pools.options.at(-1)).toMatchObject({ max: 1, statement_timeout: 30_000 });
  });
  it("never enters a callback when batched role setup fails", async () => {
    const denied = Object.assign(new Error("role denied"), { code: "42501" });
    const client = { query: vi.fn(async (sql: string) => {
      if (sql.includes("SET LOCAL ROLE")) throw denied;
      return { rows: [] };
    }), release: vi.fn() };
    const pool = { connect: async () => client } as unknown as ReturnType<typeof createPool>;
    const work = vi.fn();
    await expect(withSystemTx(pool, work)).rejects.toBe(denied);
    expect(work).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenLastCalledWith("ROLLBACK");
    expect(client.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each(["error", "end"])(
    "fences an owned transaction on connection %s",
    async (event) => {
      const client = Object.assign(new EventEmitter(), {
        query: vi.fn(async () => ({ rows: [] })),
        release: vi.fn(),
      });
      const pool = {
        connect: vi.fn(async () => client),
      } as unknown as ReturnType<typeof createPool>;
      let emittedError: unknown;
      await expect(
        withSystemTx(pool, async () => {
          try {
            client.emit(event, new Error("private connection details"));
          } catch (error) {
            emittedError = error;
          }
          return "must-not-commit";
        }),
      ).rejects.toMatchObject({ code: "database_connection_lost" });
      expect(emittedError).toBeUndefined();
      expect(client.query).not.toHaveBeenCalledWith("COMMIT");
      expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
    },
  );
  it("handles idle connection failures without crashing or disclosing connection details", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const pool = createPool("postgres://private:password@database.test/zeros");
    const error = Object.assign(new Error("private connection string"), {
      code: "57P01",
    });
    expect(() => pool.emit("error", error)).not.toThrow();
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
    expect(log).toHaveBeenCalled();
  });

  it("bounds connection lifetime and abandoned transactions", () => {
    createPool("postgres://operator@database.test/zeros");
    const options = pools.options.at(-1)!;
    expect(options.maxLifetimeSeconds).toBeGreaterThan(0);
    expect(options.maxLifetimeSeconds).toBeLessThan(86_400);
    expect(options.idle_in_transaction_session_timeout).toBeGreaterThan(0);
  });

  it("opts only the listener and the API pool's warm connection into TCP keepalive without adding SQL polling", () => {
    createPool("postgres://operator@database.test/zeros", { keepAlive: true });
    const listener = pools.options.at(-1)!;
    expect(listener).toMatchObject({ keepAlive: true, keepAliveInitialDelayMillis: 30_000 });
    createPool("postgres://operator@database.test/zeros", { workload: "api" });
    expect(pools.options.at(-1)!).toMatchObject({ keepAlive: true, keepAliveInitialDelayMillis: 30_000, min: 1 });
    createPool("postgres://operator@database.test/zeros", { workload: "worker" });
    expect(pools.options.at(-1)!.keepAlive).not.toBe(true);
    createPool("postgres://operator@database.test/zeros");
    expect(pools.options.at(-1)!.keepAlive).not.toBe(true);
  });

  it.each(["user", "system"])(
    "destroys a %s connection when rollback fails",
    async (kind) => {
      const failure = new Error("connection lost");
      const query = vi.fn(async (sql: string) => {
        if (sql === "ROLLBACK") throw failure;
        return { rows: [] };
      });
      const client = { query, release: vi.fn() };
      const pool = {
        connect: vi.fn(async () => client),
      } as unknown as ReturnType<typeof createPool>;
      const fn = async () => {
        throw failure;
      };
      await expect(
        kind === "user"
          ? withUserTx(pool, "user-1", fn)
          : withSystemTx(pool, fn),
      ).rejects.toBe(failure);
      expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
    },
  );

  it("does not retry a write after an ambiguous commit failure", async () => {
    const failure = new Error("connection lost during commit");
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql === "COMMIT") throw failure;
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const pool = {
      connect: vi.fn(async () => client),
    } as unknown as ReturnType<typeof createPool>;
    const write = vi.fn(async () => "written");
    await expect(withSystemTx(pool, write)).rejects.toBe(failure);
    expect(write).toHaveBeenCalledOnce();
  });
  it("binds a canonical user ID with BEGIN in one round trip, and any other value in its own parameterized statement", async () => {
    const run = async (userId: string) => {
      const calls: unknown[][] = [];
      const client = { query: vi.fn(async (...args: unknown[]) => { calls.push(args); return { rows: [] }; }), release: vi.fn() };
      const pool = { connect: vi.fn(async () => client) } as unknown as ReturnType<typeof createPool>;
      await withUserTx(pool, userId, async () => "done");
      return calls;
    };
    const id = "0b7e4f3a-9c2d-4e1f-8a6b-5d4c3b2a1f0e";
    expect(await run(id)).toEqual([
      [`BEGIN; SET LOCAL ROLE zeros_app; SELECT set_config('app.user_id', '${id}', true), set_config('app.cloud_execution_protocol', '1', true), set_config('app.cloud_team_ownership', '0', true), set_config('app.cloud_personal', '0', true), set_config('app.organization_plans', '', true) IS NOT NULL`],
      ["COMMIT"],
    ]);
    for (const other of ["user-1", id.toUpperCase(), `${id}'; DROP TABLE users; --`])
      expect((await run(other)).slice(0, 2)).toEqual([["BEGIN; SET LOCAL ROLE zeros_app"], [expect.stringContaining("set_config('app.user_id', $1, true)"), [other]]]);
  });

  it("recognizes a literal user context as the parameterized one it replaces, and refuses anything else as a literal", () => {
    const context = "SELECT set_config('app.user_id', $1, true), set_config('app.cloud_execution_protocol', '1', true)";
    const id = "0b7e4f3a-9c2d-4e1f-8a6b-5d4c3b2a1f0e";
    expect(parameterizedUserContext(userContextWithLiteral(context, id))).toBe(context);
    expect(() => userContextWithLiteral(context, "x' OR '1")).toThrow("user_context_literal_invalid");
    expect(() => userContextWithLiteral("SELECT 1", id)).toThrow("user_context_literal_invalid");
  });
});

it('selects migration owner explicitly while application pools discard ambient startup authority',async()=>{
  const {createMigrationPool}=await import('./db.js');
  const url='postgres://operator@database.test/zeros';
  const previous=process.env.PGOPTIONS;process.env.PGOPTIONS='-c role=unexpected';
  try{
    createPool(url);expect(pools.options.at(-1)).toMatchObject({options:'-c role=none',connectionString:'postgres://operator@database.test:5432/zeros'});
    createMigrationPool(url,{role:'postgres'});expect(pools.options.at(-1)).toMatchObject({options:'-c role=postgres'});
    expect(()=>createMigrationPool(url,{role:'postgres -c role=unexpected'})).toThrow(/migration owner/);
  }finally{if(previous===undefined)delete process.env.PGOPTIONS;else process.env.PGOPTIONS=previous;}
});

describe("transaction outcome attribution", () => {
  const pool = (fail?: RegExp, aborted = false) => {
    const client = Object.assign(new EventEmitter(), {
      query: vi.fn(async (text: string) => {
        if (fail?.test(text)) throw new Error("synthetic failure");
        if (aborted && text === "COMMIT") return { command: "ROLLBACK", rows: [] };
        return /COMMIT$/.test(text) && text.startsWith("BEGIN") ? Array.from({ length: 5 }, () => ({ rows: [] })) : { rows: [] };
      }),
      release: vi.fn(),
    });
    return { connect: async () => client } as unknown as pg.Pool;
  };
  const outcomes = async (work: () => Promise<unknown>) => {
    const observed: RequestDatabaseTiming[] = [];
    const stop = observeBackgroundDatabaseTiming(value => { observed.push(value); });
    try { await work().catch(() => undefined); } finally { stop(); }
    return observed.flatMap(value => value.spans).filter(span => span.kind === "transaction").map(span => span.failed);
  };

  it("reports a committed helper transaction as not failed and a rollback, including a failed COMMIT, as failed", async () => {
    const user = "00000000-0000-4000-8000-000000000001";
    expect(await outcomes(() => withSystemTx(pool(), tx => tx.query("SELECT 1")))).toEqual([false]);
    expect(await outcomes(() => withUserTx(pool(), user, tx => tx.query("SELECT 1")))).toEqual([false]);
    expect(await outcomes(() => withSystemStatement(pool(), sql`SELECT 1`))).toEqual([false]);
    expect(await outcomes(() => withSystemTx(pool(), async () => { throw new Error("refused"); }))).toEqual([true]);
    expect(await outcomes(() => withUserTx(pool(/^COMMIT$/), user, tx => tx.query("SELECT 1")))).toEqual([true]);
    expect(await outcomes(() => withSystemStatement(pool(/COMMIT$/), sql`SELECT 1`))).toEqual([true]);
    expect(await outcomes(() => withSystemTx(pool(undefined, true), tx => tx.query("SELECT 1")))).toEqual([true]);
  });
});

it("validates the plan switch on independently opened operator pools and respects explicit server settings", () => {
  try {
    vi.stubEnv("ORGANIZATION_PLANS_ENABLED", "maybe");
    expect(() => operatorDatabaseContext({})).toThrow(/ORGANIZATION_PLANS_ENABLED/);
    vi.stubEnv("ORGANIZATION_PLANS_ENABLED", " true ");
    expect(operatorDatabaseContext({})).toContain('"pro":{"members":null,"cloud":true}');
    const server = {};
    configureOrganizationPlans(server, false);
    expect(operatorDatabaseContext(server)).toContain("set_config('app.organization_plans', '', true)");
    vi.stubEnv("ORGANIZATION_PLANS_ENABLED", undefined);
    expect(operatorDatabaseContext({})).toContain("set_config('app.organization_plans', '', true)");
  } finally { vi.unstubAllEnvs(); }
});
