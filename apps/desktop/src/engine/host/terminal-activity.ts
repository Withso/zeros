import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";

/** A detached job may no longer have the shell as a parent. This mark is
 * separate from agent sessions, whose jobs the host actively cleans up. */
export const terminalMark = () => ({ ZEROS_TERMINAL: randomUUID() });

type Entry = { parent: number; name: string; state: string; age: number; mark?: string | null };
type Table = Map<number, Entry>;
let reading: Promise<Table> | undefined;

async function processes() {
  const mac = process.platform === "darwin";
  const columns = ["pid", "ppid", "uid", "stat", "ucomm", mac ? "command" : "etimes"];
  const { stdout } = await promisify(execFile)("/bin/ps", ["-A", ...mac ? ["-E", "-ww"] : [],
    ...columns.flatMap(name => ["-o", name + "="])], { env: { LC_ALL: "C" }, timeout: 3000, maxBuffer: 64 * 1024 * 1024 });
  const table: Table = new Map();
  await Promise.all(stdout.trimEnd().split("\n").map(async line => {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(.*)$/.exec(line);
    if (!row) throw new Error("unreadable process");
    const [, id, parent, uid, state, name, command] = row;
    if (state!.startsWith("Z")) return;
    const age = mac ? 0 : Number(command);
    let mark: string | undefined | null;
    if (Number(uid) === process.getuid?.()) {
      try {
        const text = mac ? command! : await readFile(`/proc/${id}/environ`, "latin1");
        mark = /(?:^|[\0 ])ZEROS_TERMINAL=([a-f0-9-]{36})(?=[\0 ]|$)/.exec(text)?.[1];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        mark = null;
      }
    }
    table.set(Number(id), { parent: Number(parent), name: basename(name!), state: state!, age, mark });
  }));
  return table;
}

export function shellIdle(root: number, shell: string, mark: string, wrapped = false) {
  const name = basename(shell);
  return async () => {
    if (!/^(?:bash|zsh|sh|fish|dash|ksh)$/.test(name)) return false;
    // Check all quiet terminals together. No command lines or environments are retained.
    const table = await (reading ??= processes().finally(() => { reading = undefined; }));
    const marked = [...table].filter(([, row]) => row.mark === mark);
    if (marked.length !== 1) return false;
    const [pid, row] = marked[0]!;
    // A sleeping shell in the terminal's foreground group. The first child
    // on any branch of its process tree is enough to rule out idleness.
    if (row.name !== name || !row.state.startsWith("S") || !row.state.includes("+")) return false;
    for (const child of table.values()) {
      if (child.parent === pid) return false;
      // An unreadable process could have inherited this shell's mark unless it predates it.
      if (child.mark === null && !(child.age > row.age)) return false;
    }
    if (!wrapped) return pid === root;
    // The restricted Linux terminal has a second PTY inside script and bwrap.
    if (table.get(row.parent)?.name !== "script") return false;
    let at = row.parent;
    for (let depth = 0; at && depth < 8; depth++) {
      if (at === root) return true;
      at = table.get(at)?.parent ?? 0;
    }
    return false;
  };
}
