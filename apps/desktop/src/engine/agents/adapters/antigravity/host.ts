import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { openBoundedFileSync } from "../../../files/bounded-read-sync";
import { AgentFailureError } from "../../types";
import type { AcpSessionGuard } from "../acp/descriptor";
import { openCodeCheckoutInstructions } from "../opencode/checkout-instructions";
import { insideCheckout } from "../shared/inside-checkout";
import { markAntigravityMcpCall } from "./updates";

/** Set in a host session's environment: the folder of Zeros' own that Antigravity uses there, in place of the account's. */
export const ANTIGRAVITY_HOST_DIR_ENV = "ZEROS_ANTIGRAVITY_HOST_DIR";

/**
 * On Linux Antigravity 1.5.23 finds the session's key store by itself, so
 * only an address nothing answers at keeps its sign-in in its own folder. On
 * a Mac the sign-in is the login Keychain's, whichever folder it is given.
 */
export const antigravityHostKeyStore = (platform: NodeJS.Platform = process.platform): Record<string, string> =>
  platform === "linux" ? { DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/zeros" } : {};

export const antigravityHostTokenFile = (dir: string) => path.join(dir, "antigravity-cli", "antigravity-oauth-token");

/** A session gets these, and what a connected server offers: up to 1.5 each tool by its own name, later all by `call_mcp_tool`. Reading, or a person's yes, answers each. */
const TOOLS = ["run_command", "read_file", "write_file", "edit_file"];
const CHECK = "zeros-check:";
const unavailable = () => new AgentFailureError({
  kind: "protocol-error", stage: "newSession", agentId: "antigravity", message: "Antigravity isn't available on this computer.",
});

/** What the hook lets run without a question. */
const isHelper = (name: string, input: { Workspace?: unknown } = {}) =>
  name === "invoke_subagent" && (input.Workspace === undefined || input.Workspace === "inherit");

/**
 * Runs before each tool. What it doesn't name is refused, so a tool a later
 * Antigravity adds is too: some never ask by themselves. One of them,
 * `manage_task`, is offered whatever the agent's own list says, and types into
 * a command that is already running. The hook also answers the session check,
 * which ends before the agent works: a model only gives it a title.
 */
const HOOK = `const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const asks = new Set(${JSON.stringify([...TOOLS, "ask_question", "call_mcp_tool"])});
const refuse = { decision: "deny", reason: "Not available on this computer." };
function tool({ name, args = {} }) {
  if (asks.has(name) || /^mcp_./.test(name)) return { decision: "ask" };
  // A helper only acts by tools that ask themselves. Any other workspace is a new worktree or another agent's.
  return name === "invoke_subagent" && (args.Workspace === undefined || args.Workspace === "inherit") ? { decision: "allow" } : refuse;
}
function answer(input) {
  if (process.argv[2] === "tool") return tool(input.toolCall);
  const id = /^${CHECK}([0-9a-f-]{36})$/.exec(String(input.lastUserInput).trim())?.[1];
  if (!id) return {};
  writeFileSync(join(__dirname, "checks", id), "", { mode: 0o600, flag: "wx" });
  return { terminationBehavior: "terminate" };
}
let text = "";
process.stdin.setEncoding("utf8").on("data", part => { text += part; }).on("end", () => {
  let said = refuse;
  try { said = answer(JSON.parse(text)); } catch {}
  process.stdout.write(JSON.stringify(said));
});
`;

const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

async function privateFolder(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw new Error("The Zeros folder for Antigravity isn't private.");
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
  return dir;
}

/** Null where nothing or no ordinary file has that name. A file another chat's start replaces meanwhile is still read whole. */
function plainFile(file: string): string | null {
  try {
    const fd = openBoundedFileSync(file, path.dirname(file));
    try { return fs.readFileSync(fd, "utf8"); } finally { fs.closeSync(fd); }
  } catch (error) {
    if (["ENOENT", "ELOOP", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

/** Whole or not at all, since another chat's Antigravity may be reading it. */
async function put(file: string, text: string): Promise<void> {
  if (plainFile(file) === text) return;
  const stage = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(stage, text, { mode: 0o600, flag: "wx" });
    await rename(stage, file);
  } finally {
    await rm(stage, { force: true });
  }
}

const accountSettings = z.object({ userSettings: z.object({ globalPermissionGrants: z.object({ deny: z.array(z.string()).optional() }).optional() }).optional() });

/** What the account's own Antigravity refuses stays refused. What it allows isn't taken over. */
async function accountDenies(home: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(path.join(home, ".gemini", "config", "config.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    return text.trim() ? accountSettings.parse(JSON.parse(text)).userSettings?.globalPermissionGrants?.deny ?? [] : [];
  } catch {
    throw new AgentFailureError({ kind: "protocol-error", stage: "newSession", agentId: "antigravity",
      message: "Zeros can't read what this account's Antigravity settings refuse. Correct ~/.gemini/config/config.json on that computer." });
  }
}

async function settings(file: string): Promise<Record<string, unknown>> {
  try {
    return z.record(z.string(), z.unknown()).parse(JSON.parse(plainFile(file) ?? "{}"));
  } catch {
    return {};
  }
}

/** Kept, so a chat finds its agent again after a restart. */
async function secret(file: string): Promise<string> {
  const saved = plainFile(file);
  if (saved && /^[0-9a-f]{64}$/.test(saved)) return saved;
  await put(file, randomBytes(32).toString("hex"));
  return plainFile(file) ?? "";
}

const agent = (name: string, description: string, tools: readonly string[], hooks: string, body: string, helpers: readonly string[] = []) => [
  "---", `name: ${name}`, `description: ${description}`,
  // Without the first the checkout's rules, hooks and plugins load, without the second its servers start.
  "inheritCustomizations: false", "inheritMcp: false",
  `tools: ${JSON.stringify(tools)}`, `hooks: ${JSON.stringify([hooks])}`, `agents: ${JSON.stringify(helpers)}`, "---", body, "",
].join("\n");

/**
 * Zeros' own folder for Antigravity on a host, written before each start:
 * settings that ask, the account's refusals, the hook, and an agent of this
 * checkout. A checkout's own agent of the same name would replace it, so the
 * name can't be known there.
 */
export async function prepareAntigravityHost(dir: string, cwd: string, home = homedir()): Promise<{ args: string[]; guard: AcpSessionGuard }> {
  if (!path.isAbsolute(dir)) throw new Error("The Zeros folder for Antigravity isn't absolute.");
  const checkout = await realpath(cwd);
  await privateFolder(dir);
  const [cli, config, own] = await Promise.all(["antigravity-cli", "config", "zeros"].map(name => privateFolder(path.join(dir, name)))) as [string, string, string];
  const [agents, checks, empty] = await Promise.all([path.join(config, "agents"), path.join(own, "checks"), path.join(own, "empty")].map(privateFolder)) as [string, string, string];

  const { permissions: _permissions, agentMode: _agentMode, ...kept } = await settings(path.join(cli, "settings.json"));
  await put(path.join(cli, "settings.json"), JSON.stringify({ ...kept, toolPermission: "strict" }));
  await put(path.join(config, "config.json"), JSON.stringify({
    plugins: { swarm: { enabled: false } }, userSettings: { globalPermissionGrants: { deny: await accountDenies(home) } },
  }));

  const hook = path.join(own, "hook.cjs"), hooks = path.join(own, "hooks.json");
  await put(hook, HOOK);
  // The environment of the session names no program or option this one would load.
  const command = (event: string) => ({ command: `/usr/bin/env -i ${quoted(process.execPath)} ${quoted(hook)} ${event}` });
  await put(hooks, JSON.stringify({ zeros: { PreInvocation: [command("check")], PreToolUse: [{ matcher: "*", hooks: [command("tool")] }] } }));

  const name = `zeros-${createHmac("sha256", await secret(path.join(own, "secret"))).update(checkout).digest("hex").slice(0, 32)}`;
  const instructions = openCodeCheckoutInstructions(checkout);
  const write = async (part: string, description: string, tools: readonly string[], role: string, helpers?: readonly string[]) => {
    const file = path.join(agents, `${part}.md`);
    await put(file, agent(part, description, tools, hooks, [role, ...(instructions ? [instructions] : [])].join("\n\n"), helpers));
    return file;
  };
  const asked = "They are asked before each command and change.";
  const helper = await write(`${name}-helper`, "Works on one part of the task in the same checkout.", TOOLS, `You are helping with one part of a task in a person's checkout. ${asked}`);
  await write(name, "Zeros", [...TOOLS, "invoke_subagent", "ask_question"], `You are working with a person in their checkout. ${asked}`, [helper]);

  return {
    args: ["--gemini-dir", dir, `--agent=${name}`],
    guard: {
      check: request => check(request, dir, checks, empty), decide: (tool, servers) => decide(tool, servers, checkout),
      unasked: (name, _mode, input) => name === "ask_question" || isHelper(name, input as { Workspace?: unknown } | undefined) ? undefined
        : "Antigravity acted without asking, so Zeros stopped this turn.",
    },
  };
}

/**
 * A missing agent or hook is ignored without a word, so the hook has to show
 * that it runs before the chat's own session opens. Tried in an empty folder:
 * without them the checkout's own programs would start.
 */
async function check(request: Parameters<AcpSessionGuard["check"]>[0], dir: string, checks: string, empty: string): Promise<void> {
  const id = randomUUID(), mark = path.join(checks, id);
  const { sessionId } = z.object({ sessionId: z.uuid() }).parse(await request("session/new", { cwd: empty, mcpServers: [] }));
  try {
    await request("session/prompt", { sessionId, prompt: [{ type: "text", text: CHECK + id }] });
    if (plainFile(mark) === null) throw unavailable();
  } finally {
    await request("session/close", { sessionId }).catch(() => undefined);
    const cli = path.join(dir, "antigravity-cli");
    await Promise.all([mark, path.join(cli, "brain", sessionId), path.join(cli, "annotations", `${sessionId}.pbtxt`),
      ...["", "-wal", "-shm"].map(end => path.join(cli, "conversations", `${sessionId}.db${end}`))]
      .map(file => rm(file, { recursive: true, force: true }).catch(() => undefined)));
  }
}

const read = z.object({
  name: z.literal("read_file"), kind: z.literal("read"),
  rawInput: z.object({ Path: z.string() }), locations: z.tuple([z.object({ path: z.string() })]),
});

/** Only a file that is there, by the one name both sides give it: what Antigravity would make of any other is its own. */
function decide(tool: Record<string, unknown>, servers: readonly string[], checkout: string): "allow" | "ask" {
  markAntigravityMcpCall(tool, servers);
  const asked = read.safeParse(tool);
  if (!asked.success) return "ask";
  const name = asked.data.rawInput.Path;
  return path.isAbsolute(name) && name === name.trim() && name === asked.data.locations[0].path && fs.existsSync(name) &&
    insideCheckout(fs, path, checkout, name) ? "allow" : "ask";
}
