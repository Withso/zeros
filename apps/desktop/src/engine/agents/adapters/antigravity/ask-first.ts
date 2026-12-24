import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { assertPrivateDirectory, createRunDirectory } from "../../../env/private-directory";
import type { AcpSessionGuard } from "../acp/descriptor";

/** From 1.6 on, a connected tool runs through `call_mcp_tool` instead of a name of its own. */
const EDITS = ["write_file", "edit_file"], ASKS = new RegExp(`^(?:run_command|${EDITS.join("|")}|mcp_.+|call_mcp_tool)$`);
/** `force_ask` is Antigravity's own answer for "ask, whatever is allowed". Other hooks can't answer for it. */
const HOOKS = JSON.stringify({ zeros: { PreToolUse: [{ matcher: ASKS.source, hooks: [{ command: `echo '{"decision":"force_ask"}'` }] }] } });

let folder: string | undefined;
/** Zeros' own workspace folder for Antigravity, with only this file in it. */
function hookFolder(): string {
  try {
    if (folder) {
      assertPrivateDirectory(folder);
      if (readFileSync(path.join(folder, ".agents", "hooks.json"), "utf8") === HOOKS) return folder;
    }
  } catch { /* Made again. */ }
  const made = createRunDirectory("zeros-antigravity-");
  mkdirSync(path.join(made, ".agents"), { mode: 0o700 });
  writeFileSync(path.join(made, ".agents", "hooks.json"), HOOKS, { mode: 0o600, flag: "wx" });
  return folder = made;
}

/** Hidden names, of which Antigravity asks about `.git`, `.env` and more, also behind letters nobody sees. `_agents` and `_agent`
 * hold its settings as `.agents` does. "~" may be the short name of a hidden one on Windows. */
const APART = /^\p{Cf}*(?:\.|_agents?$)|~/iu;
/** A file of the project that anybody may change in "Accept edits", with no link on the way to it. */
function ordinary(project: string, file: string): boolean {
  if (!path.isAbsolute(file) || path.resolve(file) !== file || file === project) return false;
  let at = project;
  try {
    // A name outside starts with "..".
    return path.relative(project, file).split(path.sep).every(name => !APART.test(name) && !path.isAbsolute(name) &&
      !lstatSync(at = path.join(at, name), { throwIfNoEntry: false })?.isSymbolicLink());
  } catch { return false; }
}

/**
 * For an account whose own settings say `always-proceed`, where nothing would
 * ask although the chat's mode says so. The account's files stay as they are.
 * It is the same in "Full access", which can change during a chat: Zeros
 * answers there itself.
 */
export function askFirst(project: string, root: string | undefined, home = homedir()): { args: string[]; guard: AcpSessionGuard } | undefined {
  const cli = path.join(root ?? path.join(home, ".gemini"), "antigravity-cli");
  let settings: string;
  try { settings = readFileSync(path.join(cli, "settings.json"), "utf8"); } catch { return undefined; }
  if (!/"toolPermission"\s*:\s*"always-proceed"/.test(settings)) return undefined;
  return {
    args: ["--add-dir", hookFolder()],
    guard: {
      check: async () => {},
      // What no other account is asked about: a chat's own plan, and an edit in the mode for that, which from 1.6 on asks here too.
      decide: ({ name, rawInput }, _servers, mode) => {
        const file = EDITS.includes(String(name)) && (rawInput as { Path?: unknown } | undefined)?.Path;
        if (typeof file !== "string") return "ask";
        if (mode === "accept-edits" && ordinary(project, file)) return "allow";
        return name === "write_file" && path.resolve(file) === file && /^[0-9a-f-]{36}\/[\w-]+\.md$/.test(path.relative(path.join(cli, "brain"), file)) ? "allow" : "ask";
      },
      unasked: (name, mode) => ASKS.test(name) && !(mode === "accept-edits" && EDITS.includes(name))
        ? "Antigravity acted without asking, because its own settings allow everything (always-proceed). Zeros stopped this turn." : undefined,
    },
  };
}
