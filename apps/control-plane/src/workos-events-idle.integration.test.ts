import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureUser } from "./auth.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { WorkOSEventsReconciler } from "./workos-sync-events.js";
import type { WorkOSManagementEvent, WorkOSManagementProvider } from "./workos-provider.js";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

/** An ordered Events API: each call returns the events after `after`. */
function eventsApi() {
  const log: WorkOSManagementEvent[] = [];
  const calls: Array<string | null> = [];
  const provider = {
    async listEvents(options: { after?: string; limit?: number }) {
      calls.push(options.after ?? null);
      const start = options.after ? log.findIndex(event => event.id === options.after) + 1 : 0;
      const data = log.slice(start, start + (options.limit ?? 100));
      return { data, after: data.at(-1)?.id ?? options.after ?? null };
    },
  } as unknown as WorkOSManagementProvider;
  return { log, calls, provider };
}

d("WorkOS Events API reconciliation at rest", () => {
  let pool: pg.Pool;
  let subject: string;
  let userId: string;
  let name = 0;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 4 });
    await resetMigratedTestDatabase(pool);
  });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    subject = `user_idle_${randomUUID().replaceAll("-", "")}`;
    ({ id: userId } = await ensureUser(pool, { provider: "workos", providerSubject: subject, email: `${subject}@example.com`, displayName: "Before" }));
    await pool.query(`UPDATE workos_event_cursors SET cursor = NULL WHERE stream = 'environment'`);
  });

  function renamed(): WorkOSManagementEvent {
    name += 1;
    return {
      id: `event_${randomUUID().replaceAll("-", "")}`,
      event: "user.updated",
      createdAt: new Date().toISOString(),
      data: { id: subject, email: `${subject}@example.com`, emailVerified: true, name: `Name ${name}`, profilePictureUrl: null, updatedAt: new Date().toISOString() },
    };
  }
  const storedCursor = async () =>
    (await pool.query<{ cursor: string | null }>(`SELECT cursor FROM workos_event_cursors WHERE stream = 'environment'`)).rows[0]?.cursor ?? null;
  const displayName = async () =>
    (await pool.query<{ display_name: string }>(`SELECT display_name FROM users WHERE id = $1`, [userId])).rows[0]?.display_name;
  const inboxCount = async (ids: string[]) =>
    Number((await pool.query(`SELECT count(*) FROM workos_event_inbox WHERE event_id = ANY($1::text[])`, [ids])).rows[0].count);

  it("opens no transaction when the Events API returns nothing after the first read, and applies the next event on its tick", async () => {
    const api = eventsApi();
    const reconciler = new WorkOSEventsReconciler(pool, api.provider);
    const connect = vi.spyOn(pool, "connect");
    try {
      expect(await reconciler.tick()).toBe(0);
      expect(connect).toHaveBeenCalledTimes(1);
      connect.mockClear();
      expect(await reconciler.tick()).toBe(0);
      expect(await reconciler.tick()).toBe(0);
      expect(connect).not.toHaveBeenCalled();

      const event = renamed();
      api.log.push(event);
      expect(await reconciler.tick()).toBe(1);
      expect(await displayName()).toBe(`Name ${name}`);
      expect(await storedCursor()).toBe(event.id);
      connect.mockClear();
      expect(await reconciler.tick()).toBe(0);
      expect(connect).not.toHaveBeenCalled();
      expect(api.calls).toEqual([null, null, null, null, event.id]);
    } finally {
      connect.mockRestore();
    }
  });

  it("adopts a cursor another instance advanced and refetches in the same tick, applying each event once and in order", async () => {
    const api = eventsApi();
    const a = new WorkOSEventsReconciler(pool, api.provider);
    const b = new WorkOSEventsReconciler(pool, api.provider);
    expect(await a.tick()).toBe(0);
    const first = [renamed(), renamed()];
    api.log.push(...first);
    expect(await b.tick()).toBe(2);
    const third = renamed();
    api.log.push(third);
    api.calls.length = 0;

    expect(await a.tick()).toBe(1);
    expect(api.calls).toEqual([null, first[1]!.id]);
    expect(await storedCursor()).toBe(third.id);
    expect(await displayName()).toBe(`Name ${name}`);
    expect(await inboxCount([...first, third].map(event => event.id))).toBe(3);
  });

  it("resumes after a process restart mid-page from the stored cursor: nothing skipped, nothing applied twice", async () => {
    const api = eventsApi();
    const page = [renamed(), renamed(), renamed()];
    api.log.push(...page);
    const crashing = {
      async listEvents(options: { after?: string }) {
        const result = await api.provider.listEvents({ events: [], ...options, limit: 100 });
        const data = [...result.data];
        Object.defineProperty(data, 1, { get() { throw new Error("process stopped"); } });
        return { ...result, data };
      },
    } as unknown as WorkOSManagementProvider;
    await expect(new WorkOSEventsReconciler(pool, crashing).tick()).rejects.toThrow("process stopped");
    expect(await storedCursor()).toBe(page[0]!.id);

    api.calls.length = 0;
    const restarted = new WorkOSEventsReconciler(pool, api.provider);
    expect(await restarted.tick()).toBe(2);
    expect(api.calls).toEqual([page[0]!.id]);
    expect(await storedCursor()).toBe(page[2]!.id);
    expect(await displayName()).toBe(`Name ${name}`);
    expect(await inboxCount(page.map(event => event.id))).toBe(3);
  });

  it("re-reads the stored cursor on the tick after a failed tick in the same process", async () => {
    const api = eventsApi();
    const page = [renamed(), renamed()];
    api.log.push(...page);
    let fail = true;
    const flaky = {
      async listEvents(options: { after?: string }) {
        const result = await api.provider.listEvents({ events: [], ...options, limit: 100 });
        if (!fail) return result;
        fail = false;
        const data = [...result.data];
        Object.defineProperty(data, 1, { get() { throw new Error("interrupted"); } });
        return { ...result, data };
      },
    } as unknown as WorkOSManagementProvider;
    const reconciler = new WorkOSEventsReconciler(pool, flaky);
    await expect(reconciler.tick()).rejects.toThrow("interrupted");
    await pool.query(`UPDATE workos_event_cursors SET cursor = $1 WHERE stream = 'environment'`, [page[1]!.id]);
    api.calls.length = 0;
    expect(await reconciler.tick()).toBe(0);
    expect(api.calls).toEqual([page[1]!.id]);
  });
});
