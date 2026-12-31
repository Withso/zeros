/**
 * Pages that run on another computer, opened in the app on this one. The app
 * asks for a connection to a port, the other computer makes it on its own
 * loopback and hands bytes back and forth. It says no address, name or path:
 * a workspace, a port and which loopback is all that can be asked for.
 *
 * It needs no session capability. A computer that offers it lists
 * `previews.open` among its operations (remote-operation-catalog.ts), and only
 * a connection whose app read that hears a `preview` frame. Either side of any
 * age works with the other.
 *
 * One connection, in order. Several travel in one frame, and only the order
 * within one connection means anything.
 *
 *   app                              computer
 *   open {id, workspaceId, port} ->
 *   data ...                     ->  may follow at once, and waits there until
 *                                    the connection stands
 *                                <-  opened {id}, or refused {id, reason}
 *                                <-  data ...
 *   took {id, bytes}             ->  room for more, from whoever read it
 *                                <-  took {id, bytes}
 *   end {id}                     ->  nothing more from the app; the other
 *                                    direction goes on
 *                                <-  end {id}: nothing more from the server
 *   cut {id}                    <->  over at once, in both directions
 *
 * It is over once both sides said `end`, or one said `refused` or `cut`.
 * Either side drops what still arrives for it, since that was under way. An id
 * counts up and is used once. A part that a side can't read ends its connection
 * and nothing else. The channel ends with its session, and every connection
 * with it: nothing here is resumed or sent again.
 */
import { z } from 'zod';

export const PREVIEW_LIMITS = Object.freeze({
  /** What one side may send of one connection before the other took it, in bytes as the page sees them. */
  window: 128 * 1024,
  /** One `data`, unpacked. One that isn't packed has to be smaller to fit its frame. */
  piece: 64 * 1024,
  /** A whole frame with its header fits one record of the Relay. */
  frame: 65_477,
  parts: 128,
});

/** Its channel is open once this read was answered. `version` goes up only when an earlier side couldn't read on. */
export const PREVIEW_READS = {
  'previews.open': {
    params: z.strictObject({ version: z.literal(1) }),
    result: z.strictObject({ version: z.literal(1) }),
  },
} as const;

/** Words of a page or a program, safe to show as they are. Others are left out: the port says enough. */
const text = (max: number, fits = (_: string) => true) => z.string().min(1).max(max).refine(value => value === value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value) && fits(value)).optional().catch(undefined);
const server = z.object({
  port: z.int().min(1).max(65_535),
  title: text(160),
  /** Where in the workspace it was started, when that isn't the workspace's own folder. */
  folder: text(512, value => !value.startsWith('/') && !value.split('/').includes('..')),
  program: text(64),
});
export type PreviewServer = z.infer<typeof server>;
/** Each by itself, and a port once. One that can't be read takes no other with it. */
const servers = z.array(z.unknown()).max(32).transform(rows => {
  const ports = new Map<number, PreviewServer>();
  for (const row of rows) {
    const { data } = server.safeParse(row);
    if (data && !ports.has(data.port)) ports.set(data.port, data);
  }
  return [...ports.values()];
});

/** What runs in one workspace and answers as a page does. It is told to whoever may open one there, and to nobody else. */
export const PREVIEW_SERVER_READS = {
  'previews.servers': {
    params: z.strictObject({}),
    result: z.strictObject({ servers }),
  },
} as const;

/**
 * Why a connection wasn't made. What a person may do is asked exactly as for
 * Run, and says no with the same word.
 * `closed`: nothing listens there.
 * `not-allowed`: the port is Zeros' own, or nobody can tell whose it is.
 * `no-workspace`: it is archived, or this person doesn't see it.
 * `too-many`: the person or the computer has as many as it can take, and none can go.
 * `paused`: the previews' part of the daily allowance is used, until `resetIn`.
 */
export const PREVIEW_REFUSALS = [
  'capability-not-granted', 'full-terminal-required', 'isolation-unavailable', 'not-a-member',
  'closed', 'not-allowed', 'no-workspace', 'too-many', 'paused', 'failed',
] as const;
/**
 * Why the computer ended one that stood. It names a right that went with the
 * word that refuses it. `server`: the server broke it off. `made-room`: another
 * needed its place, and it was idle the longest or had the most waiting.
 */
export const PREVIEW_CUTS = [...PREVIEW_REFUSALS, 'server', 'made-room'] as const;
/** A later computer may know more reasons. An app takes one it doesn't know for `failed`. */
const reason = z.string().regex(/^[a-z][a-z-]{0,39}$/);
/** Milliseconds, by the clock of whoever counts. */
const resetIn = z.int().min(0).max(86_400_000).optional();

const id = z.int().min(1);
const data = z.strictObject({
  kind: z.literal('data'), id,
  bytes: z.base64().min(4).max(PREVIEW_LIMITS.frame),
  /** Deflated by itself. It shares nothing with another piece or another connection. */
  packed: z.literal(true).optional(),
});
const end = z.strictObject({ kind: z.literal('end'), id });
const took = z.strictObject({ kind: z.literal('took'), id, bytes: z.int().min(1).max(PREVIEW_LIMITS.window) });

export const PreviewAppPartSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('open'), id, workspaceId: z.uuid(), port: z.int().min(1).max(65_535),
    /** 127.0.0.1, or ::1. Without it the computer tries both, as `localhost` does. */
    family: z.union([z.literal(4), z.literal(6)]).optional(),
  }),
  data, end, took,
  z.strictObject({ kind: z.literal('cut'), id }),
]);
export type PreviewAppPart = z.infer<typeof PreviewAppPartSchema>;

export const PreviewHostPartSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('opened'), id }),
  z.strictObject({ kind: z.literal('refused'), id, reason, resetIn }),
  data, end, took,
  z.strictObject({ kind: z.literal('cut'), id, reason, resetIn }),
]);
export type PreviewHostPart = z.infer<typeof PreviewHostPartSchema>;

/** A part of a later version, or a broken one. The session goes on, and so do the chats in it. */
export type PreviewUnreadable = { kind: 'unreadable'; id: number };
const named = z.looseObject({ id });
/** Each part by itself. One that doesn't even say which connection it belongs to is left out. */
const frame = <T>(part: z.ZodType<T>) => z.strictObject({
  type: z.literal('preview'),
  parts: z.array(z.unknown()).min(1).max(PREVIEW_LIMITS.parts).transform(parts => parts.flatMap((value): Array<T | PreviewUnreadable> => {
    const known = part.safeParse(value);
    if (known.success) return [known.data];
    const other = named.safeParse(value);
    return other.success ? [{ kind: 'unreadable', id: other.data.id }] : [];
  })),
});
export const PreviewAppFrameSchema = frame(PreviewAppPartSchema);
export const PreviewHostFrameSchema = frame(PreviewHostPartSchema);
/** As each side sends it. */
export interface PreviewAppFrame { type: 'preview'; parts: PreviewAppPart[] }
export interface PreviewHostFrame { type: 'preview'; parts: PreviewHostPart[] }
