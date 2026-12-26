import { constants } from "node:fs";
import { open } from "node:fs/promises";

/**
 * Whether a command that Codex asks about leaves its sandbox. Codex 0.180.0 says so in the question only by the agent's reason, and
 * the agent may give none. Its own record of the conversation holds the agent's call by then, also in a resumed one.
 * `perhaps`: the command comes from a script of the agent (Codex's code mode), which asks for that somewhere, or doesn't write out
 * what it asks for. The question names neither the script nor the place in it. `unknown`: the record doesn't have it.
 */
export type CodexLeaves = "no" | "yes" | "perhaps" | "unknown";

const TAIL_BYTES = 2 * 1024 * 1024;
/** The person's card waits no longer than this. */
const LIMIT_MS = 1_000;
const ASKS_OUT = /sandbox_?permissions|escalat/i;
/** What a script hands to a tool without writing it out in the call: another object, a spread one, a computed key, or the tools
 * under another name. It may bring the permission from an earlier script (`load`). */
const NOT_WRITTEN_OUT = /\btools\s*(?:\[|\.\s*exec_command\b(?!\s*\(\s*\{))|=\s*tools\b(?!\s*\.)|[(,]\s*tools\s*[,)]|[{,]\s*\.\.\.|\]\s*:|\\[ux]/;

export async function codexCommandLeaves(record: () => Promise<string | null>, itemId: string, limitMs = LIMIT_MS): Promise<CodexLeaves> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      record().then(async path => path ? leaves(await tail(path), itemId) : "unknown"),
      new Promise<"unknown">(resolve => { timer = setTimeout(() => resolve("unknown"), limitMs); }),
    ]);
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

async function tail(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const { size } = await file.stat(), from = Math.max(0, size - TAIL_BYTES), bytes = Buffer.alloc(size - from);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, from);
    return bytes.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

function leaves(text: string, itemId: string): CodexLeaves {
  const scripts = new Map<string, string>();
  let called: CodexLeaves | undefined;
  for (const line of text.split("\n")) {
    if (!line.includes("tool_call") && !line.includes("function_call")) continue;
    let item: { type?: unknown; name?: unknown; call_id?: unknown; arguments?: unknown; input?: unknown; output?: unknown } | null | undefined;
    try { item = JSON.parse(line)?.payload; } catch { continue; }
    if (typeof item?.call_id !== "string") continue;
    if (item.type === "function_call" && item.call_id === itemId) {
      try {
        const wanted = JSON.parse(String(item.arguments))?.sandbox_permissions;
        called = wanted == null || wanted === "use_default" ? "no" : "yes";
      } catch { called = "unknown"; }
    }
    if (item.type === "custom_tool_call" && item.name === "exec") scripts.set(item.call_id, String(item.input));
    if (item.type === "custom_tool_call_output" && ended(item.output)) scripts.delete(item.call_id);
  }
  if (called) return called;
  return !scripts.size ? "unknown" : [...scripts.values()].some(input => ASKS_OUT.test(input) || NOT_WRITTEN_OUT.test(input)) ? "perhaps" : "no";
}

/** Codex's own words for a script that is over. One may answer before (`notify`), or go on after it ("Script running with cell ID"). */
function ended(output: unknown): boolean {
  const first = Array.isArray(output) ? (output[0] as { text?: unknown } | null)?.text : null;
  return typeof first === "string" && /^Script \w+\n/.test(first);
}
