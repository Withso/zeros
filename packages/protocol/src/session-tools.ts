import { z } from "zod";

// The tools one session may use, and no others. A session without a list keeps every tool it has today.
//
// A reader may be older than the writer, so a value it doesn't know must leave it with less, never with more:
// `readSessionTools` leaves out each tool it can't read whole, also over an unknown field, which may be a limit.

const name = z.string().min(1).max(256);
const repository = z.string().max(200).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
const once = (values: readonly string[]) => new Set(values).size === values.length;

const SessionRepositoriesSchema = z.strictObject({
  /** The repository the session works in. */
  own: z.boolean(),
  /** Others, as owner/name. */
  also: z.array(repository).max(64).refine(values => once(values.map(value => value.toLowerCase())), "Each repository once"),
}).refine(value => value.own || value.also.length > 0, "At least one repository");
export type SessionRepositories = z.infer<typeof SessionRepositoriesSchema>;

/** `read`: the tools whose server says that they only read. A list: these tools, by the server's own names. */
const SessionServerToolsSchema = z.union([z.enum(["all", "read"]), z.array(name).max(1024)]);
export type SessionServerTools = z.infer<typeof SessionServerToolsSchema>;

const SessionServerSchema = z.strictObject({
  /** The server's ID. Its name only where it has no ID, as in a settings file. */
  server: name,
  /** What to call it once it can't be found. Never decides what may be used. */
  name: name.optional(),
  tools: SessionServerToolsSchema,
});

const zerosTools = {
  notify: z.enum(["after_every_run", "only_when_something"]),
  openPullRequests: z.strictObject({ in: SessionRepositoriesSchema, as: z.enum(["draft", "ready"]) }),
  commentOnPullRequests: z.discriminatedUnion("on", [
    /** Only the pull request that started the run. */
    z.strictObject({ on: z.literal("starter") }),
    z.strictObject({ on: z.literal("any"), in: SessionRepositoriesSchema }),
  ]),
  drive: z.enum(["read", "read_and_write"]),
  /** How many sessions it started may work at the same time. */
  startSessions: z.int().min(1).max(10),
};
const ZerosToolsSchema = z.strictObject(zerosTools).partial();

/** What a writer may save. Readers use `readSessionTools`. */
export const SessionToolsSchema = z.strictObject({
  servers: z.array(SessionServerSchema).max(128).refine(servers => once(servers.map(entry => entry.server)), "Each server once"),
  /** Zeros' own tools. A key only ever gives a tool, so a reader may leave out one it doesn't know. */
  zeros: ZerosToolsSchema,
});
export type SessionTools = z.infer<typeof SessionToolsSchema>;

const outline = z.strictObject({ servers: z.array(z.unknown()), zeros: z.record(z.string(), z.unknown()) });

/** A saved list as this version understands it. Never throws, and what it can't read is a list without tools, so a
 * damaged one doesn't become a session without limits. */
export function readSessionTools(value: unknown): SessionTools {
  const read = outline.safeParse(value);
  if (!read.success) return { servers: [], zeros: {} };
  const zeros = Object.entries(zerosTools).flatMap(([key, schema]) => {
    const tool = Object.hasOwn(read.data.zeros, key) ? schema.safeParse(read.data.zeros[key]) : undefined;
    return tool?.success ? [[key, tool.data] as const] : [];
  });
  return {
    servers: read.data.servers.flatMap(entry => {
      const server = SessionServerSchema.safeParse(entry);
      return server.success ? [server.data] : [];
    }),
    zeros: Object.fromEntries(zeros) as SessionTools["zeros"],
  };
}

/** What the session may use of one server; null: nothing. Two entries for one server contradict each other, so neither counts. */
export function sessionServerTools(tools: SessionTools, server: string): SessionServerTools | null {
  const entries = tools.servers.filter(entry => entry.server === server);
  return entries.length === 1 ? entries[0]!.tools : null;
}

/** `readOnly`: the server says that the tool only reads. Without an answer it's false. */
export function sessionServerToolAllowed(allowed: SessionServerTools, tool: string, readOnly: boolean): boolean {
  return allowed === "all" || (allowed === "read" ? readOnly : allowed.includes(tool));
}
