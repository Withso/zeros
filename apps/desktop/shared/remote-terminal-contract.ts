import { z } from "zod";

/** A final page of ordinary output, readable by older apps too. */
export const IDLE_TERMINAL_LINE = "\r\n\x1b[2mZeros closed this idle terminal.\x1b[0m\r\n";

export const TERMINAL_PAGE = 32_768;
export const TERMINAL_BUFFER = 256 * 1024;
const terminalId = z.uuid().refine(value => value === value.toLowerCase());
const selected = z.strictObject({ terminalId });
const size = z.strictObject({ cols: z.int().min(2).max(500), rows: z.int().min(2).max(200) });
export const terminalChanges = {
  PTY_CREATE: size,
  PTY_WRITE: z.union([
    selected.extend({ data: z.string().min(1).max(8192).refine(s => !/[\uD800-\uDFFF]/u.test(s)) }),
    /** Forget the output before this position. A host that doesn't know it refuses and changes nothing. */
    selected.extend({ clear: z.int().nonnegative() }),
  ]),
  PTY_RESIZE: selected.extend(size.shape),
  PTY_KILL: selected,
};
export const terminalResults = {
  PTY_CREATE: selected,
  PTY_WRITE: selected,
  PTY_RESIZE: selected,
  PTY_KILL: selected,
};
export const terminalQuery = z.union([
  z.strictObject({}),
  selected.extend({ after: z.int().nonnegative().optional() }),
]);
/** Revision one lists at most four shells per workspace on the opening device. */
export const WORKSPACE_TERMINALS = 4;
export const terminalView = z.union([
  z.strictObject({ terminals: z.array(selected).max(WORKSPACE_TERMINALS) }),
  selected.extend({ output: z.string().max(TERMINAL_PAGE), next: z.int().nonnegative(), gap: z.boolean() }),
]);
export type TerminalQuery = z.infer<typeof terminalQuery>;
export type TerminalChange = {
  [K in keyof typeof terminalChanges]: { operation: K; params: z.infer<typeof terminalChanges[K]> }
}[keyof typeof terminalChanges];

/** Only the code travels into the app's copy. It knows the computer by its own name. */
export class TerminalLimitError extends Error {
  constructor(readonly code: "workspace-terminal-limit" | "host-terminal-limit", computer = "this computer") {
    super(code === "workspace-terminal-limit"
      ? "Four terminals are open in this workspace. Close one and try again."
      : `Too many terminals are open on ${computer}. Close one and try again.`);
  }
}
