import type Database from "better-sqlite3";
import { attachmentReferenceBlock, contextAttachmentPath } from "@zeros/protocol/attachment-policy";
import {
  ATTACHMENT_LIMITS, AttachmentRefused, attachmentFileName, type AttachmentPiece, type AttachmentProgress, type AttachmentRead, type MessageAttachments,
  type MessageFile,
} from "../../../shared/remote-attachment-contract";
import type { ChatFiles } from "../db/chat-files";
import type { HostWorkspaceBindings } from "./bindings";
import type { AttachedFile, AttachmentPlace, HostCheckoutAttachments } from "./checkout-attachments";
import { noSpaceLeft } from "./file-problem";
import { withImmediate } from "./host-db";
import { sameSender, type HostSender } from "./prompt-queue";

type Owner = Pick<HostSender, "accountId" | "controllerId">;
type Row = {
  attachment_id: string; workspace_id: string; binding_generation: number; sender_account: string | null; sender_controller: string;
  name: string; mime_type: string; file: string; size: number; digest: string; placed: 0 | 1; unsent_since: number | null;
};
const fileOf = (row: Row): AttachedFile => ({ attachmentId: row.attachment_id, file: row.file, size: row.size, digest: row.digest });
const shown = (row: Row): MessageFile => ({ attachmentId: row.attachment_id, name: row.name, mimeType: row.mime_type, size: row.size });
const HOUR = 60 * 60_000;
/** As long as the pieces of an upload wait. */
const HALF_SENT_MS = 24 * HOUR;
/** A file that got no piece for so long gives its place to another one. Whoever comes back sends it from the start. */
const IDLE_MS = 10 * 60_000;
/** A message that was taken back names nothing any more. One given to a turn that runs has no state of its own. */
const NAMED = `EXISTS (SELECT 1 FROM host_prompt_attachments m LEFT JOIN host_prompt_states s ON s.operation_id = m.operation_id
  WHERE m.attachment_id = host_attachments.attachment_id AND s.state IS NOT 'dropped')`;

/** Who attached which file to which message. The files themselves lie in the workspace. */
export class HostAttachments {
  private pruned = 0;
  /** Files being taken away, each by one try. A device that sends its file again ends that. */
  private readonly leaving = new Map<string, object>();

  constructor(private readonly db: Database.Database, private readonly files: HostCheckoutAttachments,
    private readonly bindings: Pick<HostWorkspaceBindings, "get">, private readonly now: () => number = Date.now,
    /** Where a computer deletes chats with all they have. */
    private readonly chats?: ChatFiles) {}

  async attach(at: AttachmentPlace, sender: Owner, piece: AttachmentPiece, authorize: () => boolean): Promise<AttachmentProgress | null> {
    const { attachmentId, name, mimeType, size, digest, offset } = piece;
    // Before anything is looked up: from there to its row nothing else runs, so the same piece twice is one file, and 1 GB stays 1 GB.
    if (!offset && !this.row(attachmentId)) await this.makeRoom(sender.controllerId, piece);
    const known = this.row(attachmentId);
    if (known) {
      if (!this.theirs(known, at, sender) || known.name !== name || known.mime_type !== mimeType || known.size !== size || known.digest !== digest) return null;
      // Its last answer got lost.
      if (known.placed) return { attachmentId, state: "attached" };
      this.leaving.delete(attachmentId);
      this.db.prepare("UPDATE host_attachments SET unsent_since = ? WHERE attachment_id = ?").run(this.now(), attachmentId);
    } else {
      if (offset) return { attachmentId, state: "restart" };
      const { held } = this.db.prepare<unknown[], { held: number }>("SELECT COALESCE(SUM(size), 0) AS held FROM host_attachments WHERE workspace_id = ?").get(at.workspaceId)!;
      if (held + size > ATTACHMENT_LIMITS.workspaceBytes) throw new AttachmentRefused("attachments-full");
      this.db.prepare(`INSERT INTO host_attachments (attachment_id, workspace_id, binding_generation, sender_account, sender_controller, name, mime_type, file, size, digest, unsent_since)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(attachmentId, at.workspaceId, at.bindingGeneration, sender.accountId, sender.controllerId, name, mimeType, attachmentFileName(name), size, digest, this.now());
    }
    const row = this.row(attachmentId)!;
    // Also a full disk, or a file taken away while it was written: nothing of it is left there.
    let full: unknown;
    const progress = await this.files.receive(at, sender.controllerId, fileOf(row), offset, Buffer.from(piece.base64, "base64"), authorize)
      .catch((error: unknown) => { if (noSpaceLeft(error)) full = error; return null; });
    if (!progress && !known) this.forget(attachmentId);
    // Of one that was here before something can still lie in the checkout. What can't be deleted now keeps its row, and the clean-up finds it.
    else if (full) await this.take(at, this.row(attachmentId) ?? row).catch(() => undefined);
    if (full) throw full;
    // Its app waits until one of the others is there.
    const others = !progress && this.files.full(sender.controllerId, piece);
    if (others && others !== "disk") throw new AttachmentRefused("uploads-full");
    if (progress?.state !== "attached") return progress;
    const isLeaving = () => this.leaving.has(attachmentId);
    if (!isLeaving() && this.db.prepare("UPDATE host_attachments SET placed = 1 WHERE attachment_id = ?").run(attachmentId).changes) return progress;
    // Taken away while its last piece was on its way.
    await this.files.remove(at, fileOf(row), () => isLeaving() || !this.row(attachmentId));
    return null;
  }

  async detach(at: AttachmentPlace, sender: Owner, attachmentId: string): Promise<boolean> {
    const row = this.row(attachmentId);
    return !!row && this.theirs(row, at, sender) && this.take(at, row);
  }

  /** Whether a message of theirs can name all of these. `former`: the one whose place it takes, which can be somebody else's. */
  ready(at: AttachmentPlace, sender: Owner, ids: readonly string[], former?: string | null): boolean {
    const had = former ? this.ids(former) : [];
    return ids.every(id => { const row = this.row(id); return !!row?.placed && (had.includes(id) || this.theirs(row, at, sender)); });
  }

  /** Recorded together with the message, or not at all. */
  send(operationId: string, ids: readonly string[]): void {
    const write = () => {
      for (const [position, id] of ids.entries()) {
        this.db.prepare("INSERT INTO host_prompt_attachments (operation_id, position, attachment_id) VALUES (?, ?, ?)").run(operationId, position, id);
        this.db.prepare("UPDATE host_attachments SET unsent_since = NULL WHERE attachment_id = ?").run(id);
      }
    };
    if (this.db.inTransaction) write();
    else withImmediate(this.db, write);
  }

  /** What a message's agent reads: its own words, then where each file lies in the folder the agent works in. */
  told(prompt: string, message: { ids: readonly string[] } | { operationId: string }): string {
    const rows = "ids" in message ? message.ids.flatMap(id => this.row(id) ?? []) : this.sentWith(message.operationId);
    return [...(prompt ? [prompt] : []), ...rows.map(row => attachmentReferenceBlock({ name: row.name, mimeType: row.mime_type, path: contextAttachmentPath(row.attachment_id, row.file) }))].join("\n\n");
  }

  /** The files a message came with, as its chat shows them. */
  sent(operationId: string): MessageFile[] { return this.sentWith(operationId).map(shown); }

  ids(operationId: string): string[] { return this.sentWith(operationId).map(row => row.attachment_id); }

  of(at: AttachmentPlace, operationIds: readonly string[]): MessageAttachments {
    return { messages: operationIds.flatMap(operationId => {
      const files = this.sentWith(operationId).filter(row => this.here(row, at)).map(shown);
      return files.length ? [{ operationId, files }] : [];
    }) };
  }

  async read(at: AttachmentPlace, { attachmentId, offset, maxBytes }: AttachmentRead) {
    const row = this.row(attachmentId);
    if (!row?.placed || !this.here(row, at) || offset > row.size) return null;
    const bytes = await this.files.read(at, fileOf(row), offset, maxBytes);
    return bytes && { attachmentId, digest: row.digest, size: row.size, offset, encoding: "base64" as const, base64: bytes.toString("base64") };
  }

  /** Once an hour, and once a chat was deleted: takes away what nobody sent. A file whose message was taken back has its days from then on. */
  async prune(): Promise<void> {
    const now = this.now(), deleted = this.withDeletedChats();
    if (!deleted && now - this.pruned < HOUR && now >= this.pruned) return;
    this.pruned = now;
    withImmediate(this.db, () => {
      // The folder of a workspace that was removed for good goes with its files.
      const gone = "workspace_id IN (SELECT workspace_id FROM remote_workspace_retirements)";
      this.db.prepare(`DELETE FROM host_prompt_attachments WHERE attachment_id IN (SELECT attachment_id FROM host_attachments WHERE ${gone})`).run();
      this.db.prepare(`DELETE FROM host_attachments WHERE ${gone}`).run();
      this.db.prepare(`UPDATE host_attachments SET unsent_since = ? WHERE unsent_since IS NULL AND NOT ${NAMED}`).run(now);
    });
    const old = this.db.prepare<unknown[], Row>("SELECT * FROM host_attachments WHERE unsent_since <= CASE placed WHEN 1 THEN ? ELSE ? END")
      .all(now - ATTACHMENT_LIMITS.unsentMs, now - HALF_SENT_MS);
    for (const row of old) await this.letGo(row);
  }

  /** The files of a chat that was deleted have waited long enough. Those that another chat has too are that one's from then on. */
  private withDeletedChats(): boolean {
    let any = false;
    for (const { chatId, ids } of this.chats?.deleted() ?? []) {
      // Its last turn hasn't ended, and may still read them. What only waits there never starts, and what waits elsewhere is noted for that chat.
      if (ids.some(id => this.db.prepare("SELECT 1 FROM host_prompt_attachments JOIN host_prompt_queue USING (operation_id) WHERE attachment_id = ? AND turn_id IS NOT NULL").get(id))) continue;
      for (const id of ids) {
        const row = this.row(id), other = row && this.chats!.other(row.workspace_id, id);
        if (other) this.chats!.note(other, [id]);
        else if (row) withImmediate(this.db, () => {
          this.db.prepare("DELETE FROM host_prompt_attachments WHERE attachment_id = ?").run(id);
          this.db.prepare("UPDATE host_attachments SET unsent_since = 0 WHERE attachment_id = ?").run(id);
        });
      }
      this.chats!.forget(chatId);
      any = true;
    }
    return any;
  }

  /** An app that quits in the middle of a file leaves its pieces here, and only so many fit. */
  private async makeRoom(controllerId: string, piece: AttachmentPiece): Promise<void> {
    const idle = this.db.prepare<unknown[], Row>(`SELECT * FROM host_attachments WHERE placed = 0 AND unsent_since <= ?
      ORDER BY sender_controller = ? DESC, unsent_since`).all(this.now() - IDLE_MS, controllerId);
    for (const row of idle) {
      const full = this.files.full(controllerId, piece);
      if (!full) return;
      if (full !== "theirs" || row.sender_controller === controllerId) await this.letGo(row);
    }
  }

  private async letGo(row: Row): Promise<void> {
    const binding = this.bindings.get(row.workspace_id);
    // An archived workspace keeps what it has until it is back.
    if (!binding) return;
    const { workspaceId, generation, repositoryId, nativeWorkspaceId } = binding;
    if (generation !== row.binding_generation) this.forget(row.attachment_id);
    else await this.take({ workspaceId, bindingGeneration: generation, repositoryId, nativeWorkspaceId }, row).catch(() => undefined);
  }

  /**
   * From the first step on no message can name it. What can't be deleted now
   * is tried again by `prune`. A row that changed since it was read is left
   * alone, and so is a file that its device sends again while this waits.
   */
  private async take(at: AttachmentPlace, row: Row): Promise<boolean> {
    const id = row.attachment_id;
    if (!this.db.prepare(`UPDATE host_attachments SET placed = 0 WHERE attachment_id = ? AND placed = ? AND unsent_since IS ? AND NOT ${NAMED}`)
      .run(id, row.placed, row.unsent_since).changes) return false;
    this.files.discard(id);
    const attempt = {}, unwanted = () => this.leaving.get(id) === attempt;
    this.leaving.set(id, attempt);
    try {
      if (await this.files.remove(at, fileOf(row), unwanted) && unwanted()) this.forget(id);
    } finally { if (unwanted()) this.leaving.delete(id); }
    return true;
  }

  private forget(attachmentId: string) {
    withImmediate(this.db, () => {
      this.db.prepare("DELETE FROM host_prompt_attachments WHERE attachment_id = ?").run(attachmentId);
      this.db.prepare("DELETE FROM host_attachments WHERE attachment_id = ?").run(attachmentId);
    });
  }

  private row(attachmentId: string) {
    return this.db.prepare<[string], Row>("SELECT * FROM host_attachments WHERE attachment_id = ?").get(attachmentId);
  }

  private sentWith(operationId: string) {
    return this.db.prepare<[string], Row>(`SELECT a.* FROM host_prompt_attachments m JOIN host_attachments a USING (attachment_id)
      WHERE m.operation_id = ? ORDER BY m.position`).all(operationId);
  }

  private here(row: Row, at: AttachmentPlace) {
    return row.workspace_id === at.workspaceId && row.binding_generation === at.bindingGeneration;
  }

  private theirs(row: Row, at: AttachmentPlace, sender: Owner) {
    return this.here(row, at) && sameSender({ accountId: row.sender_account, controllerId: row.sender_controller }, sender);
  }
}
