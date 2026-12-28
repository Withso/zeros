import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureUser, resolveAuthenticatedUser } from "./auth.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import {
  SecurityNotificationDeliveryError,
  SecurityNotificationProcessor,
  securityNotificationContent,
} from "./security-notification-outbox.js";
import { enqueueSessionsRevokedNotification } from "./workos-desktop-revocation.js";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

d("security notification outbox", () => {
  let pool: pg.Pool;
  let userId: string;
  let workosSubject: string;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url, max: 5 });
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    workosSubject = `user_${randomUUID()}`;
    const user = await ensureUser(pool, {
      provider: "workos",
      providerSubject: workosSubject,
      email: `security-${randomUUID()}@example.com`,
      displayName: "Security Recipient",
    });
    userId = user.id;
  });

  it("resolves a verified WorkOS subject to a durable Resend notification", async () => {
    expect(
      await enqueueSessionsRevokedNotification(pool, workosSubject),
    ).toBe(true);
    expect(
      await enqueueSessionsRevokedNotification(pool, "user_not_linked"),
    ).toBe(false);

    const row = await pool.query(
      `SELECT user_id, template, delivery_provider, state, payload
       FROM security_notification_outbox`,
    );
    expect(row.rows).toEqual([
      {
        user_id: userId,
        template: "sessions_revoked",
        delivery_provider: "resend",
        state: "queued",
        payload: { reason: "user_requested_global_signout" },
      },
    ]);
  });

  async function enqueue(
    template: "account_identity_disabled" | "account_recovered" =
      "account_identity_disabled",
  ): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO security_notification_outbox (
         user_id, destination_email, template, payload
       ) VALUES ($1, 'recipient@example.com', $2, $3::jsonb)
       RETURNING id`,
      [
        userId,
        template,
        JSON.stringify(
          template === "account_recovered"
            ? { recovery_code: "ZR-ABCD-2345" }
            : { reason: "workos_user_deleted" },
        ),
      ],
    );
    return result.rows[0]!.id;
  }

  it("claims each message once across workers and publishes a deterministic reference", async () => {
    const id = await enqueue();
    const send = vi.fn(async () => ({
      providerMessageId: "resend-message-id",
    }));
    const first = new SecurityNotificationProcessor(pool, send, {
      workerId: "security:first",
    });
    const second = new SecurityNotificationProcessor(pool, send, {
      workerId: "security:second",
    });

    await Promise.all([first.tick(10), second.tick(10)]);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        id,
        destinationEmail: "recipient@example.com",
        idempotencyKey: `zeros-security:${id}`,
      }),
    );
    const row = await pool.query(
      `SELECT state, attempt_count, sent_at IS NOT NULL AS sent,
              lease_owner, lease_expires_at, delivery_provider,
              provider_message_id
       FROM security_notification_outbox WHERE id = $1`,
      [id],
    );
    expect(row.rows[0]).toEqual({
      state: "sent",
      attempt_count: 1,
      sent: true,
      lease_owner: null,
      lease_expires_at: null,
      delivery_provider: "resend",
      provider_message_id: "resend-message-id",
    });
    await expect(
      pool.query(
        `UPDATE security_notification_outbox
         SET provider_message_id = 'rewritten-message-id'
         WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/provider message ID is immutable/i);
  });

  it("retries transient delivery and dead-letters a permanent refusal", async () => {
    const transientId = await enqueue();
    let unavailable = true;
    const transient = new SecurityNotificationProcessor(
      pool,
      async () => {
        if (unavailable) {
          throw new SecurityNotificationDeliveryError(
            "mail_unavailable",
            true,
          );
        }
        return { providerMessageId: "resend-retry-id" };
      },
      { workerId: "security:retry" },
    );
    expect(await transient.tick()).toBe(1);
    await pool.query(
      `UPDATE security_notification_outbox SET next_attempt_at = now()
       WHERE id = $1`,
      [transientId],
    );
    unavailable = false;
    expect(await transient.tick()).toBe(1);

    const permanentId = await enqueue("account_recovered");
    const permanent = new SecurityNotificationProcessor(
      pool,
      async () => {
        throw new SecurityNotificationDeliveryError("mail_rejected", false);
      },
      { workerId: "security:permanent" },
    );
    expect(await permanent.tick()).toBe(1);

    const rows = await pool.query(
      `SELECT id, state, attempt_count, last_error_code
       FROM security_notification_outbox
       WHERE id IN ($1, $2) ORDER BY id`,
      [transientId, permanentId],
    );
    expect(rows.rows).toEqual(
      [
        {
          id: transientId,
          state: "sent",
          attempt_count: 2,
          last_error_code: null,
        },
        {
          id: permanentId,
          state: "dead",
          attempt_count: 1,
          last_error_code: "mail_rejected",
        },
      ].sort((left, right) => left.id.localeCompare(right.id)),
    );
  });

  it("keeps no address of a deleted account once its last message is sent or given up", async () => {
    const forget = (id: string) => pool.query("UPDATE security_notification_outbox SET user_id = NULL WHERE id = $1", [id]);
    const addresses = async () => (await pool.query<{ id: string }>("SELECT id FROM security_notification_outbox ORDER BY id")).rows.map(row => row.id);
    let answer: () => { providerMessageId: string } = () => { throw new SecurityNotificationDeliveryError("mail_unavailable", true); };
    const processor = new SecurityNotificationProcessor(pool, async () => answer(), { workerId: "security:forget", logger: { error: vi.fn() } });
    const last = await enqueue();
    await forget(last);
    await processor.tick();
    // Still to be sent, so still needed.
    expect(await addresses()).toEqual([last]);
    answer = () => ({ providerMessageId: "resend-last-id" });
    await pool.query("UPDATE security_notification_outbox SET next_attempt_at = now()");
    await processor.tick();
    expect(await addresses()).toEqual([]);

    const refused = await enqueue(), living = await enqueue();
    await forget(refused);
    answer = () => { throw new SecurityNotificationDeliveryError("mail_rejected", false); };
    await processor.tick(10);
    expect(await addresses()).toEqual([living]);
  });

  it("never claims a legacy-provider row even if it is requeued", async () => {
    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO security_notification_outbox (
         user_id, destination_email, template, delivery_provider
       ) VALUES ($1, 'legacy@example.com', 'sessions_revoked',
                 'legacy_zeptomail')
       RETURNING id`,
      [userId],
    );
    const send = vi.fn(async () => ({ providerMessageId: "unexpected" }));
    const processor = new SecurityNotificationProcessor(pool, send, {
      workerId: "security:provider-boundary",
    });

    expect(await processor.tick()).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(
      (
        await pool.query(
          `SELECT state, attempt_count
           FROM security_notification_outbox WHERE id = $1`,
          [inserted.rows[0]!.id],
        )
      ).rows[0],
    ).toEqual({ state: "queued", attempt_count: 0 });
  });

  it("renders fixed security copy and never reflects arbitrary payload HTML", () => {
    const content = securityNotificationContent(
      "account_identity_disabled",
      { reason: "<img src=x onerror=alert(1)>" },
    );
    expect(content.subject).toMatch(/sign-in identity/i);
    expect(content.html).not.toContain("<img");
    expect(content.html).not.toContain("onerror");
    expect(content.html).toContain("hi@zeros.build");
  });
});

d("sign-in messages", () => {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  afterAll(() => pool.end());
  beforeEach(() => resetMigratedTestDatabase(pool));

  const identity = () => ({ provider: "workos" as const, providerSubject: randomUUID(),
    email: "person@example.test", displayName: "Person" });
  async function account(kind: "desktop" | "web" | "android" | "ios" = "desktop", existing = true) {
    const person = identity();
    if (existing) await ensureUser(pool, person);
    const session = { id: randomUUID(), clientKind: kind, authTime: null, tokenExpiresAt: Math.floor(Date.now()/1000)+600 };
    return { person, session, login: (computerName?: string, signInNotices = true) =>
      resolveAuthenticatedUser(pool, { ...person, session }, { signInNotices, computerName }) };
  }
  const due = () => pool.query("UPDATE security_notification_outbox SET next_attempt_at=now() WHERE next_attempt_at <= now()+interval '55 seconds'");
  const hint = (name: string) => Buffer.from(name).toString("base64url");
  const events = async () => (await pool.query("SELECT payload FROM security_events WHERE kind::text='account.signed_in'")).rows;

  it("queues one message across simultaneous requests, token renewal and mail retry", async () => {
    const { login, session } = await account();
    const name = hint("Studio <West>\n& " + "a".repeat(110));
    await Promise.all([login(name), login(name)]);
    const send = vi.fn().mockRejectedValueOnce(new SecurityNotificationDeliveryError("busy", true))
      .mockResolvedValue({ providerMessageId: "sent" });
    const worker = new SecurityNotificationProcessor(pool, send);
    expect(await worker.tick()).toBe(0);
    expect((await due()).rowCount).toBe(1);
    expect(await worker.tick()).toBe(1);
    session.tokenExpiresAt += 600;
    await login(name);
    await pool.query("UPDATE security_notification_outbox SET next_attempt_at=now()");
    expect(await new SecurityNotificationProcessor(pool, send).tick()).toBe(1);
    expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
    expect(send.mock.calls[0][0].html).toContain("Studio &lt;West&gt; &amp;");
    expect(send.mock.calls[0][0].html).not.toContain("<West>");
    const [event, ...other] = await events();
    expect(other).toEqual([]);
    expect(event.payload.title).toBe("Zeros was signed in on " + ("Studio <West> & " + "a".repeat(110)).slice(0, 100));
    expect(event.payload.sessionId).toBe(session.id);
    expect(event.payload.body).toBe("Wasn't you? Sign it out in Settings.");
  });

  it.each(["web", "android", "ios"] as const)("skips %s sessions", async kind => {
    await (await account(kind)).login(hint("Studio"));
    expect((await due()).rowCount).toBe(0);
  });

  it("skips account creation and sessions first seen with the switch off", async () => {
    const { login, session } = await account("desktop", false);
    await login();
    // The account and its first session become visible to concurrent requests together.
    expect((await pool.query(`SELECT u.xmin = s.xmin AS together FROM users u JOIN auth_sessions s ON s.user_id=u.id
      WHERE s.provider_session_id=$1`, [session.id])).rows).toEqual([{ together: true }]);
    await login();
    session.id = randomUUID();
    await login(undefined, false);
    await login();
    expect((await due()).rowCount).toBe(0);
  });

  it("announces a session WorkOS reported first, even if it ends before delivery", async () => {
    const { login, session, person } = await account();
    await pool.query("INSERT INTO auth_sessions (provider_session_id,provider_sub) VALUES ($1,$2)", [session.id, person.providerSubject]);
    await login(hint("Old name"));
    await pool.query(`INSERT INTO local_command_devices
      (user_id,device_id,provider_session_id,registration_id,instance_id,registration_request_id,registration_hash,name)
      SELECT user_id,gen_random_uuid(),provider_session_id,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_bytes(32),'WIN-TWO'
      FROM auth_sessions`);
    await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=now()");
    expect((await due()).rowCount).toBe(1);
    const send = vi.fn().mockResolvedValue({ providerMessageId: "sent" });
    expect(await new SecurityNotificationProcessor(pool, send).tick()).toBe(1);
    expect(send.mock.calls[0][0].subject).toBe("Zeros was signed in on WIN-TWO");
    expect((await events())[0].payload.sessionId).toBe(session.id);
  });

  it.each([undefined, "not a name!"])("uses a computer without a usable name (%s)", async name => {
    await (await account()).login(name);
    expect((await due()).rowCount).toBe(1);
    const send = vi.fn().mockResolvedValue({ providerMessageId: "sent" });
    expect(await new SecurityNotificationProcessor(pool, send).tick()).toBe(1);
    expect(send.mock.calls[0][0].subject).toBe("Zeros was signed in on a computer");
  });

  it("sends the sign-in mail and the next mail when the account event cannot be written", async () => {
    const { login, person } = await account();
    await login(hint("Studio"));
    await due();
    await enqueueSessionsRevokedNotification(pool, person.providerSubject);
    const send = vi.fn().mockResolvedValue({ providerMessageId: "sent" });
    await pool.query("ALTER TABLE security_events ADD CONSTRAINT paused CHECK (kind <> 'account.signed_in') NOT VALID");
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await new SecurityNotificationProcessor(pool, send).tick()).toBe(2);
      expect(send.mock.calls.map(([mail]) => mail.subject)).toEqual([
        "Zeros was signed in on Studio", "Your Zeros sessions were signed out",
      ]);
      expect(log).toHaveBeenCalledExactlyOnceWith("[notifications] Could not publish a sign-in message.");
      expect(await events()).toEqual([]);
      expect((await pool.query("SELECT id FROM security_notification_outbox WHERE state='sent'")).rowCount).toBe(2);
    } finally {
      log.mockRestore();
      await pool.query("ALTER TABLE security_events DROP CONSTRAINT paused");
    }
  });

  it("keeps the sign-in when the queue is unavailable", async () => {
    const { login } = await account();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    await pool.query("ALTER TABLE security_notification_outbox ADD CONSTRAINT paused CHECK (false) NOT VALID");
    try {
      expect((await login()).accountStatus).toBe("active");
      expect(log).toHaveBeenCalledExactlyOnceWith("[notifications] Could not queue a sign-in message.");
      expect((await pool.query("SELECT id FROM auth_sessions WHERE status='active'")).rowCount).toBe(1);
    } finally {
      log.mockRestore();
      await pool.query("ALTER TABLE security_notification_outbox DROP CONSTRAINT paused");
    }
  });
});

it("names the computer and time in UTC", () => {
  const mail = securityNotificationContent("signed_in", { name: "WIN-TWO", at: "2026-12-29T01:50:00Z" });
  expect(mail.subject).toBe("Zeros was signed in on WIN-TWO");
  expect(mail.html).toContain("Your Zeros account was signed in on WIN-TWO, on 29 December 2026 at 1:50 am UTC. If this was you, there's nothing to do. If it wasn't, open Zeros, go to Settings, Sessions and devices, and sign it out there.");
});
