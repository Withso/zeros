import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { HttpError } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
import { recordUsage } from "../organization-usage.js";
import { organizationPlans } from "../organization-plan.js";
import type { MachineRoom } from "./machines.js";
import { slot, type RelayIssuer } from "./relay-issuer.js";

const totals = z.strictObject({ counterId: slot, messages: z.number().int().safe().nonnegative(), bytes: z.number().int().safe().nonnegative() });
type Read = (account: string, room: MachineRoom) => Promise<z.infer<typeof totals>>;
const interval = 3 * 60_000;

export function usageReader(issuer: RelayIssuer, origin: string): Read {
  return async (account, room) => {
    const { body, proof } = issuer.request("usage", issuer.owner(account), room.roomId, room.slot);
    const reply = await fetch(new URL("/issuer/usage", origin), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000), body,
      headers: { "Content-Type": "application/json", "X-Zeros-Issuer-Proof": proof },
    });
    if (!reply.ok) throw Error("Relay usage unavailable");
    return totals.parse(await reply.json());
  };
}

/** Only a host with a verified signature can identify its organization's room. Personal rooms already have a home. */
export async function organizationRoom(tx: Tx, id: string, room: MachineRoom | null) {
  await tx.query(`INSERT INTO remote_usage_rooms (machine_id, registered_by, room_id, slot)
    SELECT id, enrolled_by, $2, $3 FROM remote_machines WHERE id=$1 AND org_id IS NOT NULL AND enrolled_by IS NOT NULL
    ON CONFLICT (machine_id) DO UPDATE SET room_id=excluded.room_id, slot=excluded.slot, claim=NULL, seen_at=NULL, next_at='-infinity'
    WHERE remote_usage_rooms.slot IS DISTINCT FROM excluded.slot OR remote_usage_rooms.room_id IS DISTINCT FROM excluded.room_id`,
  [id, room?.roomId ?? null, room?.slot ?? null]);
}

async function memberships(tx: Tx, owner: string) {
  return (await tx.query<{ id: string }>(`SELECT o.id FROM organizations o JOIN organization_members m ON m.org_id=o.id
    WHERE o.deleted_at IS NULL AND m.user_id=$1`, [owner])).rows.map(row => row.id);
}

export async function selectUsage(tx: Tx, owner: string, machines: string[], selected: string | null) {
  // One selection covers every personal computer in view. Ignore a stale entry after a release.
  const own = (await tx.query<{ id: string }>(`SELECT id FROM remote_machines
    WHERE id=ANY($1::uuid[]) AND owner_user_id=$2 AND released_at IS NULL ORDER BY id FOR UPDATE`, [machines, owner])).rows;
  if (!own.length) throw new HttpError(404, "not_found", "No such computer");
  if (selected && !(await memberships(tx, owner)).includes(selected)) throw new HttpError(403, "forbidden", "Not a member");
  await tx.query(`INSERT INTO remote_usage_rooms(machine_id, registered_by, selected_org_id)
    SELECT unnest($1::uuid[]), $2, $3
    ON CONFLICT (machine_id) DO UPDATE SET selected_org_id=excluded.selected_org_id
    WHERE remote_usage_rooms.selected_org_id IS DISTINCT FROM excluded.selected_org_id`, [own.map(row => row.id), owner, selected]);
}

async function attributedTo(tx: Tx, owner: string, selected: string | null) {
  const ids = await memberships(tx, owner);
  if (selected && ids.includes(selected)) return selected;
  const plans = await organizationPlans(tx, ids);
  const paid = ids.filter(id => {
    const plan = plans.get(id);
    return plan?.basis === "given" && plan.plan !== "free" && plan.plan !== "internal";
  });
  return paid.length === 1 ? paid[0]! : null;
}

async function add(tx: Tx, machine: string, org: string | null, user: string | null, now: number, messages: number, bytes: number) {
  const time = new Date(now), month = (offset: number) => new Date(Date.UTC(time.getUTCFullYear(), time.getUTCMonth() + offset, 1));
  if (org) {
    // The room claim serializes observations for this machine, including a replacement counter in the same hour.
    const prior = (await tx.query<{ amount: string }>(`SELECT amount FROM organization_usage
      WHERE org_id=$1 AND kind='connection_messages' AND scope=$2 AND hour_start=date_trunc('hour',$3::timestamptz,'UTC')`,
    [org, machine, time])).rows[0];
    await recordUsage(tx, { orgId: org, kind: "connection_messages", scope: machine, amount: Number(prior?.amount ?? 0) + messages, observedAt: time });
  }
  await tx.query(`INSERT INTO remote_usage_months(org_id, user_id, period_start, period_end, messages, bytes) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (org_id, user_id, period_start) DO UPDATE SET messages=remote_usage_months.messages+excluded.messages,
      bytes=remote_usage_months.bytes+excluded.bytes`, [org, org ? null : user, month(0), month(1), messages, bytes]);
}

type Claim = { id: string; room_id: string; slot: string; registered_by: string; seen: string };
async function includePersonalRooms(tx: Tx) {
  // Existing personal installations need no new ticket and no new client.
  await tx.query(`INSERT INTO remote_usage_rooms (machine_id, registered_by)
    SELECT m.id, m.owner_user_id FROM remote_machines m WHERE m.released_at IS NULL AND m.room_id IS NOT NULL
    AND m.last_answered_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM remote_usage_rooms r WHERE r.machine_id=m.id)
    ON CONFLICT DO NOTHING`);
}

async function claimRooms(tx: Tx, token: string, now: number) {
  return (await tx.query<Claim>(`WITH due AS (
    SELECT m.id, coalesce(m.room_id,r.room_id) AS room_id, coalesce(m.room_slot,r.slot) AS slot, r.registered_by,
      m.last_answered_at::text AS seen FROM remote_usage_rooms r JOIN remote_machines m ON m.id=r.machine_id
    WHERE r.next_at <= $1 AND m.released_at IS NULL AND coalesce(m.room_id,r.room_id) IS NOT NULL
      AND m.last_answered_at > coalesce(r.seen_at, '-infinity')
    ORDER BY r.next_at, m.id LIMIT 10 FOR UPDATE OF r SKIP LOCKED
  ) UPDATE remote_usage_rooms r SET claim=$2, next_at=$3 FROM due WHERE r.machine_id=due.id RETURNING due.*`,
  [new Date(now), token, new Date(now + interval)])).rows;
}

/** The network call holds no database locks. The claim, high water mark and monthly sum commit together. */
async function record(tx: Tx, token: string, room: Claim, now: number, total: z.infer<typeof totals>) {
  const source = (await tx.query<{ org_id: string | null; owner_user_id: string | null; selected_org_id: string | null }>(`
    UPDATE remote_usage_rooms r SET seen_at=$3, claim=NULL FROM remote_machines m WHERE m.id=$1 AND r.machine_id=m.id AND r.claim=$2
      AND m.released_at IS NULL AND coalesce(m.room_id,r.room_id)=$4 AND coalesce(m.room_slot,r.slot)=$5
    RETURNING m.org_id, m.owner_user_id, r.selected_org_id`, [room.id, token, room.seen, room.room_id, room.slot])).rows[0];
  if (!source) return;
  await tx.query("INSERT INTO remote_usage_counters(counter_id,machine_id,messages,bytes) VALUES ($1,$2,0,0) ON CONFLICT DO NOTHING", [total.counterId, room.id]);
  const old = (await tx.query<{ messages: string; bytes: string }>(
    "SELECT messages, bytes FROM remote_usage_counters WHERE counter_id=$1 AND machine_id=$2 FOR UPDATE", [total.counterId, room.id])).rows[0];
  if (!old) return;
  const messages = total.messages - Number(old.messages), bytes = total.bytes - Number(old.bytes);
  if (messages <= 0 || bytes < 0) return;
  const org = source.org_id ?? await attributedTo(tx, source.owner_user_id!, source.selected_org_id);
  await add(tx, room.id, org, source.owner_user_id, now, messages, bytes);
  await tx.query("UPDATE remote_usage_counters SET messages=$2, bytes=$3 WHERE counter_id=$1", [total.counterId, total.messages, total.bytes]);
}

export async function collectUsage(pool: pg.Pool, read: Read, now = Date.now()) {
  const token = randomUUID();
  await withSystemTx(pool, includePersonalRooms);
  let failed = 0;
  for (;;) {
    const rooms = await withSystemTx(pool, tx => claimRooms(tx, token, now));
    if (!rooms.length) break;
    await Promise.all(rooms.map(async room => {
      try {
        const total = await read(room.registered_by, { roomId: room.room_id, slot: room.slot });
        await withSystemTx(pool, tx => record(tx, token, room, now, total));
      } catch {
        failed++;
      }
    }));
  }
  if (failed) console.error("[remote-machines] usage_unavailable", failed);
}

export function startUsage(pool: pg.Pool, read: Read) {
  let working: Promise<void> | undefined;
  const tick = () => {
    working ??= collectUsage(pool, read).catch(() => console.error("[remote-machines] usage_poll_failed")).finally(() => { working = undefined; });
  };
  const timer = setInterval(tick, interval);
  timer.unref();
  tick();
  return async () => { clearInterval(timer); await working; };
}
