import type Database from "better-sqlite3";
import {
  RemoteOperationOutcomeSchema,
  RemoteOperationReceiptSchema,
  type RemoteOperationLedger,
  type RemoteOperationOutcome,
  type RemoteOperationReceipt,
  type RemoteResolvedTarget,
} from "@zeros/protocol/remote-host";
import { withImmediate } from "./host-db";

/** Stored outcomes stay small: they are replayed, not streamed. */
export const MAX_RECEIPT_OUTCOME_BYTES = 64 * 1024;

/** The digest a redacted receipt keeps (host.db schema 16): no request has it, so a retry is refused as changed. */
export const REDACTED_RECEIPT_DIGEST = "0".repeat(64);

export class ReceiptSettleConflictError extends Error {
  readonly code = "RECEIPT_SETTLE_CONFLICT";
}

type ReceiptRow = {
  operation_id: string;
  controller_id: string;
  host_id: string;
  profile_id: string;
  payload_digest: string;
  target_kind: "workspace" | "repository";
  repository_id: string;
  native_workspace_id: string | null;
  binding_generation: number | null;
  state: RemoteOperationReceipt["state"];
  boot_id: string;
  outcome: string | null;
  recorded_at: number;
};

/** The repository id a receipt of an operation on the host itself is stored under (host.db schema 19). */
const HOST_TARGET = "";

function targetOf(row: ReceiptRow): RemoteResolvedTarget {
  if (row.target_kind === "repository" && row.repository_id === HOST_TARGET) return { kind: "host" };
  return row.target_kind === "workspace"
    ? { kind: "workspace", repositoryId: row.repository_id, nativeWorkspaceId: row.native_workspace_id!, bindingGeneration: row.binding_generation! }
    : { kind: "repository", repositoryId: row.repository_id };
}

/** A stored row that no longer parses is corrupt; it must never read as "no receipt". */
function receiptOf(row: ReceiptRow): RemoteOperationReceipt {
  return RemoteOperationReceiptSchema.parse({
    operationId: row.operation_id,
    controllerId: row.controller_id,
    hostId: row.host_id,
    profileId: row.profile_id,
    payloadDigest: row.payload_digest,
    target: targetOf(row),
    state: row.state,
    recordedAt: row.recorded_at,
    bootId: row.boot_id,
    ...(row.outcome === null ? {} : { outcome: JSON.parse(row.outcome) as unknown }),
  });
}

function serializeOutcome(outcome: RemoteOperationOutcome | undefined): string | null {
  if (outcome === undefined) return null;
  const text = JSON.stringify(RemoteOperationOutcomeSchema.parse(outcome));
  if (Buffer.byteLength(text) > MAX_RECEIPT_OUTCOME_BYTES)
    throw new RangeError(`A receipt outcome is limited to ${MAX_RECEIPT_OUTCOME_BYTES} bytes.`);
  return text;
}

/**
 * The protocol's ledger on the host database. The operation id is the only
 * key, so one id admits one operation per profile whichever controller sends
 * it; the controller, payload digest and target are immutable columns the
 * protocol compares on every retry. Claims and settlements are separate short
 * transactions and never span the work itself.
 */
export class HostReceiptLedger implements RemoteOperationLedger {
  constructor(private readonly db: Database.Database, private readonly bootId: string) {}

  claim(receipt: RemoteOperationReceipt): RemoteOperationReceipt | undefined {
    const next = RemoteOperationReceiptSchema.parse(receipt);
    if (next.state !== "accepted") throw new Error("Only an accepted receipt can be claimed.");
    return withImmediate(this.db, () => {
      const existing = this.row(next.operationId);
      if (existing) return receiptOf(existing);
      const target = next.target;
      this.db.prepare(`
        INSERT INTO remote_receipts (
          operation_id, controller_id, host_id, profile_id, payload_digest, target_kind, repository_id,
          native_workspace_id, binding_generation, state, boot_id, outcome, accepted_at, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?, NULL, ?, ?)
      `).run(
        next.operationId, next.controllerId, next.hostId, next.profileId, next.payloadDigest,
        target.kind === "host" ? "repository" : target.kind, target.kind === "host" ? HOST_TARGET : target.repositoryId,
        target.kind === "workspace" ? target.nativeWorkspaceId : null,
        target.kind === "workspace" ? target.bindingGeneration : null,
        this.bootId, next.recordedAt, next.recordedAt,
      );
      return undefined;
    });
  }

  /** Settles only a receipt this run claimed and has not settled; anything
   * else is a conflict, never a silent overwrite. */
  settle(operationId: string, state: "succeeded" | "failed" | "unknown", recordedAt: number, outcome?: RemoteOperationOutcome): void {
    const stored = serializeOutcome(outcome);
    const changes = withImmediate(this.db, () => this.db.prepare(`
      UPDATE remote_receipts SET state = ?, outcome = ?, recorded_at = ?
      WHERE operation_id = ? AND state = 'accepted' AND boot_id = ?
    `).run(state, stored, recordedAt, operationId, this.bootId).changes);
    if (changes !== 1) throw new ReceiptSettleConflictError(`Receipt ${operationId} is not an open claim of this host run.`);
  }

  /**
   * Replaces the digests of these settled receipts with
   * `REDACTED_RECEIPT_DIGEST`. SQLite overwrites the old bytes (secure_delete,
   * ON here and FAST from open, so the settle before it left none in free
   * space either) and a truncating checkpoint empties the write-ahead log, so
   * the digests don't remain in host.db or host.db-wal. A receipt still open
   * is left as it is. False when another connection kept the log from being
   * emptied.
   */
  redactDigests(operationIds: readonly string[]): boolean {
    if (operationIds.length) {
      const prior = this.db.pragma("secure_delete", { simple: true }) as number;
      this.db.pragma("secure_delete = ON");
      try {
        withImmediate(this.db, () => {
          const redact = this.db.prepare("UPDATE remote_receipts SET payload_digest = ? WHERE operation_id = ? AND state <> 'accepted'");
          for (const operationId of operationIds) redact.run(REDACTED_RECEIPT_DIGEST, operationId);
        });
      } finally {
        this.db.pragma(`secure_delete = ${prior === 2 ? "FAST" : prior ? "ON" : "OFF"}`);
      }
    }
    const [checkpoint] = this.db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
    return checkpoint?.busy === 0;
  }

  get(operationId: string): RemoteOperationReceipt | undefined {
    const row = this.row(operationId);
    return row ? receiptOf(row) : undefined;
  }

  private row(operationId: string): ReceiptRow | undefined {
    return this.db.prepare("SELECT * FROM remote_receipts WHERE operation_id = ?").get(operationId) as ReceiptRow | undefined;
  }
}
