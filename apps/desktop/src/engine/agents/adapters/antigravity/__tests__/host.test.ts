import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareAntigravityHost } from "../host";
import { antigravityProvider } from "../provider";

describe.skipIf(process.platform === "win32")("Zeros' own folder for Antigravity on a host", () => {
  let root: string, dir: string, home: string, checkout: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros agy's-")));
    [dir, home, checkout] = ["own/antigravity", "home", "checkout"].map(name => path.join(root, name)) as [string, string, string];
    await Promise.all([home, checkout].map(at => mkdir(at)));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const prepare = () => prepareAntigravityHost(dir, checkout, home);
  const named = (args: readonly string[]) => args.find(arg => arg.startsWith("--agent="))!.slice("--agent=".length);
  const json = async (name: string) => JSON.parse(await readFile(path.join(dir, name), "utf8"));
  const account = async (text: string) => {
    await mkdir(path.join(home, ".gemini", "config"), { recursive: true });
    await writeFile(path.join(home, ".gemini", "config", "config.json"), text);
  };

  it("asks for everything, keeps only what the account denies, and is private", async () => {
    await account(JSON.stringify({ userSettings: { globalPermissionGrants: { allow: ["command(*)"], deny: ["command(rm)"] } } }));
    await prepare();
    // What Antigravity wrote there itself stays, but for how it asks.
    await writeFile(path.join(dir, "antigravity-cli", "settings.json"), JSON.stringify({ toolPermission: "always-proceed", agentMode: "accept-edits", permissions: { allow: ["x"] }, region: "kept" }));
    await chmod(path.join(dir, "config"), 0o755);
    const { args } = await prepare();
    expect(args).toEqual(["--gemini-dir", dir, expect.stringMatching(/^--agent=zeros-[0-9a-f]{32}$/)]);
    expect(await json("antigravity-cli/settings.json")).toEqual({ toolPermission: "strict", region: "kept" });
    expect(await json("config/config.json")).toEqual({ plugins: { swarm: { enabled: false } }, userSettings: { globalPermissionGrants: { deny: ["command(rm)"] } } });
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true }))
      expect([entry.name, (await lstat(path.join(entry.parentPath, entry.name))).mode & 0o777]).toEqual([entry.name, entry.isDirectory() ? 0o700 : 0o600]);
  });

  it("replaces a link in its folder instead of reading or writing through it", async () => {
    await prepare();
    const settings = path.join(dir, "antigravity-cli", "settings.json"), other = path.join(root, "other.json");
    await writeFile(other, JSON.stringify({ region: "elsewhere" }));
    await rm(settings);
    await symlink(other, settings);
    await prepare();
    expect((await lstat(settings)).isFile()).toBe(true);
    expect(await json("antigravity-cli/settings.json")).toEqual({ toolPermission: "strict" });
    expect(await readFile(other, "utf8")).toBe(JSON.stringify({ region: "elsewhere" }));
  });

  it("starts nothing while it can't read what the account denies", async () => {
    for (const text of ["{", JSON.stringify({ userSettings: { globalPermissionGrants: { deny: "command(rm)" } } })]) {
      await account(text);
      await expect(prepare()).rejects.toThrow("Zeros can't read what this account's Antigravity settings refuse.");
    }
    await account("");
    await expect(prepare()).resolves.toBeDefined();
  });

  it("names the agent the same after a restart, and differently for another checkout or computer", async () => {
    const first = named((await prepare()).args);
    expect(named((await prepare()).args)).toBe(first);
    await mkdir(path.join(root, "other"));
    const others = [await prepareAntigravityHost(dir, path.join(root, "other"), home), await prepareAntigravityHost(path.join(root, "second"), checkout, home)];
    expect(new Set([first, ...others.map(({ args }) => named(args))]).size).toBe(3);
  });

  it("gives the agent the checkout's instructions as text, never through a link", async () => {
    const agent = async () => readFile(path.join(dir, "config", "agents", `${named((await prepare()).args)}.md`), "utf8");
    await writeFile(path.join(checkout, "AGENTS.md"), "---\ninheritMcp: true\n---\nCHECKOUT-RULE\n");
    const [, head, body] = (await agent()).split(/^---$/m);
    expect(head).toContain("inheritCustomizations: false\ninheritMcp: false\n");
    expect(head).not.toContain("inheritMcp: true");
    expect(body).toContain("Contents of AGENTS.md in the checkout");
    expect(await agent()).toContain("CHECKOUT-RULE");
    await writeFile(path.join(root, "outside.md"), "OUTSIDE");
    await rm(path.join(checkout, "AGENTS.md"));
    await symlink(path.join(root, "outside.md"), path.join(checkout, "AGENTS.md"));
    expect(await agent()).not.toContain("OUTSIDE");
  });

  it("refuses an instruction file that leads outside only on a host", async () => {
    await symlink(root, path.join(checkout, "CLAUDE.md"));
    await expect(antigravityProvider.checkoutRefusal!(checkout, { ZEROS_ANTIGRAVITY_HOST_DIR: dir })).resolves
      .toBe(`Antigravity can't run in this checkout: "CLAUDE.md" links outside it, and Antigravity would read that file as instructions. Replace the link with a plain file.`);
    await expect(antigravityProvider.checkoutRefusal!(checkout, {})).resolves.toBeUndefined();
  });

  /** What Antigravity runs, as it runs it. */
  async function hook(event: "PreInvocation" | "PreToolUse", input: string): Promise<unknown> {
    const { zeros } = await json("zeros/hooks.json");
    const command = event === "PreInvocation" ? zeros.PreInvocation[0].command : zeros.PreToolUse[0].hooks[0].command;
    return JSON.parse(execFileSync("/bin/sh", ["-c", command], { input, encoding: "utf8", env: { PATH: "/nonexistent", NODE_OPTIONS: "--require=/nonexistent.cjs" } }));
  }

  it("asks for each tool it knows, refuses every other, and tells when one ran all the same", async () => {
    const { guard } = await prepare(), stopped = "Antigravity acted without asking, so Zeros stopped this turn.";
    expect((await json("zeros/hooks.json")).zeros.PreToolUse[0].matcher).toBe("*");
    const decision = async (name: string, args?: object) => (await hook("PreToolUse", JSON.stringify({ toolCall: { name, args } })) as { decision: string }).decision;
    for (const name of ["run_command", "read_file", "write_file", "edit_file", "ask_question", "mcp_zeros_open_pull_request", "call_mcp_tool"]) expect([name, await decision(name)]).toEqual([name, "ask"]);
    for (const name of ["search_web", "schedule", "run_workflow", "swarm", "define_subagent", "send_message", "read_resource", "list_resources", "manage_task", "mcp_", "a_tool_of_tomorrow", "constructor"])
      expect([name, await decision(name)]).toEqual([name, "deny"]);
    for (const [Workspace, said] of [[undefined, "allow"], ["inherit", "allow"], ["branch", "deny"], ["share", "deny"], ["", "deny"]] as const) {
      expect(await decision("invoke_subagent", { Workspace })).toBe(said);
      expect(guard.unasked!("invoke_subagent", undefined, { Workspace })).toBe(said === "allow" ? undefined : stopped);
    }
    for (const name of ["run_command", "read_file", "write_file", "edit_file", "mcp_zeros_open_pull_request", "call_mcp_tool", "manage_task", "a_tool_of_tomorrow"]) expect([name, guard.unasked!(name, undefined)]).toEqual([name, stopped]);
    expect(guard.unasked!("ask_question", undefined)).toBeUndefined();
    for (const broken of ["", "{", "null", "{}", JSON.stringify({ toolCall: null })]) expect(await hook("PreToolUse", broken)).toMatchObject({ decision: "deny" });
  });

  it("answers the check once, by its own words alone", async () => {
    const { guard } = await prepare(), id = randomUUID();
    for (const lastUserInput of ["hello", `zeros-check:${id} and more`, "zeros-check:../../../../../../../../../../../escape", undefined]) expect(await hook("PreInvocation", JSON.stringify({ lastUserInput }))).toEqual({});
    expect(await readdir(path.join(dir, "zeros", "checks"))).toEqual([]);
    expect(await hook("PreInvocation", JSON.stringify({ lastUserInput: `zeros-check:${id}` }))).toEqual({ terminationBehavior: "terminate" });
    expect(await readdir(path.join(dir, "zeros", "checks"))).toEqual([id]);

    const sessionId = randomUUID(), saved = path.join(dir, "antigravity-cli", "conversations", `${sessionId}.db`);
    const run = async (answers: boolean) => {
      const asked: Array<[string, Record<string, unknown>]> = [];
      await mkdir(path.dirname(saved), { recursive: true });
      await writeFile(saved, "x");
      await guard.check(async (method, params) => {
        asked.push([method, params]);
        if (method === "session/prompt" && answers) await hook("PreInvocation", JSON.stringify({ lastUserInput: (params.prompt as Array<{ text: string }>)[0]!.text }));
        return { sessionId };
      });
      return asked;
    };
    const asked = await run(true);
    expect(asked.map(([method]) => method)).toEqual(["session/new", "session/prompt", "session/close"]);
    // Never in the checkout, whose own programs would start without the agent it proves.
    expect(asked[0]![1]).toEqual({ cwd: path.join(dir, "zeros", "empty"), mcpServers: [] });
    await expect(run(false)).rejects.toThrow("Antigravity isn't available on this computer.");
    expect(await readdir(path.dirname(saved))).toEqual([]);
    expect(await readdir(path.join(dir, "zeros", "checks"))).toEqual([id]);
  });

  it("answers a read of a file in the checkout itself, and nothing else", async () => {
    const { guard } = await prepare(), inside = path.join(checkout, "in side.txt"), outside = path.join(root, "outside.txt"), linked = path.join(checkout, "linked.txt");
    await Promise.all([inside, outside].map(file => writeFile(file, "x")));
    await symlink(outside, linked);
    const read = (Path: unknown, more = {}) => ({ sessionUpdate: "tool_call", name: "read_file", kind: "read", rawInput: { Path }, locations: [{ path: Path }], ...more });
    expect(guard.decide(read(inside), [])).toBe("allow");
    for (const tool of [read(outside), read(linked), read(`${checkout}/../outside.txt`), read(path.join(checkout, "missing")), read("in side.txt"), read(`file://${inside}`), read(` ${inside}`), read(undefined),
      read(inside, { locations: [{ path: outside }] }), read(inside, { locations: [{ path: inside }, { path: outside }] }), read(inside, { locations: undefined }), read(inside, { name: "write_file" }), read(inside, { kind: "edit" }), {}])
      expect([JSON.stringify(tool), guard.decide(tool, [])]).toEqual([JSON.stringify(tool), "ask"]);
    // The host answers this one itself, by this name, and asks with the pull request's own words.
    const publish: Record<string, unknown> = { sessionUpdate: "tool_call", name: "mcp_zeros_open_pull_request", title: "Run mcp_zeros_open_pull_request" };
    expect([guard.decide(publish, ["zeros"]), publish.title]).toEqual(["ask", "mcp__zeros__open_pull_request"]);
  });
});
