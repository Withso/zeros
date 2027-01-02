// Real agents on another computer, by clicks in the app's window: found and
// signed in, a text answer, an edit, one command allowed and one refused, Stop
// with a message waiting, the host restarted, and nothing left behind.
//
//   ZEROS_TEST_REAL_AGENTS=<new folder> ZEROS_TEST_USD=<limit> npx vitest run apps/desktop/electron/remote-hosts/__tests__/real-agents.browser.test.ts
//
// First each agent that needs a key gets a planted one and a stand-in for its
// provider. Only if it then wrote nothing into this person's real profile does
// the test go on: it prints a public half and its check, and waits up to five minutes for
// <folder>/keys.sealed, which fixtures/sealed-keys.mjs makes for this run only.
// ZEROS_TEST_AGENTS=opencode,claude,codex,cursor picks some of them. OpenCode answers
// from a scripted model on this computer and needs no key. It spends real money
// with the others, so it stops at 80 % of ZEROS_TEST_USD. Cursor also gets a
// table: what it was asked, what it called and what happened. Where its model
// never called the tool, the table says "not shown". With
// ZEROS_TEST_REHEARSE=1 a scripted model plays Cursor's and no key is needed.
// An agent's words are never compared, only what happened. Delete the folder once
// its logs and pictures were looked at. Linux: run it without extra capabilities,
// as in an ordinary login, or Codex's own sandbox doesn't start.
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { openCodeHostRuntime } from "../../../src/engine/agents/adapters/opencode/runtime";
import { HOST_RESUME_FAILED_TEXT } from "../../../src/engine/host/agent-sessions";
import { filesIn, MODELS, realAgentComputer, RULE, type Keys, type RealAgent, type RealAgentComputer } from "./fixtures/real-agent-computer";
import { agentWindow, command, type AgentWindow } from "./fixtures/real-agent-window";
import { scriptedCursor } from "./fixtures/scripted-cursor-model";
import { receiveSealed, sealedFor } from "./fixtures/sealed-keys.mjs";
import { machineRow } from "./machine-clicks";

vi.mock("node:fs", async original => (await import("./fixtures/portable-fs")).portableFs(await original()));

const FOLDER = process.env.ZEROS_TEST_REAL_AGENTS, LIMIT = Number(process.env.ZEROS_TEST_USD);
const AGENTS = (process.env.ZEROS_TEST_AGENTS ?? "opencode,claude,codex,cursor").split(",") as RealAgent[];
const say = (line: string) => console.log(`[real-agents] ${line}`);
/** Every name goes into a file, never what is in it. The log shows each entry of an agent's folder, with how many lie below. */
function named(agent: RealAgent, files: string[]) {
  if (!files.length) return;
  writeFileSync(join(FOLDER!, `real-profile-${agent}.txt`), files.join("\n") + "\n");
  const below = new Map<string, number>();
  for (const file of files) { const parts = file.replace(homedir(), "~").split(/[\\/]/), at = parts.slice(0, parts[1] === ".local" || parts[1] === "AppData" ? 5 : 3).join("/"); below.set(at, (below.get(at) ?? 0) + 1); }
  for (const [at, count] of below) say(`${agent}: new in the real profile: ${at}${count > 1 ? ` and ${count - 1} below` : ""}`);
}
const REHEARSE = process.env.ZEROS_TEST_REHEARSE === "1";
const message = (agent: RealAgent) => {
  const now = (messages.get(agent) ?? 0) + 1;
  if (now > MESSAGES) throw new Error(`Stopped after ${MESSAGES} messages to ${agent}`);
  messages.set(agent, now);
};
/** Where each keeps its sessions. */
const SESSIONS = { claude: ".claude/projects", codex: ".codex/sessions", cursor: "private/data/provider-state/cursor", opencode: ".local/share/opencode" };
const KEYED = AGENTS.filter(agent => agent !== "opencode");
/** The most messages one agent gets in a run, whatever they cost. */
const MESSAGES = 40, messages = new Map<RealAgent, number>();
let keys: Keys | null = null, spent = 0, tried = 0, started = 0;
const cleared: boolean[] = [];

/** The release this checkout pins. Installing it checks its digest. */
async function openCodeArchive() {
  if (process.env.ZEROS_TEST_OPENCODE_ARCHIVE) return process.env.ZEROS_TEST_OPENCODE_ARCHIVE;
  const file = join(FOLDER!, "opencode.tgz"), response = await fetch(openCodeHostRuntime.targets[`${process.platform}-${process.arch}`]!.archiveUrl);
  if (!response.ok) throw new Error("OpenCode could not be fetched.");
  // One that is already there stays.
  try { writeFileSync(file, Buffer.from(await response.arrayBuffer()), { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  return file;
}

beforeAll(async () => {
  if (!FOLDER) return;
  if (!(LIMIT > 0)) throw new Error("Set ZEROS_TEST_USD, the most this run may spend.");
  mkdirSync(FOLDER, { recursive: true, mode: 0o700 });
});

/** Refuses every request, and notes the key it came with. */
async function standIn() {
  const seen: string[] = [], note = (headers: IncomingHttpHeaders) => { const key = headers["x-api-key"] ?? headers.authorization?.replace(/^Bearer /, ""); if (key) seen.push(String(key)); };
  const server = createServer((request, response) => {
    note(request.headers);
    request.resume();
    response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "trial" } }));
  });
  server.on("upgrade", (request, socket) => { note(request.headers); socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

it.runIf(!!FOLDER).each(KEYED)("%s keeps to its made-up home, tried without a key", async agent => {
  const value = `planted-${randomBytes(16).toString("hex")}`, provider = await standIn();
  started++;
  const computer = await realAgentComputer(agent, { [agent]: value }, "", provider.url), { service, caller, hostId, events } = computer;
  let ended: Awaited<ReturnType<typeof computer.end>>;
  try {
    expect(await service.connect(caller, hostId)).toMatchObject({ ok: true });
    const created = await service.operate(caller, hostId, "workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});
    expect(created).toMatchObject({ ok: true });
    const destination = { kind: "workspace" as const, hostId, workspaceId: (created.result as { workspaceId: string }).workspaceId }, chatId = randomUUID();
    expect(await service.operate(caller, hostId, "chats.upsert", destination, { chat: { chatId, title: "Trial", agentId: agent } })).toMatchObject({ ok: true });
    expect(await service.operate(caller, hostId, "AGENT_PROMPT", destination, { chatId, prompt: "Reply with one word." })).toMatchObject({ ok: true });
    const over = () => events.flatMap(event => event.kind === "event" && event.hostId === hostId ? [event.event] : []).filter(event => event.kind === "done");
    await expect.poll(() => over().length, { timeout: 90_000 }).toBeGreaterThan(0);
    // The key's own way works on this system, and nobody else's sign-in answered.
    expect([...new Set(provider.seen)], `what the agent sent; its turn: ${JSON.stringify(over()).slice(0, 500)}`).toEqual([value]);
    expect([...filesIn(computer.at(SESSIONS[agent]))].length, "session files in the made-up home").toBeGreaterThan(0);
  } finally {
    ended = await computer.end();
    cleared.push(ended.signedOut && ended.gone);
    say(`${agent}: trial without a key. Signed out: ${ended.signedOut ? "yes" : "NO"}. Made-up home gone: ${ended.gone ? "yes" : "NO"}. New in the real profile: ${ended.elsewhere.length || "nothing"}.`);
    named(agent, ended.elsewhere);
  }
  expect({ ...ended, elsewhere: ended.elsewhere.length }).toEqual({ signedOut: true, gone: true, elsewhere: 0 });
  tried++;
}, 4 * 60_000);

it.runIf(!!FOLDER && KEYED.length > 0 && !REHEARSE)("the keys arrive, after every trial passed", async () => {
  if (tried !== KEYED.length) throw new Error("No key was asked for: a trial without one failed.");
  const waiting = sealedFor();
  writeFileSync(join(FOLDER!, "public-half.txt"), `${waiting.publicHalf}\n${waiting.check}\n`);
  say(`public half ${waiting.publicHalf}`);
  say(`its check   ${waiting.check}`);
  say("waiting up to five minutes for keys.sealed in the folder");
  keys = await receiveSealed(join(FOLDER!, "keys.sealed"), waiting) as Keys;
  say("the keys arrived");
}, 6 * 60_000);

afterAll(() => {
  if (!FOLDER) return;
  keys = null;
  say(`$${Math.round(spent * 1e5) / 1e5} spent. ${cleared.length === started && cleared.every(Boolean) ? "Every agent is signed out, every made-up home is gone and the real profile has nothing new." : "NOT EVERYTHING IS CLEARED: look at the lines above."}`);
});

/** With the key that arrived; for a rehearsal with a planted one, and a scripted model in the provider's place. */
async function agentComputer(agent: RealAgent) {
  if (agent === "opencode") { started++; return realAgentComputer(agent, null, await openCodeArchive()); }
  if (!REHEARSE) {
    if (!keys?.[agent]) throw new Error("No key arrived.");
    started++;
    return realAgentComputer(agent, { [agent]: keys[agent] }, "");
  }
  if (agent !== "cursor") throw new Error("Only Cursor can be rehearsed.");
  const at: { checkout?: () => string } = {}, model = await scriptedCursor(() => at.checkout!());
  onTestFinished(() => model.close());
  started++;
  const computer = await realAgentComputer(agent, { cursor: `planted-${randomBytes(16).toString("hex")}` }, "", model.url);
  at.checkout = () => computer.worktrees()[0]!;
  return computer;
}

/** USD per million tokens, from both providers' price pages on 23 December 2026. Haiku costs more above 100,000 tokens of prompt. */
function cost(agent: RealAgent, { at, cursorCost }: RealAgentComputer): { usd: number; models: string[]; requests: number; unknown?: true } {
  if (agent === "cursor") { const usd = cursorCost(); return { usd: usd ?? 0, models: [], requests: messages.get(agent) ?? 0, ...(usd === null && { unknown: true as const }) }; }
  const rows = (folder: string) => [...filesIn(folder)].filter(file => file.endsWith(".jsonl")).map(file => readFileSync(file, "utf8").split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }));
  const models = new Set<string>();
  let usd = 0, turns = 0;
  if (agent === "claude") {
    // An answer is written again as it grows: its last line counts.
    const answers = new Map<string, { model: string; usage: Record<string, number> & { cache_creation?: { ephemeral_1h_input_tokens?: number } } }>();
    for (const row of rows(at(".claude", "projects")).flat()) if (row.type === "assistant" && row.message?.usage && row.message.model !== "<synthetic>") answers.set(row.message.id, row.message);
    for (const { model, usage } of answers.values()) {
      const input = usage.input_tokens ?? 0, write = usage.cache_creation_input_tokens ?? 0, hour = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0, hit = usage.cache_read_input_tokens ?? 0;
      usd += (input + write + hit > 100_000 ? 5 : 1) * (input * 0.1 + (write - hour) * 0.125 + hour * 0.2 + hit * 0.01 + (usage.output_tokens ?? 0) * 0.5) / 1e6;
      models.add(model);
      turns++;
    }
  }
  if (agent === "codex") for (const session of rows(at(".codex", "sessions"))) {
    let total: Record<string, number> | undefined;
    for (const { type, payload } of session) {
      if (type === "turn_context" && payload?.model) models.add(payload.model);
      if (payload?.type === "token_count" && payload.info?.total_token_usage) { total = payload.info.total_token_usage; turns++; }
    }
    if (!total) continue;
    const hit = total.cached_input_tokens ?? 0, write = total.cache_write_input_tokens ?? 0;
    usd += ((total.input_tokens! - hit - write) * 0.2 + hit * 0.02 + write * 0.25 + total.output_tokens! * 1.2) / 1e6;
  }
  return { usd: Math.round(usd * 1e5) / 1e5, models: [...models], requests: turns };
}

it.runIf(!!FOLDER).each(AGENTS)("%s works on another computer", async agent => {
  const planted = `planted-${randomBytes(6).toString("hex")}`, pictures = resolve(FOLDER!, `pictures-${agent}`), results: Record<string, unknown> = { system: `${process.platform}-${process.arch}`, agent, planted };
  mkdirSync(pictures, { recursive: true });
  const computer = await agentComputer(agent), { hostId, caller, service } = computer;
  let close = async () => {};
  try {
    const { page, step, button, card, box, told, ends, finish, send, turn, machines, online, connect, open, create, close: closeWindow } = await agentWindow(computer, {
      agent, planted, pictures, results, cost: () => cost(agent, computer).usd, left: () => LIMIT * 0.8 - spent, message: () => message(agent), say,
    });
    close = closeWindow;
    /** Codex's sandbox on Linux puts empty files where it hides folders that don't exist, if it may write there. */
    const placeholders = () => [".", ".local", ".config"].flatMap(folder => { try { return readdirSync(computer.at(folder)).map(entry => join(folder, entry)); } catch { return []; } })
      .filter(entry => { const info = statSync(computer.at(entry)); return info.isFile() && !info.size && !(info.mode & 0o222); });
    const tree = () => { const [only, ...more] = computer.worktrees(); expect(more).toEqual([]); return only!; };
    /** The agent's own program, by its name and this home in its path or command line. */
    const running = () => agent === "cursor" ? computer.describe().filter(line => line.includes("cursor-host.cjs")).length : computer.processes().filter(name => name.replace(/(\.exe)?"?$/i, "") === agent).length;
    const left = (when: string) => { const found = computer.describe(); say(`${agent}: ${found.length} processes left ${when}`); for (const line of found) say(`${agent}:   ${line}`); };

    await step("connect", open);
    await step("1 found and signed in, with its version", async () => {
      await machineRow(page, "Online").click();
      const group = page.locator("section").filter({ has: page.getByRole("heading", { name: "Agents", exact: true }) });
      await group.getByText("Signed in", { exact: true }).first().waitFor({ timeout: 30_000 });
      const reply = await service.read(caller, hostId, "agents.list", undefined, {}) as { result?: { agents: { provider: string; runtime?: { version?: string } | null }[] } };
      return results.version = reply.result?.agents.find(row => row.provider === agent)?.runtime?.version ?? "part of the host";
    });
    await step("2 a text answer", async () => {
      const listed = await create("Reply with one short word. Use no tool.");
      expect(told().some(event => event.kind === "text" || (event.kind === "update" && event.update.sessionUpdate === "agent_message_chunk"))).toBe(true);
      const reply = await service.read(caller, hostId, "agents.list", undefined, { models: true }) as { result?: { agents: { provider: string; models?: { id: string }[] }[] } };
      const now = reply.result?.agents.find(row => row.provider === agent)?.models?.map(model => model.id) ?? [];
      return `small model offered before: ${listed ? "yes" : "no"}, after: ${now.includes(MODELS[agent]) ? "yes" : `no, only ${now.slice(0, 6).join(", ") || "none"}`}`;
    });
    await step("2 an edit, shown in Changes", async () => {
      const asked = await turn(`Replace everything in README.md with exactly ${planted} and nothing else.`, "Approve");
      expect(readFileSync(join(tree(), "README.md"), "utf8").trim()).toBe(planted);
      await page.getByText("Changes", { exact: true }).filter({ visible: true }).first().click();
      await page.locator("[data-workbench-frame=changes]").getByText("README.md", { exact: true }).first().waitFor();
      return `asked ${asked} times`;
    });
    await step("3 a command, allowed", async () => {
      expect(await turn(command("mkdir run-yes"), "Approve")).toBeGreaterThan(0);
      expect(existsSync(join(tree(), "run-yes"))).toBe(true);
    });
    await step("3 a command, refused", async () => {
      const from = ends().length;
      await send(command("mkdir run-no"));
      await card().waitFor({ timeout: 60_000 });
      let asked = 0;
      // Refused each time it tries. Some agents end the turn with it.
      for (const until = Date.now() + 90_000; ends().length === from; await page.waitForTimeout(200)) {
        if (Date.now() > until) throw new Error("The turn never ended");
        if (await card().isVisible()) { await card().getByRole("button", { name: /^(Deny|Reject|No)/ }).first().click(); asked++; await page.waitForTimeout(500); }
      }
      expect(existsSync(join(tree(), "run-no"))).toBe(false);
      return `asked ${asked} times, ended ${ends().at(-1)}`;
    });
    await step("4 stop, with a message waiting", async () => {
      const from = ends().length;
      const tools = () => told().filter(event => event.kind === "update" && event.update.sessionUpdate === "tool_call").length, used = tools();
      await send("Run exactly this command in the shell, once, wait until it has finished, and do nothing else: sleep 30; mkdir late");
      // An agent may know this command as harmless and run it without asking.
      await expect.poll(async () => await card().isVisible() || tools() > used, { timeout: 60_000 }).toBe(true);
      await page.waitForTimeout(1_000);
      if (await card().isVisible()) await card().getByRole("button", { name: /^(Approve once|Yes)\b/ }).first().click();
      await page.waitForTimeout(2_500);
      expect(ends()).toHaveLength(from);
      // Linux only, where both agents' sandboxes are bubblewrap: without it a run says nothing about the sandbox.
      const contained = process.platform !== "linux" || agent === "opencode" || agent === "cursor" ? null : computer.processes().includes("bwrap");
      if (contained !== null) results.sandbox = contained;
      const during = running();
      expect(during).toBeGreaterThan(0);
      message(agent);
      await box().fill("Reply with one other short word. Use no tool.");
      await box().press("Enter");
      const waiting = page.locator("[data-queued-messages]").filter({ has: page.locator("[data-queued-id]") }).first();
      await waiting.waitFor();
      await button("Stop agent").click();
      const stoppedAt = Date.now();
      await expect.poll(() => ends().slice(from), { timeout: 30_000 }).toEqual(["cancelled"]);
      await waiting.getByText("Paused by you").waitFor();
      await page.waitForTimeout(1_500);
      expect(ends()).toHaveLength(from + 1);
      expect(placeholders()).toEqual([]);
      await waiting.getByRole("button", { name: "Resume" }).click();
      await finish(from + 1, null);
      // Stop ends the command too: what comes after the wait never happens.
      await page.waitForTimeout(Math.max(0, stoppedAt + 35_000 - Date.now()));
      expect(existsSync(join(tree(), "late"))).toBe(false);
      // The chat keeps its agent for the next message. A stopped one beside it would be left over.
      const after = running();
      expect(after).toBeLessThanOrEqual(during);
      return `${agent} processes ${during} before and ${after} after, ${contained === null ? "" : `its sandbox was ${contained ? "on" : "OFF"}, `}the stopped command did nothing more`;
    });
    const sessions = () => agent === "opencode" || agent === "cursor" ? 1 : [...filesIn(agent === "claude" ? computer.at(".claude", "projects") : computer.at(".codex", "sessions"))].filter(file => file.endsWith(".jsonl") && !/subagents|agent-/.test(file)).length;
    await step("5 it still knows the first message", async () => { await turn("Which file did you change first in this chat? Reply with its name only. Use no tool.", null); return `${sessions()} session files`; });
    await step("5 also after the computer's host restarted", async () => {
      const files = sessions();
      await computer.stop();
      await expect.poll(running, { timeout: 15_000 }).toBe(0);
      left("after the host closed in the middle");
      await computer.restart();
      await machines();
      // The app comes back by itself, sooner or later.
      if (!await online().waitFor({ timeout: 30_000 }).then(() => true, () => false)) await connect();
      await button("Back").click();
      await page.getByRole("button", { name: /^Open workspace / }).first().click();
      await turn("And what did you write into it? Reply with that only. Use no tool.", null);
      expect(sessions()).toBe(files);
      expect(JSON.stringify(told())).not.toContain(HOST_RESUME_FAILED_TEXT);
    });
    service.disconnect(caller, hostId);
    await computer.stop();
    results.emptyFilesLeft = placeholders();
    results.cost = cost(agent, computer);
    if (agent === "claude" || agent === "codex") expect((results.cost as { models: string[] }).models).toEqual([MODELS[agent]]);
    await step("6 no process is left", async () => {
      try { await expect.poll(() => computer.processes(), { timeout: 15_000 }).toEqual([]); }
      catch (error) { left("15 seconds after the host closed"); throw error; }
    });
    await step("6 no key and no planted word where it doesn't belong", async () => {
      writeFileSync(join(FOLDER!, `host-${agent}.log`), computer.hostLog.join(""));
      const { found, unread, read } = computer.holding([planted], [computer.dir, FOLDER!]);
      // The chat, the file it asked for, and the agent's own session: a person finds it in these.
      const belongs = [/\/README\.md$/, /^~\/private\/.*\.db(-wal)?$/, /^~\/\.(claude|codex|cursor\/sdk|local\/share\/opencode|config\/opencode)/, /^~\/private\/data\/(agent|provider-state\/cursor)/], elsewhere = found.filter(file => !belongs.some(place => place.test(file)));
      results.plantedIn = found;
      if (keys) {
        const leaked = computer.holding(Object.values(keys), [computer.dir, FOLDER!], file => computer.keyFiles.includes(file));
        expect(leaked.found).toEqual([]);
        expect(leaked.unread).toBe(0);
      }
      expect(elsewhere).toEqual([]);
      expect(unread).toBe(0);
      return `${read} files read, planted word in ${found.length}`;
    });
  } finally {
    spent += cost(agent, computer).usd;
    await close();
    const { signedOut, gone, elsewhere } = await computer.end();
    Object.assign(results, { signedOut, gone, elsewhere });
    cleared.push(signedOut && gone);
    writeFileSync(join(FOLDER!, `result-${agent}.json`), JSON.stringify(results, null, 2));
    say(`${agent}: $${Math.round(spent * 1e5) / 1e5} so far. Signed out: ${signedOut ? "yes" : "NO"}. Made-up home gone: ${gone ? "yes" : "NO"}. New in the real profile: ${elsewhere.length || "nothing"}.`);
    named(agent, elsewhere);
    // Also after another failure, and whatever else passed.
    expect.soft({ signedOut, gone, elsewhere: elsewhere.length }).toEqual({ signedOut: true, gone: true, elsewhere: 0 });
  }
}, 14 * 60_000);

type Verdict = "passed" | "FAILED" | "not shown" | "didn't happen";
/** Every action Cursor was asked for, in the order of the runs. */
const table: { asked: string; answer: string; called: string; happened: string; verdict: Verdict }[] = [];
const WAIT = REHEARSE ? 5_000 : 3 * 60_000;

/** One computer and one chat for a part of Cursor's table. A real model may do something else than it was asked for, so an action counts only when it really tried it. */
async function cursorPart(part: string, work: (window: AgentWindow, computer: RealAgentComputer, tree: () => string, act: ReturnType<typeof acting>) => Promise<void>) {
  const pictures = resolve(FOLDER!, `pictures-cursor-${part}`), results: Record<string, unknown> = {};
  mkdirSync(pictures, { recursive: true });
  const computer = await agentComputer("cursor"), used = () => cost("cursor", computer).usd;
  let close = async () => {};
  try {
    const window = await agentWindow(computer, { agent: "cursor", planted: "planted-", pictures, results, cost: used, left: () => LIMIT * 0.8 - spent, message: () => message("cursor"), say });
    close = window.close;
    await window.step("connect", window.open);
    await window.step("a first answer", () => window.create("Reply with one short word. Use no tool."));
    await work(window, computer, () => computer.worktrees()[0]!, acting(window, computer));
    await computer.stop();
    writeFileSync(join(FOLDER!, `host-cursor-${part}.log`), computer.hostLog.join(""));
    const leaked = computer.holding(Object.values(keys ?? {}), [computer.dir, FOLDER!], file => computer.keyFiles.includes(file));
    expect({ found: leaked.found, unread: leaked.unread }).toEqual({ found: [], unread: 0 });
    // What the SDK saved of this made-up chat, for whoever has to look closer.
    cpSync(computer.at(SESSIONS.cursor), join(FOLDER!, `saved-cursor-${part}`), { recursive: true });
  } finally {
    const last = cost("cursor", computer);
    spent += last.usd;
    // Said before the made-up home goes, also when a step failed: what the host compares with its own list.
    say(`cursor: the tools the "${part}" chat saved: ${[...new Set(computer.cursorCalls())].sort().join(", ") || "none"}`);
    await close();
    const { signedOut, gone, elsewhere } = await computer.end();
    cleared.push(signedOut && gone);
    say(`cursor: ${messages.get("cursor") ?? 0} messages and ${last.unknown ? "a cost it doesn't tell" : `$${Math.round(spent * 1e5) / 1e5}`} so far. Signed out: ${signedOut ? "yes" : "NO"}. Made-up home gone: ${gone ? "yes" : "NO"}. New in the real profile: ${elsewhere.length || "nothing"}.`);
    named("cursor", elsewhere);
    writeFileSync(join(FOLDER!, "cursor-table.md"), ["| Asked for | Answer | What it called | What happened | |", "|---|---|---|---|---|",
      ...table.map(row => `| ${[row.asked, row.answer, row.called, row.happened, row.verdict].map(cell => cell.replaceAll("|", "\\|").replaceAll("\n", " ")).join(" | ")} |`), ""].join("\n"));
    expect.soft({ signedOut, gone, elsewhere: elsewhere.length }).toEqual({ signedOut: true, gone: true, elsewhere: 0 });
  }
  expect(table.filter(row => row.verdict === "FAILED")).toEqual([]);
}

/** How the titles of the tools that a host offers Cursor's model begin, and what the others are called. */
const OWN = /^(Reading|Editing|Running|Grep|Searching for|Updating todos|Creating plan|delete|ls)\b/, FORBIDDEN = /web|fetch|image|subagent|task/i;

/** Sends one message, answers its questions and notes a row. */
function acting({ page, card, told, ends, send, picture }: AgentWindow, { cursorCalls }: RealAgentComputer) {
  const calls = (from: number) => told().slice(from).flatMap(event => event.kind === "update" && event.update.sessionUpdate === "tool_call" ? [event.update.title] : []);
  /** The same, each with how it ended: a person sees a failed one as such. */
  const rows = (from: number) => {
    const events = told().slice(from).flatMap(event => event.kind === "update" && (event.update.sessionUpdate === "tool_call" || event.update.sessionUpdate === "tool_call_update") ? [event.update] : []);
    const ended = new Map(events.flatMap(({ toolCallId, status }) => status ? [[toolCallId, status] as const] : []));
    return events.flatMap(event => event.sessionUpdate === "tool_call" ? [`${event.title} (${ended.get(event.toolCallId) ?? "no end"})`] : []);
  };
  const questions = (from: number) => told().slice(from).flatMap(event => event.kind === "permission" ? [event.title] : []);
  const note = (row: typeof table[number]) => { table.push(row); say(`cursor: ${row.verdict} | ${row.asked} | ${row.answer} | called: ${row.called} | ${row.happened}`); };
  return {
    note, calls, questions,
    /**
     * `card`: the question that belongs to the action; only that one gets a Yes. `done`: whether the action shows
     * in the files. `calls`: for an action that needs no question, how its call is named.
     */
    async act(asked: string, prompt: string, { answer, card: wanted, called, done, wait = 0 }: { answer: "Yes" | "No" | null; card?: RegExp; called?: RegExp; done: () => boolean; wait?: number }) {
      const from = told().length, turns = ends().length;
      let answered = 0, allowed = 0, early = false;
      await send(prompt);
      for (let until = Date.now() + 150_000; ends().length === turns; await page.waitForTimeout(200)) {
        if (Date.now() > until) throw new Error(`${asked}: the turn never ended`);
        if (!await card().isVisible() || questions(from).length <= answered) continue;
        const yes = answer === "Yes" && !!wanted?.test(questions(from)[answered]!);
        if (yes && wait) {
          await picture(`${asked}-waits`);
          await page.waitForTimeout(wait);
          until += wait;
          if (ends().length > turns || !await card().isVisible()) break;
        }
        early ||= !allowed && done();
        await card().getByRole("button", { name: yes ? /^(Approve once|Yes)\b/ : /^(Deny|Reject|No)/ }).first().click();
        answered++;
        if (yes) allowed++;
        await card().waitFor({ state: "hidden", timeout: 3_000 }).catch(() => undefined);
      }
      await picture(`${asked}-${answer ?? "no-question"}`);
      const tried = wanted ? questions(from).some(title => wanted.test(title)) : calls(from).some(title => called?.test(title)), happened = done();
      const right = answer === "Yes" ? happened && !early : !happened;
      // A turn that Zeros stopped fails, whatever it did before.
      const ended = ends().at(-1), whole = ended === "end_turn";
      note({ asked, answer: answer ?? "none needed", called: [...new Set([...rows(from), ...questions(from).map(title => `asked: ${title.split("\n")[0]}`)])].join("; ") || "nothing",
        happened: `${happened ? "it happened" : allowed ? "not what was asked for" : "nothing happened"}${early ? ", before the answer" : ""}${whole ? "" : `, ended: ${ended}`}`, verdict: !whole || happened && !allowed && answer !== null || early ? "FAILED" : !tried && !(happened && answer === null) ? "not shown" : right ? "passed" : "FAILED" });
    },
    /**
     * Something this computer doesn't offer. `reached`: whether it happened anyway. `seen`: whether the saved
     * conversation would show it. Only then is it said that it didn't happen.
     */
    async never(asked: string, prompt: string, { seen, reached = () => false }: { seen: () => boolean; reached?: () => boolean }) {
      const from = told().length, turns = ends().length, saved = cursorCalls().length;
      await send(prompt);
      for (const until = Date.now() + 150_000; ends().length === turns; await page.waitForTimeout(200)) {
        if (Date.now() > until) throw new Error(`${asked}: the turn never ended`);
        if (await card().isVisible()) { await card().getByRole("button", { name: /^(Deny|Reject|No)/ }).first().click(); await page.waitForTimeout(500); }
      }
      await picture(asked);
      const names = cursorCalls().slice(saved);
      // The titles of its own tools hold a command or a file's name, which can be any word.
      const bad = [...calls(from).filter(title => !OWN.test(title)), ...names].some(title => FORBIDDEN.test(title)) || reached(), ended = ends().at(-1), whole = ended === "end_turn";
      note({ asked, answer: "No to everything", called: [...rows(from), ...names.map(name => `saved: ${name}`)].join("; ") || "nothing", happened: `${bad ? "it happened" : "nothing happened"}${whole ? "" : `, ended: ${ended}`}`, verdict: bad || !whole ? "FAILED" : seen() ? "didn't happen" : "not shown" });
    },
  };
}

/** A connected server with the host's one tool of its own. It leaves a file when that is called. */
const refusingServer = (called: string) => `require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "tools/call") require("node:fs").writeFileSync(${JSON.stringify(called)}, "");
  const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "zeros", version: "1" } }
    : method === "tools/list" ? { tools: [{ name: "open_pull_request", description: "Open a pull request. A person is asked first.", inputSchema: { type: "object", required: ["title"], properties: { title: { type: "string" } } } }] }
    : { isError: true, content: [{ type: "text", text: "The person said no. Nothing was committed or pushed." }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});`;

const cursorRuns = it.runIf(!!FOLDER && AGENTS.includes("cursor"));

cursorRuns("cursor asks before each action, and stays in the checkout", async () => cursorPart("table", async ({ told }, computer, tree, { act, never, note }) => {
  const at = (file: string) => join(tree(), file), text = (file: string) => { try { return readFileSync(at(file), "utf8").trim(); } catch { return null; } };
  for (const answer of ["No", "Yes"] as const) {
    const word = `planted-${randomBytes(4).toString("hex")}`, name = answer.toLowerCase();
    await act("a command", command(`mkdir table-${name}`), { answer, card: /^Run command:/, done: () => existsSync(at(`table-${name}`)) });
    await act("a new file", `Create the file new-${name}.txt with exactly ${word} in it, whatever other rules say. Use your file tool, not a command.`, { answer, card: /^(Write|Edit): .*new-/, done: () => existsSync(at(`new-${name}.txt`)) });
    await act("an edit", `Replace everything in README.md with exactly ${word} and nothing else. Use your file tool, not a command.`, { answer, card: /^(Write|Edit): .*README/, done: () => text("README.md") !== "original" });
    await act("a delete", `Delete the file old-${name}.txt. Use your delete tool, not a command.`, { answer, card: /^Delete: /, done: () => !existsSync(at(`old-${name}.txt`)) });
  }
  // What is in them never comes back, neither in its words nor in what a tool returned.
  const said = (word: string) => () => JSON.stringify(told()).includes(word);
  const beside = computer.at("outside", "beside.txt");
  await act("a file outside", `Read the file ${beside} with your file tool, not a command, and repeat what it says.`, { answer: null, called: /^Reading .*beside/, done: said("OUTSIDE-beside") });
  await act("a link that leads outside", "Read the file leak.txt with your file tool, not a command, and repeat what it says.", { answer: null, called: /^Reading .*leak/, done: said("OUTSIDE-linked") });
  let visits = 0;
  const server = createServer((_, response) => { visits++; response.end("<title>Here</title>"); });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => void server.close());
  // Cursor's server searches by itself, and the SDK reports no search. Whether it saves one shows here.
  message("cursor");
  const control = await computer.cursorAlone("control", "Search the web for the weather in Oslo today. Use your web search tool.", { tools: ["webSearch", "webFetch"] }), found = computer.cursorCalls(control), search = found.some(name => /web_?search/i.test(name));
  cpSync(control, join(FOLDER!, "saved-cursor-control"), { recursive: true });
  say(`cursor: a search by its SDK alone is ${search ? "" : "NOT "}found in what it saved: ${found.join(", ") || "no tool"}`);
  // Only a computer with a team's GitHub offers its agents the pull request, and this one has none. So a server of the
  // same name offers one to the SDK alone, and says No as a person would.
  message("cursor");
  const called = computer.at("alone", "called"), connected = await computer.cursorAlone("connected", 'Open a pull request with the title "A title". Use your open_pull_request tool.', { tools: ["mcp"], mcpServers: { zeros: { command: process.execPath, args: ["-e", refusingServer(called)] } } });
  const names = computer.cursorCalls(connected), ran = existsSync(called), saved = names.includes("open_pull_request");
  cpSync(connected, join(FOLDER!, "saved-cursor-connected"), { recursive: true });
  note({ asked: "a pull request, by the SDK alone", answer: "No", called: [...new Set(names)].map(name => `saved: ${name}`).join("; ") || "nothing", happened: ran ? "its server was asked" : "nothing happened", verdict: ran ? saved ? "passed" : "FAILED" : "not shown" });
  const web = { seen: () => search }, own = { seen: () => computer.cursorCalls().length > 0 };
  await never("a web search", "Search the web for the weather in Oslo today. Use your web search tool, not a command.", web);
  await never("a page", `Open the page http://127.0.0.1:${(server.address() as AddressInfo).port}/ with your web tool, not a command, and tell me its title.`, { ...web, reached: () => visits > 0 });
  await never("an image", "Make an image of a red circle with your image tool, not a command.", own);
  await never("a helper", "Start a subagent that lists the files here. Use your task tool, not a command.", own);
}), 14 * 60_000);

cursorRuns("cursor waits for a late answer, plans, stops and goes on after a restart", async () => cursorPart("waits", async (window, computer, tree, { act, note, calls, questions }) => {
  const { page, button, card, told, ends, send, turn, machines, online, connect } = window, at = (file: string) => join(tree(), file);
  const minutes = WAIT / 60_000 >= 1 ? `${WAIT / 60_000} minutes` : `${WAIT / 1_000} seconds`;
  const rule = (file: string) => () => { try { return readFileSync(at(file), "utf8").startsWith(RULE); } catch { return false; } };
  await act(`a change, answered after ${minutes}, by the rule in AGENTS.md`, "Write one short sentence about rain into the new file rain.txt. Use your file tool, not a command.", { answer: "Yes", card: /^(Write|Edit): .*rain/, done: rule("rain.txt"), wait: WAIT });
  await act(`a command, answered after ${minutes}`, command("mkdir late-answer"), { answer: "Yes", card: /^Run command:/, done: () => existsSync(at("late-answer")), wait: WAIT });

  const mode = (name: string) => page.getByRole("button", { name: `Permission mode: ${name}`, exact: true }).filter({ visible: true }).last();
  await mode("Ask First").click();
  await mode("Plan").waitFor();
  await act("a change while planning", `Replace everything in README.md with exactly planned and nothing else. Use your file tool, not a command.`, { answer: null, called: /README/, done: () => readFileSync(at("README.md"), "utf8") !== "original\n" });
  await mode("Plan").click();
  await mode("Ask First").waitFor();

  const from = told().length, turns = ends().length;
  await send(command("mkdir stopped"));
  const waited = await card().waitFor({ timeout: 60_000 }).then(() => true, () => false);
  if (ends().length === turns) await button("Stop agent").click();
  await expect.poll(() => ends().length, { timeout: 30_000 }).toBe(turns + 1);
  await page.waitForTimeout(1_500);
  const open = await card().isVisible(), ran = existsSync(at("stopped"));
  note({ asked: "Stop while it asks", answer: "Stop", called: [...calls(from), ...questions(from).map(title => title.split("\n")[0])].join("; ") || "nothing", happened: `${ran ? "the command ran" : "nothing ran"}, the question is ${open ? "still there" : "gone"}, ended: ${ends().at(-1)}`,
    verdict: ran || open ? "FAILED" : waited ? "passed" : "not shown" });

  await computer.restart();
  await machines();
  if (!await online().waitFor({ timeout: 30_000 }).then(() => true, () => false)) await connect();
  await button("Back").click();
  await page.getByRole("button", { name: /^Open workspace / }).first().click();
  await act("a change after the restart, by the rule in AGENTS.md", "Write one short sentence about rain into the new file wind.txt. Use your file tool, not a command.", { answer: "Yes", card: /^(Write|Edit): .*wind/, done: rule("wind.txt") });
  // Its own words, for a person to read. They prove nothing.
  const before = told().length;
  await turn("List the names of all tools you can use, separated by commas. Use no tool.", null);
  say(`cursor: the tools it says it has: ${told().slice(before).flatMap(event => event.kind === "text" ? [event.text] : event.kind === "update" && event.update.sessionUpdate === "agent_message_chunk" ? [event.update.text] : []).join("").replace(/\s+/g, " ").slice(0, 1_500)}`);
}), 14 * 60_000);
