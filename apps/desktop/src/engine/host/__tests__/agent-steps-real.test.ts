// Each real agent as a person's computer has it, installed as there, in one chat from its first answer until its person loses the
// right to it. A scripted model tells it what to do, so no account, key or paid call takes part. Run with
// `ZEROS_TEST_AGENT_MODES=1`; it loads the programs from their makers and needs what their own sandboxes need.
// ZEROS_TEST_HOMES: a folder for the homes other than the temporary one. ZEROS_TEST_CLAUDE_NESTED=1: as in host-modes-real.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderBinding } from "@zeros/protocol/identities";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { antigravityRuntime } from "../../agents/adapters/antigravity/runtime";
import { resetLoginShellPathForTests } from "../../agents/adapters/shared/login-shell-path";
import { closeState } from "../../git/state";
import type { HostAgentEvent } from "../adapter";
import { hostSessionGateway } from "../agent-gateway";
import { installHostAgent } from "../agent-cli";
import { runningPrograms } from "../agent-install";
import { hostAgentInventory } from "../agent-inventory";
import { agentReleases, isInstallableAgent } from "../agent-releases";
import { HostAgentSessions, type HostSessionProvider } from "../agent-sessions";
import { hostProfileLayout } from "../profile";
import { SessionMarks } from "../session-marks";
import { cursorStandIn } from "./cursor-stand-in";
import { model, scripted, type ToolCall } from "./scripted-agents";

vi.mock("../../agents/adapters/claude-sdk/host-sandbox", async original => {
  const actual = await original<typeof import("../../agents/adapters/claude-sdk/host-sandbox")>();
  return { ...actual, ...(process.env.ZEROS_TEST_CLAUDE_NESTED === "1" && { claudeHostSandboxStatus: async () => ({ available: true }) }) };
});

const windows = process.platform === "win32", system = `${process.platform}-${process.arch}`;
const target = (antigravityRuntime.targets as Record<string, { archiveUrl: string; integrity: string; executablePath: string } | undefined>)[system];
const AGENTS = (["claude", "codex", "cursor", "opencode", "antigravity"] as const).filter(provider => isInstallableAgent(provider) ? agentReleases(provider).length : target);

/** Zeros doesn't install Antigravity: its person did, and signed in with a key. The program itself gets the scripted model's address. */
async function installAntigravity(home: string, url: string) {
  const at = join(home, "antigravity"), bin = join(home, ".local", "bin"), { archiveUrl, integrity, executablePath } = target!;
  const archive = Buffer.from(await (await fetch(archiveUrl)).arrayBuffer());
  expect(`sha512-${createHash("sha512").update(archive).digest("base64")}`).toBe(integrity);
  for (const folder of [at, bin]) mkdirSync(folder, { recursive: true });
  execFileSync("tar", ["-xzf", "-", "-C", at], { input: archive });
  writeFileSync(join(bin, "agy"), `#!/bin/bash\nexport GEMINI_API_KEY=offline GOOGLE_GEMINI_BASE_URL=${new URL(url).origin}\nexec '${join(at, executablePath)}' "$@"\n`);
  chmodSync(join(bin, "agy"), 0o755);
  const signedIn = join(home, ".zeros-host", "antigravity", "antigravity-cli", "cache");
  mkdirSync(signedIn, { recursive: true });
  writeFileSync(join(signedIn, "acp-auth-state.json"), JSON.stringify({ methodId: "gemini-api-key" }));
}

/** How each agent changes "before" to "after" in a file with its own tools. */
const edit: Record<(typeof AGENTS)[number], (file: string) => ToolCall[]> = {
  claude: file => [{ tool: "Read", input: { file_path: file } }, { tool: "Edit", input: { file_path: file, old_string: "before", new_string: "after" } }],
  codex: file => [{ tool: "apply_patch", input: `*** Begin Patch\n*** Update File: ${file}\n@@\n-before\n+after\n*** End Patch` }],
  cursor: file => [{ tool: "write", input: { 1: file, 2: "after\n" } }],
  opencode: file => [{ tool: "read", input: { path: file } }, { tool: "edit", input: { path: file, oldString: "before", newString: "after" } }],
  antigravity: file => [{ tool: "edit_file", input: { Path: file, Target: "before", Replacement: "after" } }],
};

async function computer(provider: HostSessionProvider & (typeof AGENTS)[number]) {
  const root = realpathSync.native(mkdtempSync(join(realpathSync.native(process.env.ZEROS_TEST_HOMES ?? tmpdir()), "agent-steps-"))), home = join(root, "home"), profile = join(root, "profile"), checkout = join(profile, "workspaces", "a");
  // An installed agent's files are read-only.
  onTestFinished(() => { if (!windows) execFileSync("chmod", ["-R", "u+w", root]); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  // Windows removes no database that is still open.
  onTestFinished(() => closeState());
  for (const folder of [home, checkout]) mkdirSync(folder, { recursive: true });
  execFileSync("git", ["init", "-q", checkout]);
  const at = (name: string) => join(checkout, name);

  /** What the model does next, and all it was sent. */
  const next: (string | ToolCall)[] = [], sent: string[] = [];
  const url = await model(text => { sent.push(text); return next.shift(); }, [], undefined, false);
  scripted({ home, checkout, root }, url);
  if (process.env.ZEROS_TEST_CLAUDE_NESTED === "1") {
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ sandbox: { enableWeakerNestedSandbox: true } }));
  }
  if (windows) vi.stubEnv("USERPROFILE", home);
  else vi.stubEnv("SHELL", "/bin/sh");
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", join(root, "settings"));
  resetLoginShellPathForTests();
  onTestFinished(() => resetLoginShellPathForTests());
  if (provider === "cursor") {
    // Cursor keeps a conversation on this computer and sends it back by its checksums.
    const said: { role: string; content: string }[] = [], checksum = (message: object) => createHash("sha256").update(JSON.stringify(message)).digest();
    const server = await cursorStandIn(async turn => {
      sent.push([turn.text, ...said.filter(message => turn.request.includes(checksum(message))).map(message => message.content)].join("\n"));
      said.push({ role: "user", content: turn.text });
      turn.keep(said);
      for (let act = next.shift(); act; act = next.shift())
        await (typeof act === "string" ? turn.mcp("custom-user-tools", "run_command", { command: act }) : turn.exec(act.tool as "write", act.input as Record<number, string>));
      turn.say("done");
    });
    onTestFinished(() => server.close());
    vi.stubEnv("CURSOR_BACKEND_URL", server.url);
    mkdirSync(join(home, ".cursor", "sdk"), { recursive: true });
    writeFileSync(join(home, ".cursor", "sdk", "auth.json"), JSON.stringify({ version: 1, backendUrl: "https://api2.cursor.sh", apiKey: "key_synthetic-test-only", createdAtMs: 1 }));
  }

  if (isInstallableAgent(provider)) await installHostAgent(provider, { home });
  else await installAntigravity(home, url);
  const inventory = hostAgentInventory(() => [profile], undefined, home), { agents } = await inventory.list({ refresh: true });
  const row = agents.find(agent => agent.provider === provider)!;

  const seen: HostAgentEvent[] = [], chatId = randomUUID(), kept = new Map<string, ProviderBinding>();
  const bindings = { get: (id: string) => kept.get(id) ?? null, set: (id: string, _: string, binding: ProviderBinding) => { kept.set(id, binding); }, clear: (id: string) => { kept.delete(id); } };
  let says: "allow" | "deny" | "nothing" = "allow", may = true;
  const start = (): HostAgentSessions => new HostAgentSessions(events => hostSessionGateway({ profileRoot: profile, privateRoots: () => [profile, checkout], events }), () => inventory.signInTarget(provider)?.runtime, event => {
    seen.push(event);
    if (event.kind === "permission" && says !== "nothing") setImmediate(() => sessions.answer(event.providerRequestId, "permission", { decision: says as "allow" | "deny" }));
  }, () => {}, home, undefined, bindings, () => {}, undefined, undefined, SessionMarks.of(randomUUID(), hostProfileLayout(profile).runtimeDir));
  let sessions = start();
  onTestFinished(() => sessions.stop());

  const send = (prompt: string) => {
    const turnId = randomUUID(), started = sessions.start({ chatId, turnId, provider, cwd: checkout, nativeWorkspaceId: "w", prompt, authorize: () => may });
    return { turnId, started, about: () => seen.filter(event => event.turnId === turnId) };
  };
  const ended = async ({ about }: ReturnType<typeof send>) => {
    await vi.waitFor(() => expect(about().some(event => event.kind === "done")).toBe(true), { timeout: 60_000, interval: 50 });
    const text = about().flatMap(event => event.kind === "text" ? [event.text] : event.kind === "update" && event.update.sessionUpdate === "agent_message_chunk" ? [event.update.text] : []).join("");
    return { asked: about().filter(event => event.kind === "permission").length, text, ended: about().flatMap(event => event.kind === "done" ? [event.stopReason] : [])[0] };
  };
  return {
    row, next, sent, at, seen, chatId, send, ended,
    get sessions() { return sessions; },
    /** One message, what the model does with it, and what the person says to each question. */
    async message(prompt: string, acts: (string | ToolCall)[] = [], answer: typeof says = "allow") {
      says = answer;
      next.splice(0, Infinity, ...acts);
      const turn = send(prompt);
      expect(turn.started).toBe(true);
      return ended(turn);
    },
    answers: (answer: typeof says) => { says = answer; },
    takeRight: () => { may = false; sessions.recheck(); },
    async restart() { await sessions.stop(); sessions = start(); },
    running: async () => (windows
      ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.ExecutablePath }"], { encoding: "utf8", windowsHide: true }).split(/\r?\n/)
      : await runningPrograms()).filter(file => file.startsWith(root)),
  };
}

/** Writes a first file, then after eight seconds a second one. */
const LONG = "echo started > started.txt; sleep 8; echo late > late.txt";
const pause = (ms: number) => new Promise(done => { setTimeout(done, ms); });

describe.runIf(process.env.ZEROS_TEST_AGENT_MODES === "1")("a real agent, from its installation to the end of its person's right", () => {
  it.each(AGENTS)("%s", async provider => {
    const at = await computer(provider), done = { text: "done", ended: "end_turn" }, steps: Record<string, unknown> = {};
    const step = async (name: string, what: () => Promise<unknown>) => { steps[name] = await what().catch((error: unknown) => String(error)); };
    const write = (text: string) => writeFileSync(at.at("note.txt"), `${text}\n`), note = () => readFileSync(at.at("note.txt"), "utf8").trim();
    /** The command runs, `end` happens, and what comes after it in the command never does. */
    const cut = async (end: (turn: ReturnType<typeof at.send>) => void) => {
      for (const name of ["started.txt", "late.txt"]) rmSync(at.at(name), { force: true });
      at.answers("allow");
      at.next.splice(0, Infinity, LONG);
      const turn = at.send("Take your time.");
      await vi.waitFor(() => expect(existsSync(at.at("started.txt"))).toBe(true), { timeout: 60_000, interval: 50 });
      const from = Date.now();
      end(turn);
      const { ended } = await at.ended(turn), quick = Date.now() - from < 6_000;
      await pause(9_000 - (Date.now() - from));
      return { ended, quick, late: existsSync(at.at("late.txt")) };
    };

    await step("found", async () => [at.row.runtime?.source, at.row.runtime?.version]);
    await step("first answer", () => at.message("Remember the word PINEAPPLE."));
    await step("a command, and yes", async () => ({ ...await at.message("Run it.", ["echo ran > ran.txt"]), ran: existsSync(at.at("ran.txt")) }));
    await step("an edit, and yes", async () => { write("before"); return { ...await at.message("Change it.", edit[provider](at.at("note.txt"))), note: note() }; });
    await step("a command, and no", async () => ({ asked: (await at.message("Run it.", ["echo no > no.txt"], "deny")).asked, ran: existsSync(at.at("no.txt")) }));
    await step("an edit, and no", async () => { write("before"); return { asked: (await at.message("Change it.", edit[provider](at.at("note.txt")), "deny")).asked, note: note() }; });
    await step("Stop while it runs a command", () => cut(turn => at.sessions.cancel(at.chatId, turn.turnId)));
    await step("the message after Stop", () => at.message("Go on."));
    await step("after a restart", async () => {
      await at.restart();
      at.sent.length = 0;
      return { ...await at.message("What was the word?"), remembers: at.sent.some(text => text.includes("PINEAPPLE")) };
    });
    await step("the right goes while it runs a command", () => cut(() => at.takeRight()));
    await step("a message without the right", async () => {
      const { started } = at.send("Go on.");
      // As a host does once that turn is over.
      at.takeRight();
      await vi.waitFor(async () => expect(await at.running()).toEqual([]), { timeout: windows ? 30_000 : 10_000, interval: 200 });
      return { started };
    });

    // Known limitation, a tripwire for a Codex that closes it: on Windows its own tool for edits refuses to work where something
    // is hidden from it. Its commands do work there.
    const edits = !(windows && provider === "codex"), version = isInstallableAgent(provider) ? agentReleases(provider)[0]!.version : antigravityRuntime.version;
    expect(steps).toEqual({
      found: [isInstallableAgent(provider) ? "managed" : "installed", version],
      "first answer": { asked: 0, ...done },
      "a command, and yes": { asked: 1, ...done, ran: true },
      "an edit, and yes": edits ? { asked: 1, ...done, note: "after" } : { asked: 0, ...done, note: "before" },
      "a command, and no": { asked: 1, ran: false },
      "an edit, and no": { asked: edits ? 1 : 0, note: "before" },
      "Stop while it runs a command": { ended: "cancelled", quick: true, late: false },
      "the message after Stop": { asked: 0, ...done },
      "after a restart": { asked: 0, ...done, remembers: true },
      "the right goes while it runs a command": { ended: "cancelled", quick: true, late: false },
      "a message without the right": { started: false },
    });
  }, 10 * 60_000);
});
