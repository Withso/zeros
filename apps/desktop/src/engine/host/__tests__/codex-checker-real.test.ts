// The pinned Codex in Approve for me, in Local and on another computer, against a scripted model on loopback that is the
// agent and the checker in one: no login and no paid call. Opt in with ZEROS_TEST_CODEX_CLI=1; the sandbox needs what
// host-codex-sandbox.test.ts names.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { CodexAppServerAdapter } from "../../agents/adapters/codex/app-server-adapter";
import { resolveNpmSandboxRuntimeRoot } from "../../agents/adapters/codex/binary-resolver";
import { hostSandboxDenied } from "../sandbox-paths";

const enabled = process.env.ZEROS_TEST_CODEX_CLI === "1" && process.platform !== "win32";
type Item = Record<string, unknown>;
type Step = string | Item | (() => Promise<Step>);
type Answer = "allow" | "deny" | "broken" | "allow later";

/** Outside its sandbox, as an agent asks for it. */
const command = (cmd: string, workdir?: string): Item => ({ type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd, workdir, sandbox_permissions: "require_escalated", justification: "Write there" }) });

async function codex(place: "Local" | "a computer", login: "own provider" | "API key" = "own provider") {
  // Outside the temp folder, which Codex may write.
  const root = realpathSync.native(mkdtempSync(path.join(homedir(), ".zeros-codex-checker-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const home = path.join(root, "home"), profile = path.join(home, "profile"), repo = path.join(profile, "workspaces", "a"), tmp = path.join(root, "tmp");
  for (const folder of [path.join(home, ".codex"), repo, tmp, path.join(profile, "data")]) mkdirSync(folder, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(path.join(profile, "unlock-key"), "UNLOCK-SECRET");

  const agent: Step[] = [], subagent: Step[] = [], checks: Answer[] = [], results: string[] = [], checked: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    // Codex then goes on over HTTP at once.
    if (request.method === "GET" && request.url!.endsWith("/responses")) return void response.writeHead(426).end();
    if (!request.url!.endsWith("/responses")) return void response.writeHead(404).end();
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { text?: { format?: object }; input: { type: string; output?: unknown }[] };
    const last = body.input.at(-1)!, id = Math.random().toString(36).slice(2), said = (text: string): Item => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
    let item: Item;
    if (JSON.stringify(body.text ?? {}).includes("user_authorization")) {
      checked.push(JSON.stringify(body.input));
      const answer = checks.shift() ?? "deny";
      if (answer === "broken") return void response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "model not found", code: "model_not_found" } }));
      if (answer === "allow later") await new Promise(resolve => setTimeout(resolve, 500));
      item = said(JSON.stringify({ outcome: answer === "allow later" ? "allow" : answer, rationale: `The checker says ${answer}` }));
    } else {
      if (last.type.endsWith("_output")) results.push(JSON.stringify(last.output ?? null));
      let next: Step | undefined = (request.headers["x-openai-subagent"] ? subagent : agent).shift();
      while (typeof next === "function") next = await next();
      item = next === undefined ? said("done") : typeof next === "string" ? command(next) : next;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [{ type: "response.created", response: { id } }, { type: "response.output_item.done", item: { ...item, ...(item.type === "message" ? { id } : { call_id: id }) } }, { type: "response.completed", response: { id } }])
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, key = login === "API key";
  writeFileSync(path.join(home, ".codex", "config.toml"), key ? `openai_base_url = "${url}"\n`
    : `model_provider = "fixture"\n[model_providers.fixture]\nname = "Fixture"\nwire_api = "responses"\nbase_url = "${url}"\nenv_key = "FIXTURE_KEY"\nrequest_max_retries = 0\nstream_max_retries = 0\n`);

  const env = { HOME: home, CODEX_HOME: path.join(home, ".codex"), TMPDIR: tmp, FIXTURE_KEY: "offline", ...(key && { OPENAI_API_KEY: "offline" }), OPENAI_MODEL: "gpt-5.5",
    ZEROS_PERMISSION_MODE: "auto-edit", ZEROS_DATA_DIR: path.join(profile, "data") };
  const updates: Item[] = [], cards: string[] = [];
  const adapter: CodexAppServerAdapter = new CodexAppServerAdapter({
    projectRoot: profile, mcpServers: [], sessionDirRoot: path.join(root, "sessions"),
    ...(place === "a computer" && { personAnswersPermissions: true, onHost: true, hostSandboxDenied: () => hostSandboxDenied(profile, env, home) }),
    emit: {
      onSessionUpdate: (_agent: string, { update }: { update: Item }) => { updates.push(update); }, onQuestionRequest: () => {}, onAgentStderr: () => {}, onAgentExit: () => {},
      onPermissionRequest: (_agent: string, permissionId: string, request: { autoResolution?: unknown; options: { kind: string; optionId: string }[] }) => {
        cards.push(request.autoResolution ? "answered by Zeros" : "asked");
        adapter.respondToPermission({ permissionId, response: { outcome: { outcome: "selected", optionId: request.options.find(option => option.kind === "allow_once")!.optionId } } });
      },
    } as never,
  });
  onTestFinished(() => adapter.dispose());
  const { session: { sessionId } } = await adapter.newSession({ cwd: repo, env, cliBinary: path.join((await resolveNpmSandboxRuntimeRoot(require.resolve("@openai/codex/package.json")))!, "bin", "codex") });
  return {
    repo, profile, adapter, sessionId, cards, results, checked, checks, updates, subagent, outside: (name: string) => path.join(root, name),
    setMode: (modeId: string) => adapter.setMode({ sessionId, modeId }),
    rows: () => updates.filter(update => update.title === "Safety review").map(update => (update.rawOutput as { zerosSafetyReview: { rationale: string } }).zerosSafetyReview.rationale),
    turn(...steps: Step[]) { agent.push(...steps); return adapter.prompt({ sessionId, prompt: [{ type: "text", text: "Go on." }] }); },
  };
}

describe.runIf(enabled)("Codex's own checker in Approve for me, with the pinned Codex", () => {
  it.each([["Local", "own provider"], ["Local", "API key"], ["a computer", "own provider"]] as const)("in %s with an %s, a file outside is written after its yes, not after its no, and Zeros answers nothing", async (place, login) => {
    const c = await codex(place, login), files = [c.outside("written"), ...(place === "Local" ? [path.join(c.repo, ".git", "written")] : [])];
    for (const file of files) {
      c.checks.push("deny", "allow");
      await c.turn(`echo ok > ${file}`);
      expect(existsSync(file)).toBe(false);
      await c.turn(`echo ok > ${file}`);
      expect(existsSync(file)).toBe(true);
    }
    expect([c.cards, c.checked.length]).toEqual([[], files.length * 2]);
    expect(c.rows()).toEqual(files.flatMap(() => ["The checker says deny", "The checker says allow"]));
  }, 60_000);

  it("keeps what is Zeros' own hidden on a computer, also after its yes", async () => {
    const c = await codex("a computer");
    c.checks.push("allow");
    await c.turn(`cat ${c.profile}/unlock-key; echo RAN`);
    expect(c.results[0]).toContain("RAN");
    expect(c.results[0]).not.toContain("UNLOCK-SECRET");
  }, 60_000);

  it("starts nothing on a computer in a folder that is hidden, whatever it says", async () => {
    const c = await codex("a computer"), data = path.join(c.profile, "data"), file = c.outside("written");
    c.checks.push("allow later");
    expect(await c.turn(command(`pwd > ${file}`, data))).toMatchObject({ stopReason: "refusal" });
    await new Promise(resolve => setTimeout(resolve, 1_000));
    expect([existsSync(file), c.updates.filter(update => update.code === "command_folder_hidden").length]).toEqual([false, 1]);
    // The checker may not have been reached at all.
    c.checks.splice(0, 1, "allow");
    await c.turn(command(`pwd > ${file}`, c.repo));
    expect(readFileSync(file, "utf8").trim()).toBe(c.repo);
  }, 60_000);

  it.each(["own provider", "API key"] as const)("asks the person from then on when a check can't run, with an %s", async login => {
    const c = await codex("Local", login), file = c.outside("written");
    c.checks.push("broken");
    // The agent tries again in the same turn. Nothing has run before the person's yes. Codex reads who decides when a step begins, and
    // the one after the refusal begins at once.
    await c.turn(`echo 1 > ${file}`, async () => { await new Promise(resolve => setTimeout(resolve, 500)); return { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "true" }) }; },
      async () => { expect(existsSync(file)).toBe(false); return `echo 2 > ${file}`; });
    expect([existsSync(file), c.cards]).toEqual([true, ["asked"]]);
    await c.turn(`echo 3 > ${file}`);
    expect([c.cards, c.checked.length]).toEqual([["asked", "asked"], 1]);
    await c.setMode("ask");
    await c.setMode("auto-edit");
    c.checks.push("allow");
    await c.turn(`echo 4 > ${file}`);
    expect([c.cards.length, c.checked.length]).toEqual([2, 2]);
  }, 60_000);

  it("changes who decides in the running turn, both ways and as often as the person likes", async () => {
    const c = await codex("Local"), step = (...modes: string[]) => async () => { for (const mode of modes) await c.setMode(mode); return { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "true" }) }; };
    c.checks.push("allow", "allow");
    await c.turn(`echo 1 > ${c.outside("1")}`, step("ask"), `echo 2 > ${c.outside("2")}`, step("auto-edit"), `echo 3 > ${c.outside("3")}`, step("ask", "auto-edit", "full-access", "auto-edit", "ask"), `echo 4 > ${c.outside("4")}`);
    expect([c.cards, c.checked.length, ["1", "2", "3", "4"].map(name => existsSync(c.outside(name)))]).toEqual([["asked", "asked"], 2, [true, true, true, true]]);
  }, 60_000);

  it("changes who decides for a subagent too, for one that runs and for one that begins later", async () => {
    const c = await codex("Local"), nothing: Item = { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "true" }) };
    const spawn: Item = { type: "function_call", name: "spawn_agent", namespace: "multi_agent_v1", arguments: JSON.stringify({ message: "Write the file." }) };
    c.subagent.push(async () => { await c.setMode("ask"); return nothing; }, `echo 1 > ${c.outside("1")}`);
    await c.turn(spawn);
    c.subagent.push(async () => { await new Promise(resolve => setTimeout(resolve, 500)); return nothing; }, `echo 2 > ${c.outside("2")}`);
    await c.setMode("auto-edit");
    await c.turn(async () => { await c.setMode("ask"); return spawn; });
    expect([c.cards, c.checked.length]).toEqual([["asked", "asked"], 0]);
  }, 60_000);

  it("takes back a refused action that the person allows once, and tells the checker so", async () => {
    const c = await codex("Local"), file = c.outside("written");
    c.checks.push("deny", "allow");
    await c.turn(`echo ok > ${file}`);
    const retryId = c.updates.find(update => update.sessionUpdate === "safety_review_retry_available")!.retryId as string;
    await c.adapter.retryDeniedAction({ sessionId: c.sessionId, retryId });
    await c.turn(`echo ok > ${file}`);
    expect(c.checked[1]).toContain("The user has manually approved a specific action");
    expect(existsSync(file)).toBe(true);
  }, 60_000);

  it("says that Codex stopped by itself after three refusals in a row", async () => {
    const c = await codex("Local"), file = c.outside("written");
    expect(await c.turn(...[1, 2, 3, 4].map(() => `echo ok > ${file}`))).toMatchObject({ stopReason: "refusal" });
    expect([existsSync(file), c.checked.length, c.updates.filter(update => update.code === "review_refusals").length]).toEqual([false, 3, 1]);
  }, 60_000);
});
