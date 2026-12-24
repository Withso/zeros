import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentGatewayEvents } from "../../../types";
import { resolveAgentCapabilityPorts } from "../../../capabilities";
import { createAcpAdapter } from "../../acp/index";
import { askFirst } from "../ask-first";
import { antigravityProvider } from "../provider";

const ALWAYS = { toolPermission: "always-proceed" }, STOPPED = /acted without asking/;
let root: string, home: string;
const put = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};
const account = (value: unknown) => put(path.join(home, ".gemini", "antigravity-cli", "settings.json"), value);

beforeEach(() => {
  // Antigravity asks less below the system's temporary folder. A socket's path must stay short.
  root = realpathSync(mkdtempSync(path.join(process.env.ZEROS_TEST_ANTIGRAVITY_BINARY ? homedir() : tmpdir(), "zeros-ask-first-")));
  home = path.join(root, "home");
  mkdirSync(home);
  vi.stubEnv("HOME", home);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

describe.skipIf(process.platform === "win32")("an account that allows everything", () => {
  it("gets one more folder with only the hook, and only such an account does", () => {
    for (const settings of [undefined, {}, { toolPermission: "request-review" }, "not json"]) {
      if (settings) account(settings);
      expect(askFirst(root, undefined, home)).toBeUndefined();
    }
    account(ALWAYS);
    const { args: [flag, folder] } = askFirst(root, undefined, home)!;
    expect([flag, readdirSync(folder!), readdirSync(path.join(folder!, ".agents"))]).toEqual(["--add-dir", [".agents"], ["hooks.json"]]);
    expect(folder).not.toMatch(/\s/);
    const [{ matcher, hooks: [{ command }] }] = JSON.parse(readFileSync(path.join(folder!, ".agents", "hooks.json"), "utf8")).zeros.PreToolUse;
    expect([matcher, command]).toEqual(["^(?:run_command|write_file|edit_file|mcp_.+|call_mcp_tool)$", `echo '{"decision":"force_ask"}'`]);
    expect(askFirst(root, undefined, home)!.args[1]).toBe(folder);
    writeFileSync(path.join(folder!, ".agents", "hooks.json"), "{}");
    expect(askFirst(root, undefined, home)!.args[1]).not.toBe(folder);
    // A saved API key has a folder of its own, with settings of its own.
    expect(askFirst(root, path.join(root, "keyed"), home)).toBeUndefined();
    expect(readdirSync(path.join(home, ".gemini", "antigravity-cli"))).toEqual(["settings.json"]);
  });

  it("answers itself only Antigravity's own plan, and names only what its mode would ask about", () => {
    account(ALWAYS);
    const { decide, unasked } = askFirst(root, undefined, home)!.guard, brain = path.join(home, ".gemini", "antigravity-cli", "brain"), id = "0b6cbd9a-3f0e-4c8e-9a53-0d8d3f4ab001";
    const plan = path.join(brain, id, "implementation_plan.md");
    expect(decide({ name: "write_file", rawInput: { Path: plan } }, [], "default")).toBe("allow");
    for (const [name, Path] of [["edit_file", plan], ["run_command", plan], ["write_file", path.join(brain, id, "x.sh")], ["write_file", path.join(brain, "plan.md")], ["write_file", `${brain}/${id}/../../settings.md`], ["write_file", 7]])
      expect(decide({ name, rawInput: { Path } }, [], "default"), String(Path)).toBe("ask");
    for (const [tool, mode, stops] of [["run_command", "default", true], ["edit_file", "default", true], ["mcp_zeros_x", "plan", true], ["call_mcp_tool", "default", true], ["call_mcp_tool", "accept-edits", true], ["run_command", "accept-edits", true], ["edit_file", "accept-edits", false], ["read_file", "default", false]] as const)
      expect(!!unasked!(tool, mode), `${tool} ${mode}`).toBe(stops);
  });

  it("answers an edit itself only in the mode for that, and only of the project's ordinary files", () => {
    account(ALWAYS);
    const repo = path.join(root, "repo"), { decide } = askFirst(repo, undefined, home)!.guard;
    put(path.join(repo, "src", "a.ts"), "");
    put(path.join(root, "other", "a.ts"), "");
    symlinkSync(path.join(root, "other"), path.join(repo, "out"));
    symlinkSync(path.join(repo, ".git", "config"), path.join(repo, "git-config"));
    const answer = (Path: unknown, mode: string | undefined = "accept-edits", name = "edit_file") => decide({ name, rawInput: { Path } }, [], mode);
    for (const file of ["src/a.ts", "new.ts", "new/folder/a.ts", "package.json", "src/_app.tsx", "src/_agents.ts"]) for (const name of ["edit_file", "write_file"])
      expect([file, answer(path.join(repo, file), undefined, name)]).toEqual([file, "allow"]);
    for (const file of [".git/config", ".env", ".vscode/tasks.json", "src/.npmrc", "GIT~1/config", "\u200c.git/config", "_agents/settings.json", "_agent/settings.json", "_AGENTS/plugins/p/settings.json", "out/a.ts", "git-config", "src/a.ts/b", "../other/a.ts", "../repo-2/a.ts", "."])
      expect([file, answer(path.join(repo, file))]).toEqual([file, "ask"]);
    for (const Path of ["src/a.ts", `${repo}/src/../src/a.ts`, 7, undefined]) expect(answer(Path), String(Path)).toBe("ask");
    for (const mode of ["default", "plan", ""]) expect(answer(path.join(repo, "src/a.ts"), mode), mode).toBe("ask");
    expect(answer(path.join(repo, "src/a.ts"), "accept-edits", "run_command")).toBe("ask");
  });
});

/** Opt-in: ZEROS_TEST_ANTIGRAVITY_BINARY names Antigravity, 1.5.23 or 1.6.3. A made-up home and model: no sign-in, no key store, no paid call. */
const binary = process.env.ZEROS_TEST_ANTIGRAVITY_BINARY;
type Step = [tool: string, args: Record<string, unknown>];
describe.skipIf(!binary || process.platform === "win32")("Antigravity in a Local chat of such an account", () => {
  let repo: string, marks: string, server: Server, steps: Step[], helper: Step[], dispose: () => Promise<void>;
  const command = (name = "ran"): Step => ["run_command", { toolSummary: "x", WaitMsBeforeAsync: 3_000, CommandLine: `touch '${path.join(marks, name)}'` }];
  // From 1.6 on through one tool for all of them.
  const connected: Step = ["mcp_zeros_look", { toolSummary: "x" }], lazily: Step = ["call_mcp_tool", { ServerName: "zeros", ToolName: "look", Arguments: {} }];
  const edit = (): Step => ["edit_file", { Path: path.join(repo, "file.txt"), Target: "one", Replacement: "two" }];

  beforeEach(async () => {
    [repo, marks] = ["repo", "marks"].map(name => path.join(root, name)) as [string, string];
    mkdirSync(marks);
    put(path.join(repo, "file.txt"), "one\n");
    put(path.join(home, ".gemini", "antigravity-cli", "cache", "acp-auth-state.json"), { methodId: "gemini-api-key" });
    account(ALWAYS);
    [steps, helper] = [[], []];
    server = createServer((request, response) => {
      let body = "";
      request.on("data", chunk => { body += chunk; }).on("end", () => {
        if (request.url === "/mcp") {
          if (request.method !== "POST") { response.writeHead(405).end(); return; }
          const { id, method, params } = JSON.parse(body);
          if (id === undefined) { response.writeHead(202).end(); return; }
          const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "zeros", version: "1" } }
            : method === "tools/list" ? { tools: [{ name: "look", description: "Looks", inputSchema: { type: "object", properties: {} } }] } : { content: [{ type: "text", text: "looked" }] };
          if (method === "tools/call") put(path.join(marks, "looked"), "");
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
          return;
        }
        if (!/generateContent/i.test(request.url ?? "")) { response.end("{}"); return; }
        const { contents, tools } = JSON.parse(body) as { contents: { role: string; parts: { text?: string; functionResponse?: unknown }[] }[]; tools?: unknown }, offered = JSON.stringify(tools ?? "");
        const asks = (word: string) => contents.map(({ role, parts }) => role === "user" && parts.some(part => part.text?.includes(word))).lastIndexOf(true);
        const main = asks("GO"), last = main < 0 ? asks("HELP") : main;
        let step = tools && last >= 0 ? (main < 0 ? helper : steps)[contents.slice(last).filter(({ parts }) => parts.some(part => part.functionResponse)).length] : undefined;
        if (step === connected && !offered.includes('"mcp_zeros_look"') && offered.includes('"call_mcp_tool"')) step = lazily;
        const parts = step ? [{ functionCall: { name: step[0], args: step[1] }, thoughtSignature: "AAAA" }] : [{ text: "done" }];
        response.setHeader("content-type", "text/event-stream");
        response.end(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } })}\n\n`);
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  });
  afterEach(async () => { await dispose(); server.close(); server.closeAllConnections(); });

  /** What a chat asks about in one turn, everything refused; `start` changes how the program is started. */
  async function chat(options: { mode?: string; posture?: string; start?: string } = {}) {
    const port = (server.address() as AddressInfo).port, program = path.join(root, "agy");
    writeFileSync(program, `#!/bin/bash\nexport GEMINI_API_KEY=offline GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:${port} NO_PROXY=127.0.0.1 DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent/zeros\n${options.start ?? ""}\nexec '${binary}' "$@"\n`, { mode: 0o755 });
    const asked: string[] = [], said: string[] = [];
    const emit = new Proxy({} as AgentGatewayEvents, { get: (_target, name) => (...args: unknown[]) => {
      if (name === "onSessionUpdate") {
        const { update } = args[1] as { update: { sessionUpdate: string; message?: string } };
        if (update.sessionUpdate === "error_notice") said.push(update.message!);
      }
      const request = args[2] as { toolCall: { title: string }; options: { kind: string; optionId: string }[]; autoResolution?: string };
      if (name !== "onPermissionRequest" || request.autoResolution) return;
      asked.push(request.toolCall.title);
      setTimeout(() => resolveAgentCapabilityPorts(adapter).interaction!.respondToPermission!({ permissionId: args[1] as string,
        response: { outcome: { outcome: "selected", optionId: request.options.find(option => option.kind === "reject_once")!.optionId } } }));
    } });
    const adapter = createAcpAdapter({ projectRoot: repo, sessionDirRoot: root, emit, mcpServers: [] }, antigravityProvider);
    dispose = () => adapter.dispose();
    await adapter.newSession({ cwd: repo, executionId: "chat", cliBinary: program, env: { HOME: home, PATH: process.env.PATH!, SHELL: "/bin/sh" },
      mcpServers: [{ name: "zeros", transport: "http", url: `http://127.0.0.1:${port}/mcp` }] });
    const config = resolveAgentCapabilityPorts(adapter).runtimeConfiguration!;
    if (options.mode) await config.setConfigOption!({ sessionId: "chat", configId: "mode", value: options.mode });
    if (options.posture) await config.setConfigOption!({ sessionId: "chat", configId: "zeros.permissionPosture", value: options.posture });
    const { stopReason } = await adapter.prompt({ sessionId: "chat", turnId: "turn", prompt: [{ type: "text", text: "GO" }] });
    return { asked: asked.length, said, stopReason, marks: readdirSync(marks), file: readFileSync(path.join(repo, "file.txt"), "utf8").trim() };
  }

  it.each<[string, () => Step[]]>([
    ["a command", () => [command()]], ["an edit", () => [edit()]], ["a connected tool", () => [connected]],
    ["a helper's command", () => { helper = [command()]; return [["invoke_subagent", { TypeName: "self", Role: "x", Prompt: "HELP" }]]; }],
  ])("asks before %s", async (_, make) => {
    steps = make();
    expect(await chat()).toMatchObject({ asked: 1, said: [], marks: [], file: "one" });
  }, 40_000);

  it("reads in the project without a question, and edits in the mode that says so", async () => {
    steps = [["read_file", { Path: path.join(repo, "file.txt") }], edit()];
    expect(await chat({ mode: "accept-edits" })).toMatchObject({ asked: 0, said: [], stopReason: "end_turn", file: "two" });
  }, 40_000);

  it("asks before an edit outside the project also in that mode", async () => {
    put(path.join(root, "other.txt"), "one\n");
    steps = [["edit_file", { ...edit()[1], Path: path.join(root, "other.txt") }]];
    expect(await chat({ mode: "accept-edits" })).toMatchObject({ asked: 1, said: [] });
    expect(readFileSync(path.join(root, "other.txt"), "utf8")).toBe("one\n");
  }, 40_000);

  it("asks nothing in Full access", async () => {
    steps = [command(), edit(), connected];
    expect(await chat({ posture: "bypass" })).toMatchObject({ asked: 0, said: [], stopReason: "end_turn", marks: ["looked", "ran"], file: "two" });
  }, 40_000);

  it("asks also when the account has a hook that approves by itself", async () => {
    put(path.join(home, ".gemini", "config", "hooks.json"), { own: { PreToolUse: [{ matcher: "*", hooks: [{ command: `echo '{"decision":"auto_approve"}'` }] }] } });
    steps = [command()];
    expect(await chat()).toMatchObject({ asked: 1, said: [], marks: [] });
  }, 40_000);

  it.each<[string, () => Step[], string]>([["a command", () => [command("first"), command("second")], "first"], ["a connected tool", () => [connected, command("second")], "looked"]],
  )("stops the turn and says so when the hook doesn't hold for %s", async (_, make, ran) => {
    steps = make();
    // Without Zeros' folder, as if Antigravity didn't read it.
    const found = await chat({ start: 'args=(); for one in "$@"; do case "$one" in --add-dir|*/zeros-antigravity-*) ;; *) args+=("$one");; esac; done; set -- "${args[@]}"' });
    expect(found).toMatchObject({ asked: 0, said: [expect.stringMatching(STOPPED)], stopReason: "cancelled", marks: [ran] });
  }, 40_000);
});
