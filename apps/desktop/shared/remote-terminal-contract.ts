import { z } from "zod";
import { isTerminalCommandText } from "@zeros/protocol/terminal-command";

/** A final page of ordinary output, readable by older apps too. */
export const IDLE_TERMINAL_LINE = "\r\n\x1b[2mZeros closed this idle terminal.\x1b[0m\r\n";

export const TERMINAL_PAGE = 32_768;
export const TERMINAL_BUFFER = 256 * 1024;
const terminalId = z.uuid().refine(value => value === value.toLowerCase());
const selected = z.strictObject({ terminalId });
export const terminalSize = z.strictObject({ cols: z.int().min(2).max(500), rows: z.int().min(2).max(200) });
export const terminalChanges = {
  PTY_CREATE: z.union([
    terminalSize,
    /** Runs `command` in a new one, which no list shows. */
    terminalSize.extend({ command: z.string().refine(isTerminalCommandText) }),
    /** Makes that one a terminal like any other. Never opens another. */
    terminalSize.extend({ terminalId: selected.shape.terminalId }),
  ]),
  PTY_WRITE: z.union([
    selected.extend({ data: z.string().min(1).max(8192).refine(s => !/[\uD800-\uDFFF]/u.test(s)) }),
    /** Forget the output before this position. A host that doesn't know it refuses and changes nothing. */
    selected.extend({ clear: z.int().nonnegative() }),
  ]),
  PTY_RESIZE: selected.extend(terminalSize.shape),
  /** `stop`: only the command it was opened for. */
  PTY_KILL: selected.extend({ stop: z.literal(true).optional() }),
};
export const terminalResults = {
  PTY_CREATE: selected,
  PTY_WRITE: selected,
  PTY_RESIZE: selected,
  PTY_KILL: selected,
};
export const terminalQuery = z.union([
  z.strictObject({}),
  /** `command`: what that command printed, at its own positions, instead of the terminal's output. */
  selected.extend({ after: z.int().nonnegative().optional(), command: z.literal(true).optional() }),
]);
/** Revision one lists at most four shells per workspace on the opening device. */
export const WORKSPACE_TERMINALS = 4;
export const terminalView = z.union([
  z.strictObject({ terminals: z.array(selected).max(WORKSPACE_TERMINALS) }),
  selected.extend({ output: z.string().max(TERMINAL_PAGE), next: z.int().nonnegative(), gap: z.boolean(),
    /** Its shell has yet to run the command. */
    start: z.enum(["pending", "silent"]).optional(),
    /** With the command's last output. */
    ended: z.strictObject({ exitCode: z.int().nullable(), stopped: z.union([z.literal(true), z.literal("unattended")]).optional(), unstarted: z.literal(true).optional() }).optional(),
    /** Its shell is gone too, so there is no terminal to show. */
    closed: z.literal(true).optional() }),
]);
export type TerminalQuery = z.infer<typeof terminalQuery>;
export type TerminalChange = {
  [K in keyof typeof terminalChanges]: { operation: K; params: z.infer<typeof terminalChanges[K]> }
}[keyof typeof terminalChanges];

const LIMITS = {
  "workspace-terminal-limit": () => "Four terminals are open in this workspace. Close one and try again.",
  "host-terminal-limit": (computer: string) => `Too many terminals are open on ${computer}. Close one and try again.`,
  "workspace-run-limit": () => "Sixteen commands are running in this workspace. Stop one and try again.",
  "host-run-limit": (computer: string) => `Too many commands are running on ${computer}. Stop one and try again.`,
};
export const isTerminalLimit = (code: string | undefined): code is keyof typeof LIMITS => !!code && Object.hasOwn(LIMITS, code);

/** Only the code travels into the app's copy. It knows the computer by its own name. */
export class TerminalLimitError extends Error {
  constructor(readonly code: keyof typeof LIMITS, computer = "this computer") { super(LIMITS[code](computer)); }
}
