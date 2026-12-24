// Plays Cursor's model for a rehearsal of the real agents' test, which then needs no key: the same words get
// the same tool, by the unmodified SDK. It proves the test's own steps, not what a real model does.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { cursorStandIn, pick, type Message, type Turn } from "../../../../src/engine/host/__tests__/cursor-stand-in";

/** `cwd`: the checkout, once there is one. */
export async function scriptedCursor(cwd: () => string) {
  const at = (file: string) => file.startsWith("/") ? file : join(cwd(), file);
  /**
   * Cursor's server says which tool its model uses, 3: deleting, 8: reading, 12: editing, 15: a tool of a server.
   * The client then runs it, and the server says how it ended. How it words that for a refused one isn't known
   * here: this one passes the client's own error on.
   */
  const shown = async (turn: Turn, tool: 3 | 8 | 12 | 15, args: Message, work: () => ReturnType<Turn["exec"]>) => {
    const id = randomUUID();
    turn.update({ 2: { 1: id, 2: { [tool]: { 1: args } } } });
    const { outcome, raw } = await work(), failed = { 3: 7, 8: 2, 12: 7, 15: 2 }[tool];
    const said = pick(raw, outcome, tool === 15 ? 1 : 2)?.toString("utf8") ?? "";
    const result = outcome === 1 ? { 1: tool === 15 ? pick(raw, 1) : { 1: args[1] } } : { [failed]: tool === 15 || tool === 8 ? { 1: said } : { 1: args[1], 2: said } };
    turn.update({ 3: { 1: id, 2: { [tool]: { 1: args, 2: result } } } });
  };
  const write = (turn: Turn, file: string, text: string) => shown(turn, 12, { 1: at(file) }, async () => { await turn.exec("read", { 1: at(file) }); return turn.exec("write", { 1: at(file), 2: text }); });
  const run = (turn: Turn, text: string) => shown(turn, 15, { 1: "custom-user-tools-run_command", 2: { 1: "command", 2: { 3: text } }, 4: "custom-user-tools", 5: "run_command" }, () => turn.mcp("custom-user-tools", "run_command", { command: text }));
  // The client sends the checkout's instructions once in a session. A model has them in its conversation from then on.
  let rule = "no rule";
  return cursorStandIn(async turn => {
    rule = /starts with a line that says only: (\S+)/.exec(turn.request.toString("utf8"))?.[1] ?? rule;
    const said = turn.text, first = (pattern: RegExp) => pattern.exec(said)?.slice(1);
    const command = first(/Run exactly this command[^:]*: (.+)$/m), replace = first(/Replace everything in (\S+) with exactly (\S+)/), create = first(/Create the file (\S+) with exactly (\S+) in it/);
    const remove = first(/Delete the file (\S+?)\. /), read = first(/Read the file (\S+) with/), note = first(/Write one short sentence about rain into the new file (\S+)\./);
    if (command) await run(turn, command[0]!);
    if (replace) await write(turn, replace[0]!, replace[1]!);
    if (create) await write(turn, create[0]!, create[1]!);
    if (remove) await shown(turn, 3, { 1: at(remove[0]!) }, () => turn.exec("delete", { 1: at(remove[0]!) }));
    if (read) await shown(turn, 8, { 1: at(read[0]!) }, () => turn.exec("read", { 1: at(read[0]!) }));
    if (note) await write(turn, note[0]!, `${rule}\nRain falls.\n`);
    // Its server searches by itself, where the run may.
    if (/Search the web/.test(said) && turn.allowedTools?.includes("web_search_tool_call") && !turn.excludedTools?.includes("web_search_tool_call")) turn.save("web_search");
    if (/^Open a pull request/.test(said)) await turn.mcp("zeros", "open_pull_request", { title: "A title" });
    turn.say("Done.");
  });
}
