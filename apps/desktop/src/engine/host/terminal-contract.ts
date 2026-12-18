import { z } from "zod";

const terminalId = z.uuid().refine(value => value === value.toLowerCase());
const selected = z.strictObject({ terminalId });
const size = z.strictObject({ cols: z.int().min(2).max(500), rows: z.int().min(2).max(200) });
export const terminalChanges = {
  PTY_CREATE: size,
  PTY_WRITE: selected.extend({ data: z.string().min(1).max(8192).refine(s => Buffer.from(s).toString() === s) }),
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
export const terminalView = z.union([
  z.strictObject({ terminals: z.array(selected).max(4) }),
  selected.extend({ output: z.string().max(32_768), next: z.int().nonnegative(), gap: z.boolean() }),
]);
export type TerminalQuery = z.infer<typeof terminalQuery>;
export type TerminalChange = {
  [K in keyof typeof terminalChanges]: { operation: K; params: z.infer<typeof terminalChanges[K]> }
}[keyof typeof terminalChanges];
