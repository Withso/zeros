import { z } from "zod";
import { archiveContext } from "../../src/engine/files/archived-contexts";
import type { SyncManager } from "./manager";

export const ArchiveWorkspaceReplySchema = z.object({ workspace: z.object({
  id: z.string().uuid(), organizationId: z.string().uuid(), repository: z.string().regex(/^[^/]+\/[^/]+$/),
  number: z.number().int().positive().nullable().optional(), name: z.string().min(1).max(200),
  title: z.string().nullable().optional(),
  archivedAt: z.string().datetime({ offset: true }).nullable().optional(),
}) });

const NOT_VISIBLE_MS = 5 * 60_000, MAX_NOT_VISIBLE = 10_000;
/** Idle is quiet: a workspace seen unarchived is read again at most this often, however many device hints arrive.
 * While the account's catalog hints are live, archived_at changes arrive as a hint, so the answer holds until one does. */
const NOT_ARCHIVED_MS = 5 * 60_000;

export class CloudContextArchiver {
  private backoffOwner: string | null = null;
  private readonly notVisibleUntil = new Map<string, number>();
  private readonly notArchivedUntil = new Map<string, number>();
  private catalogLive = false;
  /** Advances on every catalog hint and stream change; a read's answer is held only if nothing it could miss happened. */
  private catalogSeq = 0;
  private catalogEpoch = 0;
  private readonly hintedAt = new Map<string, number>();
  constructor(private readonly deps: {
    ownerKey(): string | null;
    now?(): number;
    read(workspaceId: string): Promise<z.infer<typeof ArchiveWorkspaceReplySchema>>;
    manager: Pick<SyncManager, "archive">;
    channel: string;
  }) {}

  /** catalog-events-v1 went live or stopped. Answers held on its hints fall back to the five-minute reuse from now. */
  catalogStream(live: boolean): void {
    if (live === this.catalogLive) return;
    this.catalogLive = live; this.catalogSeq++; this.catalogEpoch++;
    const until = this.now() + NOT_ARCHIVED_MS;
    for (const [workspaceId, held] of this.notArchivedUntil) if (held === Number.POSITIVE_INFINITY) this.notArchivedUntil.set(workspaceId, until);
  }
  /** The catalog named this workspace (its document, lifecycle or deletion changed): the next pass reads it again. */
  catalogHint(workspaceId: string): void {
    this.catalogSeq++;
    this.notArchivedUntil.delete(workspaceId); this.notVisibleUntil.delete(workspaceId);
    this.hintedAt.delete(workspaceId);
    if (this.hintedAt.size >= MAX_NOT_VISIBLE) this.hintedAt.delete(this.hintedAt.keys().next().value!);
    this.hintedAt.set(workspaceId, this.catalogSeq);
  }
  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** `force`: read now (the workspace left this Mac's connections); otherwise an unarchived answer is reused (NOT_ARCHIVED_MS). */
  async inspect(workspaceId: string, isCurrent = () => true, options: { force?: boolean } = {}): Promise<boolean> {
    const owner = this.deps.ownerKey();
    if (owner !== this.backoffOwner) { this.notVisibleUntil.clear(); this.notArchivedUntil.clear(); this.backoffOwner = owner; }
    if (!owner) throw new Error("Context archive owner is unavailable.");
    const current = () => this.deps.ownerKey() === owner && isCurrent();
    if (!current()) throw new Error("Context archive owner changed.");
    const now = () => this.now();
    if ((this.notVisibleUntil.get(workspaceId) ?? Number.NEGATIVE_INFINITY) > now()) return false;
    this.notVisibleUntil.delete(workspaceId);
    if (!options.force && (this.notArchivedUntil.get(workspaceId) ?? Number.NEGATIVE_INFINITY) > now()) return false;
    this.notArchivedUntil.delete(workspaceId);
    const seq = this.catalogSeq, epoch = this.catalogEpoch, live = this.catalogLive;
    let reply: z.infer<typeof ArchiveWorkspaceReplySchema>;
    try { reply = await this.deps.read(workspaceId); }
    catch (error) {
      if (current() && (error as { status?: unknown }).status === 404) {
        // Invisibility is not archive intent, and device hints must not retry it at their own cadence.
        if (this.notVisibleUntil.size >= MAX_NOT_VISIBLE) this.notVisibleUntil.delete(this.notVisibleUntil.keys().next().value!);
        this.notVisibleUntil.set(workspaceId, now() + NOT_VISIBLE_MS);
        return false;
      }
      throw error;
    }
    if (!current()) throw new Error("Context archive owner changed.");
    const workspace = reply.workspace;
    if (workspace.id !== workspaceId) throw new Error("Context archive workspace changed.");
    // Sleep and connection expiry are not archive intent.
    if (!workspace.archivedAt) {
      if (this.notArchivedUntil.size >= MAX_NOT_VISIBLE) this.notArchivedUntil.delete(this.notArchivedUntil.keys().next().value!);
      // A hint during the read may describe a change the reply predates: hold nothing, so the next pass reads again.
      if ((this.hintedAt.get(workspaceId) ?? Number.NEGATIVE_INFINITY) > seq) return false;
      this.notArchivedUntil.set(workspaceId, live && this.catalogLive && epoch === this.catalogEpoch
        ? Number.POSITIVE_INFINITY : now() + NOT_ARCHIVED_MS);
      return false;
    }
    // A workspace of several repositories archives each repository's subfolder under that repository's folder name.
    await this.deps.manager.archive(workspaceId, (sourceRoot, identity, stillCurrent, repository) => archiveContext({
      sourceRoot, channelRoot: this.deps.channel, repository: repository ?? workspace.repository.split("/")[1]!,
      workspace: workspace.number ? `w-${workspace.number}` : workspace.name,
      identity: JSON.stringify(["cloud", identity.accountId, workspace.organizationId, workspaceId, ...(identity.repositoryId ? [identity.repositoryId] : [])]),
      archivedAt: Date.parse(workspace.archivedAt!), isCurrent: () => current() && stillCurrent(),
    }), workspace.title?.trim() || workspace.name);
    if (!current()) throw new Error("Context archive owner changed.");
    return true;
  }
}
