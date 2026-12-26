import { z } from "zod";

/** `design.directory.change`: create, rename, hide or restore one of a checkout's Design folders. */
export const DESIGN_DIRECTORIES_CAPABILITY = "design.directories.v1";

const directory = z.string().max(4096);

export const designDirectoryChangeSchema = z.discriminatedUnion("kind", [
  /** A new folder with an empty page, which becomes the active one. */
  z.object({ kind: z.literal("create"), directory }).strict(),
  /** Another last segment: the folder stays where it is, so its links to files beside it hold. */
  z.object({ kind: z.literal("rename"), directory, name: z.string().max(4096) }).strict(),
  /** Every file stays; the folder leaves the list and another one becomes active. */
  z.object({ kind: z.literal("hide"), directory }).strict(),
  /** Back in the list, with the ID it had, or a new one when another folder has that ID. It does not become the active folder. */
  z.object({ kind: z.literal("restore"), directory }).strict(),
]);
export type DesignDirectoryChange = z.infer<typeof designDirectoryChangeSchema>;

export const designDirectoryChangeRequestSchema = z.object({
  workspaceId: z.string().min(1).max(4096),
  change: designDirectoryChangeSchema,
}).strict();

/** Why nothing changed.
 * - `name`: no Design folder can be called this, or it would lie inside another one.
 * - `ignored`: Git would ignore the folder's files under this name.
 * - `taken`: something with this name is there already.
 * - `gone`: the folder is no longer there, or no longer in the state the change starts from.
 * - `last`: the only Design folder left cannot be hidden.
 * - `busy`: an agent works in this workspace and would go on writing to the old place. */
export const designDirectoryRefusalSchema = z.enum(["name", "ignored", "taken", "gone", "last", "busy"]);
export type DesignDirectoryRefusal = z.infer<typeof designDirectoryRefusalSchema>;

/** The Design folders of one checkout, as `design.listDirectories` answers. */
export const designDirectoryListingSchema = z.object({
  directories: z.array(z.string()),
  /** Folders that `restore` brings back: they were hidden, or they are copies that still have the ID of another folder. */
  hidden: z.array(z.string()),
  directoryIds: z.record(z.string(), z.string()),
  pointer: z.string(),
  active: z.string(),
  target: z.object({ directory: z.string(), exists: z.boolean() }).nullable(),
});
export type DesignDirectoryListing = z.infer<typeof designDirectoryListingSchema>;

/** Every answer carries the whole list as it is now, so nothing has to be read again. */
export const designDirectoryChangeReplySchema = z.object({
  /** The folder the change made or changed, under the name it has now. */
  directory: z.string().optional(),
  refused: designDirectoryRefusalSchema.optional(),
  listing: designDirectoryListingSchema,
});
export type DesignDirectoryChangeReply = z.infer<typeof designDirectoryChangeReplySchema>;
