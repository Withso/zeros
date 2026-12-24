import { hkdfSync } from "node:crypto";
import type pg from "pg";
import { openCredentialBytes, sealCredentialBytes, type CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import { withSystemTx } from "../db.js";
import { PAUSED } from "./pause.js";

type Held = { claim: Buffer; key_version: number; nonce: Buffer; ciphertext: Buffer; auth_tag: Buffer };
const purpose = "zeros-remote-github-revocation-v1";

function withKey<T>(keys: CloudAgentCredentialKeys, version: number, use: (key: Buffer) => T) {
  const root = Buffer.from(keys.keys[version] ?? "", "base64url");
  try {
    if (root.length !== 32) throw new Error("Missing revocation key");
    const key = Buffer.from(hkdfSync("sha256", root, Buffer.alloc(0), purpose, 32));
    try { return use(key); } finally { key.fill(0); }
  } finally { root.fill(0); }
}

export class GithubRevocations {
  constructor(private readonly pool: pg.Pool, private readonly keys: CloudAgentCredentialKeys,
    private readonly revoke: (token: string) => Promise<boolean>) {}

  async keep(claim: Buffer, token: string, deadline: number, expiresAt: number) {
    const bytes = Buffer.from(token);
    const version = this.keys.currentKeyVersion;
    try {
      const sealed = withKey(this.keys, version, key => sealCredentialBytes(bytes, claim, key));
      await withSystemTx(this.pool, async tx => {
        const saved = await tx.query(`INSERT INTO remote_github_revocations (claim,ciphertext,nonce,auth_tag,key_version,revoke_at,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [claim, sealed.ciphertext, sealed.nonce, sealed.authTag, version, new Date(deadline), new Date(expiresAt)]);
        if (saved.rowCount !== 1) throw new Error("Cannot schedule revocation");
      });
    } finally { bytes.fill(0); }
  }

  async sweep() {
    // Lease work across replicas without holding a transaction across HTTP. A
    // restart during DELETE retries the same token after the lease expires.
    const due = await withSystemTx(this.pool, async tx => {
      await tx.query("DELETE FROM remote_github_revocations WHERE expires_at <= clock_timestamp()");
      await tx.query("DELETE FROM remote_github_claims WHERE expires_at <= clock_timestamp()");
      await tx.query("DELETE FROM remote_github_access WHERE created_at < clock_timestamp()-interval '30 days'");
      return (await tx.query<Held>(`WITH due AS (
        SELECT claim FROM remote_github_revocations WHERE revoke_at <= clock_timestamp() OR ${PAUSED}
        ORDER BY revoke_at LIMIT 32 FOR UPDATE SKIP LOCKED
      ) UPDATE remote_github_revocations a SET revoke_at=clock_timestamp()+interval '20 seconds'
        FROM due WHERE a.claim=due.claim RETURNING a.claim,a.key_version,a.ciphertext,a.nonce,a.auth_tag`)).rows;
    });
    await Promise.allSettled(due.map(async row => {
      const token = withKey(this.keys, row.key_version, key => openCredentialBytes({
        ciphertext: row.ciphertext, nonce: row.nonce, authTag: row.auth_tag,
      }, row.claim, key));
      try {
        if (await this.revoke(token.toString("utf8"))) await withSystemTx(this.pool, async tx => {
          await tx.query(`DELETE FROM remote_github_revocations
            WHERE claim=$1 AND nonce=$2`, [row.claim,row.nonce]);
        });
      } finally { token.fill(0); }
    }));
  }

  start() {
    let pending: Promise<void> | undefined;
    const tick = () => {
      pending ??= this.sweep().catch(() => console.error("[remote-machines] revocation_unavailable")).finally(() => { pending = undefined; });
    };
    tick();
    const timer = setInterval(tick, 10_000);
    timer.unref();
    return async () => { clearInterval(timer); await pending; };
  }
}
