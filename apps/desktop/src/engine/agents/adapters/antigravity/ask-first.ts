import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { assertPrivateDirectory, createRunDirectory } from "../../../env/private-directory";
import type { AcpSessionGuard } from "../acp/descriptor";

const EDITS = ["write_file", "edit_file"], ASKS = new RegExp(`^(?:run_command|${EDITS.join("|")}|mcp_.+)$`);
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

/**
 * For an account whose own settings say `always-proceed`, where nothing would
 * ask although the chat's mode says so. The account's files stay as they are.
 * It is the same in "Full access", which can change during a chat: Zeros
 * answers there itself.
 */
export function askFirst(root: string | undefined, home = homedir()): { args: string[]; guard: AcpSessionGuard } | undefined {
  const cli = path.join(root ?? path.join(home, ".gemini"), "antigravity-cli");
  let settings: string;
  try { settings = readFileSync(path.join(cli, "settings.json"), "utf8"); } catch { return undefined; }
  if (!/"toolPermission"\s*:\s*"always-proceed"/.test(settings)) return undefined;
  return {
    args: ["--add-dir", hookFolder()],
    guard: {
      check: async () => {},
      // Its own plan of a chat, which no other account is asked about.
      decide: ({ name, rawInput }) => {
        const file = name === "write_file" && (rawInput as { Path?: unknown } | undefined)?.Path;
        return typeof file === "string" && path.resolve(file) === file && /^[0-9a-f-]{36}\/[\w-]+\.md$/.test(path.relative(path.join(cli, "brain"), file)) ? "allow" : "ask";
      },
      unasked: (name, mode) => ASKS.test(name) && !(mode === "accept-edits" && EDITS.includes(name))
        ? "Antigravity acted without asking, because its own settings allow everything (always-proceed). Zeros stopped this turn." : undefined,
    },
  };
}
