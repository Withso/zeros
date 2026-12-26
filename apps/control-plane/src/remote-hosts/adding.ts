import type pg from "pg";
import type { z } from "zod";
import { HttpError } from "../authz.js";
import { ed25519Verified } from "../cloud/local-commands/machines.js";
import { withSystemTx, type Tx } from "../db.js";
import { heldOpen } from "../request-timing.js";
import { REMOTE_ADDING_CONTEXTS, REMOTE_ADDING_LIMITS, remoteAddingDigest, RemoteAddingWishSchema, type RemoteAddingAnswerSchema, type RemoteAddingListenSchema } from "./adding-contract.js";
import type { SignedText } from "./directory-contract.js";
import type { RemoteMachineSignals } from "./machine-signals.js";
import { released, type MachineRow } from "./machines.js";

const L = REMOTE_ADDING_LIMITS;
/** Its messages name a computer or a wish, and wake whoever waits for that one. A computer's question for its list of people waits beside it. */
export const ADDING_CHANNEL = "zeros_remote_adding";
const named = (name: string) => `adding:${name}`;
const refusal = (code: string, message: string) => new HttpError(409, code, message);
const notFound = () => new HttpError(404, "not_found", "Computer not found");
const gone = () => new HttpError(404, "not_found", "There is no such request any more");
/** Whoever just asks for a wish cleans up as well, and once an hour removed.ts does. */
export const WISHES_FORGOTTEN = `DELETE FROM remote_machine_wishes WHERE created_at < clock_timestamp() - make_interval(secs => ${L.lifeMs / 1000})`;
const notListening = () => refusal("machine_not_listening", "This computer isn't waiting for a new device");
/** One's own computer. An organization's administrators add devices to theirs. */
const own = async (tx: Tx, userId: string, machineId: string): Promise<MachineRow> => {
  const machine = (await tx.query<MachineRow>("SELECT * FROM remote_machines WHERE id = $1 AND released_at IS NULL FOR UPDATE", [machineId])).rows[0];
  if (machine?.owner_user_id !== userId || machine.org_id) throw notFound();
  return machine;
};
const wake = (tx: Tx, name: string) => tx.query("SELECT pg_notify($1, $2)", [ADDING_CHANNEL, named(name)]);

export type AddingState = { state: "waiting" } | { state: "answered"; answer: SignedText };

/**
 * Carries a device's wish to its owner's computer, and that computer's sealed answer back. It can't read the answer. It could
 * exchange either, so nothing here lets a device in: the person compares a code, and the computer asks for it.
 */
export class RemoteMachineAdding {
  constructor(readonly pool: pg.Pool, private readonly signals: Pick<RemoteMachineSignals, "open">, private readonly options: { holdMs?: number } = {}) {}

  // ── The computer, while its setup waits. `RemoteMachines.said` has recognized it. ──

  async listen(machine: MachineRow, { listening }: Pick<z.infer<typeof RemoteAddingListenSchema>, "listening">, signal: AbortSignal): Promise<{ wish: SignedText | null }> {
    if (machine.org_id) throw refusal("not_personal", "Only a personal computer is added this way");
    return this.held<{ wish: SignedText | null }>(machine.id, signal, { wish: null }, async tx => {
      const heard = await tx.query(`INSERT INTO remote_machine_listening (machine_id, listening) SELECT id, $2 FROM remote_machines WHERE id = $1 AND released_at IS NULL
        ON CONFLICT (machine_id) DO UPDATE SET listening = excluded.listening, heard_at = clock_timestamp()`, [machine.id, listening]);
      if (!heard.rowCount) throw released();
      await tx.query(WISHES_FORGOTTEN);
      const wish = (await tx.query<{ wish: SignedText }>("SELECT wish FROM remote_machine_wishes WHERE machine_id = $1 AND wish IS NOT NULL AND answer IS NULL", [machine.id])).rows[0]?.wish;
      return wish && { wish };
    });
  }

  /** Once for each wish. One that was taken back meanwhile takes no answer. */
  async answer(machine: MachineRow, { wish }: Pick<z.infer<typeof RemoteAddingAnswerSchema>, "wish">, statement: SignedText): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      const kept = await tx.query("UPDATE remote_machine_wishes SET answer = $3 WHERE id = $2 AND machine_id = $1 AND wish IS NOT NULL AND answer IS NULL", [machine.id, wish, JSON.stringify(statement)]);
      if (!kept.rowCount) throw gone();
      await wake(tx, wish);
    });
  }

  // ── The person, on the device that wants to be added ──

  /** The number that a wish has to name. */
  async listening(userId: string, machineId: string): Promise<{ listening: string }> {
    return withSystemTx(this.pool, async tx => {
      await own(tx, userId, machineId);
      const listening = await this.now(tx, machineId);
      if (!listening) throw notListening();
      return { listening };
    });
  }

  private async now(tx: Tx, machineId: string): Promise<string | undefined> {
    return (await tx.query<{ listening: string }>("SELECT listening FROM remote_machine_listening WHERE machine_id = $1 AND heard_at > clock_timestamp() - make_interval(secs => $2)",
      [machineId, L.hereMs / 1000])).rows[0]?.listening;
  }

  async ask(userId: string, machineId: string, statement: SignedText): Promise<{ id: string }> {
    const said = RemoteAddingWishSchema.safeParse((() => { try { return JSON.parse(statement.payload) as unknown; } catch { return null; } })());
    if (!said.success) throw new HttpError(400, "invalid_request", "That isn't a request to add a device");
    const wish = said.data, id = remoteAddingDigest(statement.payload);
    if (!ed25519Verified(wish.deviceKey, Buffer.from(`${REMOTE_ADDING_CONTEXTS.wish}\0${statement.payload}`, "utf8"), statement.signature))
      throw new HttpError(403, "machine_proof_invalid", "The key did not sign this request");
    await withSystemTx(this.pool, async tx => {
      const machine = await own(tx, userId, machineId);
      if (wish.machineId !== machineId || wish.accountId !== userId || wish.hostId !== machine.host_id || wish.profileId !== machine.profile_id)
        throw new HttpError(400, "invalid_request", "That request names another computer or account");
      await tx.query(WISHES_FORGOTTEN);
      if (await this.now(tx, machineId) !== wish.listening) throw notListening();
      const { rows: [at] } = await tx.query<{ wishes: string; other: boolean }>(`SELECT count(*) AS wishes, coalesce(bool_or(wish IS NOT NULL AND device_key <> $2), false) AS other
        FROM remote_machine_wishes WHERE machine_id = $1`, [machineId, wish.deviceKey]);
      if (at!.other) throw refusal("machine_adding_another", "Another device is being added there. Try again in a few minutes.");
      if (Number(at!.wishes) >= L.wishes) throw refusal("machine_wishes_limit", "Too many tries. Wait ten minutes, or use a line instead.");
      await tx.query("UPDATE remote_machine_wishes SET wish = NULL, answer = NULL WHERE machine_id = $1", [machineId]);
      await tx.query("INSERT INTO remote_machine_wishes (id, machine_id, user_id, device_key, wish) VALUES ($1, $2, $3, $4, $5)", [id, machineId, userId, wish.deviceKey, JSON.stringify(statement)]);
      await wake(tx, machineId);
    });
    return { id };
  }

  /** Until the computer has answered, or doesn't wait any more. The answer is handed out once, and then this server has it no more. */
  wait(userId: string, machineId: string, id: string, signal: AbortSignal): Promise<AddingState> {
    return this.held<AddingState>(id, signal, { state: "waiting" }, async tx => {
      const row = (await tx.query<{ wish: SignedText; answer: SignedText | null }>(`SELECT wish, answer FROM remote_machine_wishes WHERE id = $1 AND machine_id = $2 AND user_id = $3 AND wish IS NOT NULL
        AND created_at > clock_timestamp() - make_interval(secs => $4) FOR UPDATE`, [id, machineId, userId, L.lifeMs / 1000])).rows[0];
      if (!row) throw gone();
      if (!row.answer) {
        if (await this.now(tx, machineId) !== RemoteAddingWishSchema.parse(JSON.parse(row.wish.payload)).listening) throw notListening();
        return undefined;
      }
      await this.end(tx, userId, machineId, id);
      return { state: "answered", answer: row.answer };
    });
  }

  async cancel(userId: string, machineId: string, id: string): Promise<void> {
    await withSystemTx(this.pool, tx => this.end(tx, userId, machineId, id));
  }

  private end(tx: Tx, userId: string, machineId: string, id: string) {
    return tx.query("UPDATE remote_machine_wishes SET wish = NULL, answer = NULL WHERE id = $1 AND machine_id = $2 AND user_id = $3", [id, machineId, userId]);
  }

  private async held<T>(name: string, signal: AbortSignal, nothing: T, look: (tx: Tx) => Promise<T | undefined>): Promise<T> {
    const waiting = this.signals.open({ machineId: named(name), organizationId: null, ownerId: null }), until = performance.now() + (this.options.holdMs ?? L.holdMs);
    try {
      for (;;) {
        // Whoever has gone neither listens any more nor takes an answer with them.
        if (signal.aborted) return nothing;
        const found = await withSystemTx(this.pool, look), left = until - performance.now();
        if (found) return found;
        if (left <= 0 || waiting.over()) return nothing;
        await heldOpen(waiting.wait(left, signal));
      }
    } finally { waiting.close(); }
  }
}
