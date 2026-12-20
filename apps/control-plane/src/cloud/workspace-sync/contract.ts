import { z } from "zod";

// Mirrored from packages/protocol/src/workspace-sync.ts; the CP deploys alone.
export const SYNC_FEATURE = "sync-v1";
export const SYNC_CONTEXT_FEATURE = "sync-context-v1";
// Mirrored from packages/protocol/src/cloud-v2-terminal.ts.
export const DIRECT_TERMINALS_FEATURE = "direct-terminals-v1";
// Mirrored from packages/protocol/src/cloud-v2-reads.ts.
export const DIRECT_READS_FEATURE = "direct-reads-v1";
// Mirrored from packages/protocol/src/workspace-sync.ts (direct-grant-life-v1).
export const DIRECT_GRANT_LIFE_FEATURE = "direct-grant-life-v1";
export const DIRECT_GRANT_LIFE_HEADER = "x-zeros-grant-life";
export const DIRECT_GRANT_LIFE_HEADER_VALUE = "v1";
export const DIRECT_GRANT_LIFE = { lifeSeconds: 300, skewSeconds: 30 } as const;
export const SYNC_HEADER = "x-zeros-sync";
export const SYNC_WANTED_HEADER = "x-zeros-sync-wanted";
export const SyncFlagSchema = z.object({ syncing: z.boolean() }).strict();
export const SyncWantedFlagSchema = z.object({ syncing: z.boolean().optional(), wanted: z.boolean().optional() }).strict()
  .refine(value => value.syncing !== undefined || value.wanted !== undefined);
export type SyncFlags = z.infer<typeof SyncWantedFlagSchema>;
export const SyncGrantReplySchema = z.object({
  url: z.string().url().refine(value => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
    } catch { return false; }
  }, "Invalid route"),
  portAuth: z.string().regex(/^[A-Za-z0-9._~+/=-]{16,8192}$/),
  grant: z.string().regex(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/).max(4096),
  expiresAt: z.string().datetime(),
}).strict();
export type SyncGrantReply = z.infer<typeof SyncGrantReplySchema>;
/** A terminal or read grant reply to a request that sent DIRECT_GRANT_LIFE_HEADER: `deadlineAt` only with a `life` claim. */
export const DirectGrantLifeReplySchema = SyncGrantReplySchema.extend({ deadlineAt: z.string().datetime().optional() }).strict();

// Mirrored from packages/protocol/src/workspace-sync.ts (sync-repositories-v1).
export const SYNC_REPOSITORIES_FEATURE = "sync-repositories-v1";
const repositoryFolder = z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).refine(value => ![".", "..", ".git"].includes(value));
/** One repository of a workspace: its position, GitHub repository id and folder, together. */
export const SyncRepositorySchema = z.object({
  position: z.number().int().min(0).max(9),
  repositoryId: z.string().regex(/^[1-9][0-9]{0,15}$/),
  folder: repositoryFolder,
}).strict();
export type SyncRepository = z.infer<typeof SyncRepositorySchema>;
export const SyncRepositoryListSchema = z.object({
  repositories: z.array(z.object({
    position: SyncRepositorySchema.shape.position,
    repository: z.string().min(3).max(201).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    repositoryId: SyncRepositorySchema.shape.repositoryId.nullable(),
    folder: repositoryFolder.nullable(),
  })).min(1).max(10),
});
export type SyncRepositoryList = z.infer<typeof SyncRepositoryListSchema>;
export const SyncGrantRequestSchema = z.object({ repository: SyncRepositorySchema.optional() }).strict();
export const SyncRepositoryGrantReplySchema = SyncGrantReplySchema.extend({ repository: SyncRepositorySchema }).strict();

export const DeviceSyncConnectionSchema = z.object({
  workspaceId: z.string().uuid(),
  repository: z.string().min(3).max(201).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  number: z.number().int().positive().nullable(),
  name: z.string().min(1).max(120),
  syncWanted: z.boolean(),
  syncing: z.boolean().optional(),
}).passthrough();
export const DeviceSyncConnectionsReplySchema = z.object({
  connections: z.array(DeviceSyncConnectionSchema).max(200),
  nextCursor: z.string().uuid().nullable(),
}).passthrough();
export type DeviceSyncConnectionsReply = z.infer<typeof DeviceSyncConnectionsReplySchema>;
