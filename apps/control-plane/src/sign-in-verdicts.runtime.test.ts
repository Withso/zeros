import type pg from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthedUser } from "./auth.js";

const subscription = vi.hoisted(() => ({ options: undefined as undefined | Record<string, any>, healthy: true }));
vi.mock("./postgres-notifications.js", () => ({
  postgresNotificationSubscription: (_pool: unknown, options: Record<string, any>) => {
    subscription.options = options;
    return { healthy: () => subscription.healthy, start: async () => {}, stop: async () => {} };
  },
}));
const { SIGN_IN_VERDICT_TRIGGERS, startSignInVerdicts } = await import("./sign-in-verdicts.js");

const PERSON = "0b5f8d0e-8a43-4c1e-9d2f-3a1b2c3d4e5f";
const user = { id: PERSON } as AuthedUser;

// AUTH_SIGN_IN_CACHE's trigger check, on its own: the real-database cases are in sign-in-verdicts.integration.test.ts.
describe("the sign-in verdict runtime's trigger check", () => {
  const logger = { log: vi.fn(), error: vi.fn() };
  beforeEach(() => { subscription.options = undefined; subscription.healthy = true; logger.log.mockClear(); logger.error.mockClear(); });
  const keep = (runtime: NonNullable<ReturnType<typeof startSignInVerdicts>>) =>
    runtime.verdicts.get("token", async () => ({ value: user, scopes: { userIds: [PERSON] }, expiresAt: Infinity }));

  it("serves nothing until the check finds all seven triggers, logs its first result, and drops everything when one goes", async () => {
    const runtime = startSignInVerdicts("on", {} as pg.Pool, logger, { pool: {} as pg.Pool })!;
    const check = subscription.options!.deliveryProof.check;
    expect(runtime.healthy()).toBe(false);
    check.result(SIGN_IN_VERDICT_TRIGGERS.length);
    expect(runtime.healthy()).toBe(true);
    expect(logger.log).toHaveBeenCalledWith("[auth] sign-in-verdicts triggers verified");
    await keep(runtime);
    expect(runtime.verdicts.size).toBe(1);
    check.result(SIGN_IN_VERDICT_TRIGGERS.length - 1);
    expect([runtime.healthy(), runtime.verdicts.size]).toEqual([false, 0]);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("6 of 7"));
    await runtime.stop();
  });

  it("serves nothing after a failed check, and keeps nothing loaded before it", async () => {
    const runtime = startSignInVerdicts("on", {} as pg.Pool, logger, { pool: {} as pg.Pool })!;
    const check = subscription.options!.deliveryProof.check;
    check.result(SIGN_IN_VERDICT_TRIGGERS.length);
    await keep(runtime);
    check.failed();
    expect([runtime.healthy(), runtime.verdicts.size]).toEqual([false, 0]);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("trigger check failed"));
    check.result(SIGN_IN_VERDICT_TRIGGERS.length);
    expect(runtime.healthy()).toBe(true);
    await runtime.stop();
  });
});
