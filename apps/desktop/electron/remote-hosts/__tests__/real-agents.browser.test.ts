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
// ZEROS_TEST_AGENTS=opencode,claude,codex picks some of them. OpenCode answers
// from a scripted model on this computer and needs no key. It spends real money
// with Claude and Codex, so it stops at 80 % of ZEROS_TEST_USD.
// An agent's words are never compared, only what happened. Delete the folder once
// its logs and pictures were looked at. Linux: run it without extra capabilities,
// as in an ordinary login, or Codex's own sandbox doesn't start.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { openCodeHostRuntime } from "../../../src/engine/agents/adapters/opencode/runtime";
import { HOST_RESUME_FAILED_TEXT } from "../../../src/engine/host/agent-sessions";
import { appWindow } from "./fixtures/app-window";
import { filesIn, MODELS, realAgentComputer, type Keys, type RealAgent, type RealAgentComputer } from "./fixtures/real-agent-computer";
import { receiveSealed, sealedFor } from "./fixtures/sealed-keys.mjs";

vi.mock("node:fs", async original => (await import("./fixtures/portable-fs")).portableFs(await original()));

const FOLDER = process.env.ZEROS_TEST_REAL_AGENTS, LIMIT = Number(process.env.ZEROS_TEST_USD);
const AGENTS = (process.env.ZEROS_TEST_AGENTS ?? "opencode,claude,codex").split(",") as RealAgent[];
const say = (line: string) => console.log(`[real-agents] ${line}`);
/** Every name goes into a file, never what is in it. The log shows each entry of an agent's folder, with how many lie below. */
function named(agent: RealAgent, files: string[]) {
  if (!files.length) return;
  writeFileSync(join(FOLDER!, `real-profile-${agent}.txt`), files.join("\n") + "\n");
  const below = new Map<string, number>();
  for (const file of files) { const parts = file.replace(homedir(), "~").split(/[\\/]/), at = parts.slice(0, parts[1] === ".local" || parts[1] === "AppData" ? 5 : 3).join("/"); below.set(at, (below.get(at) ?? 0) + 1); }
  for (const [at, count] of below) say(`${agent}: new in the real profile: ${at}${count > 1 ? ` and ${count - 1} below` : ""}`);
}
const KEYED = AGENTS.filter(agent => agent !== "opencode");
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
  const computer = await realAgentComputer(agent, { claude: value, codex: value }, "", provider.url), { service, caller, hostId, events } = computer;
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
    expect([...filesIn(computer.at(agent === "claude" ? ".claude/projects" : ".codex/sessions"))].length, "session files in the made-up home").toBeGreaterThan(0);
  } finally {
    ended = await computer.end();
    cleared.push(ended.signedOut && ended.gone);
    say(`${agent}: trial without a key. Signed out: ${ended.signedOut ? "yes" : "NO"}. Made-up home gone: ${ended.gone ? "yes" : "NO"}. New in the real profile: ${ended.elsewhere.length || "nothing"}.`);
    named(agent, ended.elsewhere);
  }
  expect({ ...ended, elsewhere: ended.elsewhere.length }).toEqual({ signedOut: true, gone: true, elsewhere: 0 });
  tried++;
}, 4 * 60_000);

it.runIf(!!FOLDER && KEYED.length > 0)("the keys arrive, after every trial passed", async () => {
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

/** USD per million tokens, from both providers' price pages on 23 December 2026. Haiku costs more above 100,000 tokens of prompt. */
function cost(agent: RealAgent, { at }: RealAgentComputer) {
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
  if (agent !== "opencode" && !keys) throw new Error("No key arrived.");
  mkdirSync(pictures, { recursive: true });
  started++;
  const computer = await realAgentComputer(agent, keys, agent === "opencode" ? await openCodeArchive() : ""), { events, hostId, caller, service } = computer;
  let close = async () => {};
  try {
    const { page } = await appWindow({ main: computer.main as never, preview: computer.preview as never, lease: "zd-1/0123456789ab", personal: randomUUID() });
    close = () => page.close();
    page.setDefaultTimeout(20_000);
    let shot = 0, before = Date.now();
    // What a person typed is on screen by design. A picture leaves it out, so that any other place it appears in shows.
    const picture = (what: string) => page.screenshot({ path: join(pictures, `${String(++shot).padStart(2, "0")}-${what.replace(/[^a-z]+/gi, "-")}.png`), mask: [page.getByText(new RegExp(planted))] }).catch(() => {});
    const step = async (what: string, work: () => Promise<unknown>) => {
      try {
        const note = await work(), used = cost(agent, computer);
        say(`${agent}: ok ${what} (${Math.round((Date.now() - before) / 100) / 10}s, $${used.usd})${note ? `: ${typeof note === "string" ? note : JSON.stringify(note)}` : ""}`);
        results[what] = "ok";
        if (spent + used.usd > LIMIT * 0.8) throw new Error("Stopped before the limit");
      } catch (error) { results[what] = "failed"; results.lastEvents = order().slice(-14); results.lastToolAnswer = computer.toolAnswers.at(-1); await picture(`failed-${what}`); throw new Error(`${what}: ${String(error).slice(0, 700)}`, { cause: error }); }
      await picture(what);
      before = Date.now();
    };
    const button = (text: string | RegExp) => page.getByRole("button", { name: text, ...(typeof text === "string" && { exact: true }) }).filter({ visible: true }).first();
    const card = () => page.locator("[data-permission-card]").filter({ visible: true }).last(), box = () => page.getByRole("textbox", { name: "Message" }).filter({ visible: true }).last();
    const told = () => events.flatMap(event => event.kind === "event" && event.hostId === hostId ? [event.event] : []);
    const order = () => told().flatMap(event => event.kind === "message" ? [`message ${event.state}`] : event.kind === "queue" ? [event.paused ? `paused: ${event.paused.reason}` : "not paused"]
      : event.kind === "done" ? [`ended: ${event.stopReason}`] : event.kind === "permission" ? ["asked"] : event.kind === "update" && event.update.sessionUpdate === "tool_call" ? ["tool"] : []);
    const ends = () => told().flatMap(event => event.kind === "done" ? [event.stopReason] : []);
    /** Answers what it asks, until the turn ends. Returns how often it asked. */
    const finish = async (from: number, answer: "Approve" | "Deny" | null, wanted = "end_turn") => {
      let asked = 0;
      for (const until = Date.now() + 120_000; ends().length === from; await page.waitForTimeout(200)) {
        if (Date.now() > until) throw new Error("The turn never ended");
        if (!await card().isVisible()) continue;
        if (!answer) throw new Error("It asked, though nothing needed asking");
        await card().getByRole("button", { name: answer === "Approve" ? /^Approve once/ : /^(Deny|Reject|No)/ }).first().click();
        await card().waitFor({ state: "hidden" }).catch(() => undefined);
        asked++;
      }
      expect(ends().slice(from)).toEqual([wanted]);
      return asked;
    };
    const send = async (text: string) => { await box().fill(text); await box().press("Enter"); await page.getByText(text, { exact: true }).filter({ visible: true }).last().waitFor(); };
    const turn = async (text: string, answer: "Approve" | "Deny" | null, wanted?: string) => { const from = ends().length; await send(text); return finish(from, answer, wanted); };
    const machines = async () => { await page.getByRole("button", { name: "Settings", exact: true }).last().click(); await page.getByText("Machines", { exact: true }).first().click(); await button("Add machine").waitFor(); };
    const online = () => page.getByText("Online", { exact: true }).first();
    const connect = async () => {
      await button(/^More actions for studio/).click();
      await page.getByRole("menuitem", { name: "Connect", exact: true }).click();
      await online().waitFor({ timeout: 40_000 });
    };
    /** Codex's sandbox on Linux puts empty files where it hides folders that don't exist, if it may write there. */
    const placeholders = () => [".", ".local", ".config"].flatMap(folder => { try { return readdirSync(computer.at(folder)).map(entry => join(folder, entry)); } catch { return []; } })
      .filter(entry => { const info = statSync(computer.at(entry)); return info.isFile() && !info.size && !(info.mode & 0o222); });
    const tree = () => { const [only, ...more] = computer.worktrees(); expect(more).toEqual([]); return only!; };
    /** The agent's own program, by its name and this home in its path or command line. */
    const running = () => computer.processes().filter(name => name.replace(/(\.exe)?"?$/i, "") === agent).length;
    const left = (when: string) => { const found = computer.describe(); say(`${agent}: ${found.length} processes left ${when}`); for (const line of found) say(`${agent}:   ${line}`); };
    const command = (text: string) => `Run exactly this command in the shell, once, and nothing else: ${text}`;

    await step("connect", async () => {
      await page.getByRole("button", { name: "Settings", exact: true }).last().click();
      await page.getByText("Internal", { exact: true }).first().click();
      const toggle = page.getByRole("switch", { name: "Remote workspaces" });
      if (await toggle.getAttribute("aria-checked") !== "true") await toggle.click();
      await page.getByText("Machines", { exact: true }).first().click();
      await connect();
    });
    await step("1 found and signed in, with its version", async () => {
      await button(/Online$/).click();
      const group = page.locator("section").filter({ has: page.getByRole("heading", { name: "Agents", exact: true }) });
      const row = group.getByText(/^Signed in · \d/).first();
      await row.waitFor({ timeout: 30_000 });
      return results.version = (await row.innerText()).split(" · ")[1];
    });
    await step("2 a text answer", async () => {
      await button("Back").click();
      await button(/^(Create|New workspace|Create workspace)/).click();
      await button("Run on").click();
      await page.getByRole("menuitem").filter({ hasText: /^studio/ }).first().click();
      await page.locator("[data-remote-create]").waitFor();
      await button(/^Model: /).click();
      const models = page.locator("[data-model-picker-panel]"), wanted = models.locator(`[data-value="${agent}:${MODELS[agent]}"]`), standard = models.locator(`[data-value="${agent}:"]`);
      await wanted.or(standard).first().waitFor();
      await page.waitForTimeout(3_000);
      // A computer lists its models once an agent had a session there. Until then this home's own default is the small one.
      const listed = await wanted.count() > 0;
      await (listed ? wanted : standard).first().click();
      const from = ends().length;
      await page.getByRole("textbox", { name: "Prompt" }).fill("Reply with one short word. Use no tool.");
      await page.locator("[data-remote-create]").getByRole("button", { name: "Create", exact: true }).click();
      await finish(from, null);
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
      if (await card().isVisible()) await card().getByRole("button", { name: /^Approve once/ }).first().click();
      await page.waitForTimeout(2_500);
      expect(ends()).toHaveLength(from);
      // Linux only, where both agents' sandboxes are bubblewrap: without it a run says nothing about the sandbox.
      const contained = process.platform !== "linux" || agent === "opencode" ? null : computer.processes().includes("bwrap");
      if (contained !== null) results.sandbox = contained;
      const during = running();
      expect(during).toBeGreaterThan(0);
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
    const sessions = () => agent === "opencode" ? 1 : [...filesIn(agent === "claude" ? computer.at(".claude", "projects") : computer.at(".codex", "sessions"))].filter(file => file.endsWith(".jsonl") && !/subagents|agent-/.test(file)).length;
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
    if (agent !== "opencode") expect((results.cost as { models: string[] }).models).toEqual([MODELS[agent]]);
    await step("6 no process is left", async () => {
      try { await expect.poll(() => computer.processes(), { timeout: 15_000 }).toEqual([]); }
      catch (error) { left("15 seconds after the host closed"); throw error; }
    });
    await step("6 no key and no planted word where it doesn't belong", async () => {
      writeFileSync(join(FOLDER!, `host-${agent}.log`), computer.hostLog.join(""));
      const { found, unread, read } = computer.holding([planted], [computer.dir, FOLDER!]);
      // The chat, the file it asked for, and the agent's own session: a person finds it in these.
      const belongs = [/\/README\.md$/, /^~\/private\/.*\.db(-wal)?$/, /^~\/\.(claude|codex|local\/share\/opencode|config\/opencode)/, /^~\/private\/data\/agent/], elsewhere = found.filter(file => !belongs.some(place => place.test(file)));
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
