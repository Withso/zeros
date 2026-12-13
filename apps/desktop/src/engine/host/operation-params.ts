import { z } from "zod";

/**
 * The parameters the remote host accepts for each operation and read it
 * serves. The host's adapter admits requests with these schemas, and the
 * controller checks its own sends against the same ones before anything
 * crosses the connection. Pure schemas only: the controller loads this
 * without the host's database.
 */

/**
 * The most one transcript entry's text may take, in UTF-8 bytes: what
 * host.db's CHECK on host_transcript.body enforces, and what a prompt is
 * admitted under, so an accepted prompt always fits its transcript entry.
 */
export const TRANSCRIPT_ENTRY_MAX_BYTES = 100_000;

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const text = (max: number) => z.string().max(max);
const branchName = z.string().min(1).max(255).regex(/^(?!-)[A-Za-z0-9._/-]+$/).refine(value => !value.includes(".."));

/** Agents the host may start. Gate 1 runs only the offline fixture. */
const HostAgentSchema = z.enum(["fixture"]);

const EmptyParams = z.object({}).strict();

export const HOST_OPERATION_PARAMS = {
  "workspace.create": z.object({
    baseBranch: branchName.optional(),
    prompt: text(32_000).optional(),
    agentId: HostAgentSchema.optional(),
  }).strict(),
  "chats.upsert": z.object({
    chat: z.object({ chatId: uuid, title: text(512).optional(), agentId: HostAgentSchema.optional() }).strict(),
  }).strict(),
  // Bounded in UTF-8 bytes, as its transcript entry is stored: a prompt the
  // host accepts is always recorded whole, in any script.
  AGENT_PROMPT: z.object({
    chatId: uuid,
    prompt: z.string().min(1).max(TRANSCRIPT_ENTRY_MAX_BYTES)
      .refine(prompt => Buffer.byteLength(prompt, "utf8") <= TRANSCRIPT_ENTRY_MAX_BYTES, "too-large"),
  }).strict(),
  AGENT_CANCEL: z.object({ chatId: uuid, turnId: uuid }).strict(),
} as const;

export const HOST_READ_PARAMS = {
  "workspace.get": EmptyParams,
  "workspace.list": EmptyParams,
  "chats.list": EmptyParams,
  /** The workspace's uncommitted changes against HEAD, bounded in files and bytes. */
  "git.diff": EmptyParams,
  /** The host-owned transcript of one chat in the workspace, newest last. */
  "messages.window": z.object({
    chatId: uuid,
    before: z.number().int().positive().safe().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }).strict(),
} as const;

export type HostOperationName = keyof typeof HOST_OPERATION_PARAMS;
export type HostReadName = keyof typeof HOST_READ_PARAMS;
