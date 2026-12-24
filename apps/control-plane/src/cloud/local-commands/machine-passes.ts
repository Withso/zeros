import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { fenceRevokedSessions } from "../../account-sessions.js";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import { clientAddress } from "../../client-address.js";
import { withSystemTx, type Tx } from "../../db.js";
import { countAgainstLimit, rateLimit } from "../../ratelimit.js";
import { requireMayConnect } from "../../remote-hosts/staff.js";
import { DEVICE_MACHINE_PASS_PATH, DeviceMachinePassRequestSchema, type DeviceMachinePassReply, type DeviceMachinePassRequest } from "./machine-contract.js";
import { livePass, MACHINE_SIGN_IN, type MachineSignIn } from "./machine-sign-in.js";
import { machineDeviceId, proofInvalid, proven } from "./machines.js";
import { localBody, localRouteError } from "./routes.js";

const PREFIX = "zmp_", HOUR_MS = 60 * 60_000, LIVE_PASSES = 4, SKEW_MS = 5 * 60_000;
const digest = (pass: string) => createHash("sha256").update(pass).digest();

type MachineKeyRow = { user_id: string; public_key: string; provider_session_id: string; revoked_at: Date | null; pass_signed_at: Date | null; now: Date };

/** A paired machine keeps serving commands after its sign-in ran out, by its own key (CLOUD_V2_DEVICE_PAIRING). A sign-in
 * somebody ended is never renewed. */
export class CloudMachinePasses {
  constructor(readonly pool: pg.Pool) {}

  private async signed(tx: Tx, input: DeviceMachinePassRequest, proof: (machineId: string) => void): Promise<MachineKeyRow> {
    const machine = (await tx.query<MachineKeyRow>(`SELECT user_id,public_key,provider_session_id,revoked_at,pass_signed_at,clock_timestamp() AS now
      FROM cloud_v2_device_machines WHERE id=$1 FOR UPDATE`, [input.machineId])).rows[0];
    // Nothing about a machine is said to whoever doesn't hold its key.
    if (!machine || !proven(machine.public_key, { action: input.action, machineId: input.machineId, sessionId: input.sessionId, at: input.at }, input.signature))
      throw proofInvalid();
    proof(input.machineId);
    return machine;
  }

  issue(input: DeviceMachinePassRequest, proof: (machineId: string) => void): Promise<DeviceMachinePassReply> {
    return withSystemTx(this.pool, async tx => {
      const machine = await this.signed(tx, input, proof);
      if (machine.revoked_at) throw new HttpError(410, "machine_released", "This machine was removed from the account");
      const signIn = (await tx.query<MachineSignIn>(`${MACHINE_SIGN_IN} AND m.id=$1 AND m.provider_session_id=$2`,
        [input.machineId, input.sessionId])).rows[0];
      if (!signIn) throw new HttpError(403, "sign_in_required", "Sign in on this machine again");
      await requireMayConnect(tx, machine.user_id);
      const at = Date.parse(input.at);
      if (Math.abs(at - machine.now.getTime()) > SKEW_MS || machine.pass_signed_at && at <= machine.pass_signed_at.getTime())
        throw new HttpError(409, "machine_clock_wrong", "This machine's clock is wrong");
      await tx.query("UPDATE cloud_v2_device_machines SET pass_signed_at=$2 WHERE id=$1", [input.machineId, input.at]);
      const pass = PREFIX + randomBytes(32).toString("base64url"), expiresAt = new Date(machine.now.getTime() + HOUR_MS);
      await tx.query(`DELETE FROM cloud_v2_machine_passes WHERE user_id=$1 AND machine_id=$2 AND (expires_at<=clock_timestamp() OR provider_session_id<>$3
          OR pass_sha256 NOT IN (SELECT pass_sha256 FROM cloud_v2_machine_passes WHERE user_id=$1 AND machine_id=$2
            ORDER BY created_at DESC,pass_sha256 LIMIT ${LIVE_PASSES - 1}))`, [machine.user_id, input.machineId, input.sessionId]);
      await tx.query("INSERT INTO cloud_v2_machine_passes(pass_sha256,user_id,machine_id,provider_session_id,expires_at) VALUES($1,$2,$3,$4,$5)",
        [digest(pass), machine.user_id, input.machineId, input.sessionId, expiresAt]);
      return { pass, expiresAt: expiresAt.toISOString(), accountId: signIn.user_id, serverTime: machine.now.toISOString(),
        renewableUntil: signIn.renewable_until.toISOString() };
    });
  }

  /** `zeros logout` on a computer that may no longer hold the sign-in it was paired under. It needs no clock: a copy can
   * only end the same sign-in again. */
  async end(input: DeviceMachinePassRequest, proof: (machineId: string) => void): Promise<void> {
    const ended = await withSystemTx(this.pool, async tx => {
      const machine = await this.signed(tx, input, proof);
      if (machine.provider_session_id !== input.sessionId) return undefined;
      return (await tx.query<{ user_id: string; provider_sub: string }>(`SELECT user_id,provider_sub FROM auth_sessions
        WHERE provider='workos' AND provider_session_id=$1 AND user_id=$2`, [input.sessionId, machine.user_id])).rows[0];
    });
    if (ended) await fenceRevokedSessions(this.pool, { id: ended.user_id, identity: { subject: ended.provider_sub } }, [input.sessionId]);
  }

  async user(pass: string): Promise<AuthedUser | undefined> {
    const sha256 = digest(pass), row = await withSystemTx(this.pool, tx => livePass(tx, sha256));
    return row && { id: row.user_id, identity: { provider: "workos", subject: row.subject }, email: row.email, displayName: row.display_name, avatarUrl: null,
      accountRevision: Number(row.auth_revision), accountStatus: "active", staffRole: null,
      authentication: { sessionId: row.provider_session_id, clientKind: "desktop", authTime: null, tokenExpiresAt: Math.floor(row.expires_at.getTime() / 1000),
        machinePass: { machineId: row.machine_id, sha256 } } };
  }
}

const ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** All a pass opens: `$1` is always the machine itself or its own command registration. */
const OPENED: ReadonlyArray<readonly [method: string, path: RegExp, own: "machine" | "device"]> = [
  ["POST", new RegExp(`^/v1/cloud-v2/machines/(${ID})/challenge$`), "machine"],
  ["PUT", new RegExp(`^/v1/cloud-v2/machines/(${ID})/registration$`), "machine"],
  ["GET", new RegExp(`^/v1/cloud-v2/machines/(${ID})/approver-revocations$`), "machine"],
  ["PUT", new RegExp(`^/v1/cloud-v2/machines/(${ID})/always-allow$`), "machine"],
  ["POST", new RegExp(`^/v1/cloud-v2/devices/(${ID})/heartbeat$`), "device"],
  ["GET", new RegExp(`^/v1/cloud-v2/devices/(${ID})/(?:events|requests/${ID})$`), "device"],
  ["POST", new RegExp(`^/v1/cloud-v2/devices/(${ID})/requests/${ID}/(?:received|claim|result|ack)$`), "device"],
];
function opens(user: AuthedUser, machineId: string, method: string, path: string): boolean {
  return OPENED.some(([allowed, route, own]) => allowed === method
    && route.exec(path)?.[1] === (own === "machine" ? machineId : machineDeviceId(user.id, machineId)));
}

/** Before the ordinary sign-in check, which a pass never reaches. */
export function machinePassAuth(passes: CloudMachinePasses, signIn: MiddlewareHandler): MiddlewareHandler {
  return async (c, next) => {
    const pass = /^Bearer (zmp_[A-Za-z0-9_-]{43})$/.exec(c.req.header("authorization") ?? "")?.[1];
    if (!pass) return signIn(c, next);
    const user = await passes.user(pass);
    if (!user) return c.json({ error: { code: "unauthorized", message: "This pass ended" } }, 401);
    if (!opens(user, user.authentication.machinePass!.machineId, c.req.method, c.req.path))
      return c.json({ error: { code: "forbidden", message: "A pass doesn't open this" } }, 403);
    c.set("user", user);
    await next();
  };
}

/** Mounted before authentication: the machine's key is all that asks. */
export function createMachinePassRoute(passes: CloudMachinePasses): Hono {
  const app = new Hono(), bucket = "machine-pass-unproven", perAddress = 240;
  app.onError(localRouteError);
  // Machines of one office share an address, so it counts only what proved no machine.
  const address = (c: Context) => clientAddress(name => c.req.header(name));
  app.post(DEVICE_MACHINE_PASS_PATH, rateLimit(bucket, perAddress, 60_000, address, { checkOnly: true }), bodyLimit({ maxSize: 4096,
    onError: c => c.json({ error: { code: "payload_too_large", message: "Request is too large" } }, 413) }), async c => {
    c.header("Cache-Control", "no-store");
    let known = false;
    const proof = (machineId: string) => { known = true; countAgainstLimit("machine-pass", machineId, 30, 60_000); };
    try {
      const input = await localBody(c, DeviceMachinePassRequestSchema);
      if (input.action === "pass") return c.json(await passes.issue(input, proof));
      await passes.end(input, proof);
      return c.body(null, 204);
    } catch (error) {
      if (!known && error instanceof HttpError) countAgainstLimit(bucket, address(c), perAddress, 60_000);
      throw error;
    }
  });
  return app;
}
