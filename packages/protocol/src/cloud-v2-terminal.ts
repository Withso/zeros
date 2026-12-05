import { z } from "zod";
import { SyncGrantReplySchema } from "./workspace-sync";

/** Direct terminals: a Mac's own socket to the worker through Boat's protected route, carrying only `PTY_*` frames,
 * so a live terminal survives a control-plane deploy and a keystroke skips the relay. Chat, files, Git and review
 * stay on the relay. */
export const DIRECT_TERMINALS_FEATURE = "direct-terminals-v1";
export const TERMINAL_BRIDGE_PATH = "/v2/worker/terminal";
export const TERMINAL_BRIDGE_PROTOCOL = "zeros.worker.terminal.v1";
export const TERMINAL_LIMITS = {
  /** The worker closes a terminal socket this long after the newest accepted grant was signed, less 30 s of skew:
   * with no revocation push, the longest a revoked person can keep typing. */
  renewMs: 2 * 60_000,
  /** The Mac renews in-band this often, well inside renewMs. */
  renewEveryMs: 60_000,
  /** Open terminal sockets per worker. */
  sockets: 8,
} as const;
/** The only frames a terminal socket carries: these in, ... */
export const TERMINAL_CLIENT_FRAME_TYPES = ["PTY_CREATE", "PTY_WRITE", "PTY_RESIZE", "PTY_KILL", "PTY_LIST"] as const;
/** ... and these out. Anything else the worker would send a client is not delivered on this socket. */
export const TERMINAL_SERVER_FRAME_TYPES = ["PTY_CREATED", "PTY_DATA", "PTY_EXIT", "PTY_LIST_RESULT"] as const;

/** The terminal grant route's reply: the sync grant's shape, with a grant whose scope is "terminal". */
export const TerminalGrantReplySchema = SyncGrantReplySchema;
export type TerminalGrantReply = z.infer<typeof TerminalGrantReplySchema>;
/** The only frame on the terminal socket that is not a `PTY_*` message: a fresh terminal grant for the same person, device and context. */
export const TerminalRenewFrameSchema = z.object({ t: z.literal("renew"), grant: TerminalGrantReplySchema.shape.grant }).strict();
