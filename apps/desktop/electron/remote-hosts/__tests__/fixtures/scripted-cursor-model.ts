// Plays Cursor's model for a rehearsal of the real agents' test, which then needs no key: the same words get
// the same tool, by the unmodified SDK. It proves the test's own steps, not what a real model does.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { cursorStandIn, type Turn } from "../../../../src/engine/host/__tests__/cursor-stand-in";

/** `cwd`: the checkout, once there is one. */
export async function scriptedCursor(cwd: () => string) {
  const at = (file: string) => file.startsWith("/") ? file : join(cwd(), file);
  /** Cursor's server says which tool its model uses, 8: reading, 12: editing, and the client then runs it. */
  const shown = async (turn: Turn, tool: 8 | 12, file: string, work: () => Promise<unknown>) => {
    const call = { 1: randomUUID(), 2: { [tool]: { 1: { 1: at(file) } } } };
    turn.update({ 2: call });
    await work();
    turn.update({ 3: call });
  };
  const write = (turn: Turn, file: string, text: string) => shown(turn, 12, file, async () => { await turn.exec("read", { 1: at(file) }); await turn.exec("write", { 1: at(file), 2: text }); });
  // The client sends the checkout's instructions once in a session. A model has them in its conversation from then on.
  let rule = "no rule";
  return cursorStandIn(async turn => {
    rule = /starts with a line that says only: (\S+)/.exec(turn.request.toString("utf8"))?.[1] ?? rule;
    const said = turn.text, first = (pattern: RegExp) => pattern.exec(said)?.slice(1);
    const command = first(/Run exactly this command[^:]*: (.+)$/m), replace = first(/Replace everything in (\S+) with exactly (\S+)/), create = first(/Create the file (\S+) with exactly (\S+) in it/);
    const remove = first(/Delete the file (\S+?)\. /), read = first(/Read the file (\S+) with/), note = first(/Write one short sentence about rain into the new file (\S+)\./);
    if (command) await turn.mcp("custom-user-tools", "run_command", { command: command[0]! });
    if (replace) await write(turn, replace[0]!, replace[1]!);
    if (create) await write(turn, create[0]!, create[1]!);
    if (remove) await turn.exec("delete", { 1: at(remove[0]!) });
    if (read) await shown(turn, 8, read[0]!, () => turn.exec("read", { 1: at(read[0]!) }));
    if (note) await write(turn, note[0]!, `${rule}\nRain falls.\n`);
    turn.say("Done.");
  });
}
