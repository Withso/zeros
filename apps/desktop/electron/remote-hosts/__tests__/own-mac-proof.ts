import { hostname } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { INVITE_WORDS } from "./own-mac-diagnostics";
import type { Page } from "@playwright/test";
import Database from "better-sqlite3";
import { runningMacHosts } from "../../../src/engine/host/direct-registration";
import { openCodeState, packagedWriter, showMachines, visibleLocalChat } from "./installed-own-mac";
import { offlineOpenCode } from "./scripted-opencode-model";

export function connectorPid(listing: string, parent: number, engine: string) {
  const found = listing.split("\n").flatMap(line => {
    const fields = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    return fields && Number(fields[2]) === parent && Number(fields[1]) > 1 && fields[3] === engine + " mac-relay"
      ? [Number(fields[1])] : [];
  });
  return found.length === 1 ? found[0]! : null;
}

export function connector(parent: number, engine: string) {
  let ids: string;
  try { ids = execFileSync("/usr/bin/pgrep", ["-P", String(parent)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return null; }
  const children = ids.trim().split("\n").filter(id => /^\d+$/.test(id));
  if (!children.length) return null;
  const listing = execFileSync("/bin/ps", ["-ww", "-o", "pid=,ppid=,command=", "-p", children.join(",")],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return connectorPid(listing, parent, engine);
}

export function waitForInvitation(output: Readable): Promise<string> {
  return new Promise((resolve, reject) => {
    let partial = "";
    const fail = () => { clear(); reject(new Error("Invitation unavailable")); };
    const timeout = setTimeout(fail, 20_000);
    const clear = () => {
      clearTimeout(timeout);
      output.off("data", read);
      output.off("end", fail);
      output.off("error", fail);
      partial = "";
    };
    const read = (chunk: Buffer) => {
      partial += chunk.toString("utf8");
      if (partial.length > 32768) return fail();
      const lines = partial.split(/\r?\n/);
      partial = lines.pop()!;
      const invitation = lines.find(line => line.startsWith("{") && line.endsWith("}"));
      if (invitation) { clear(); resolve(invitation); }
    };
    output.once("end", fail);
    output.once("error", fail);
    output.on("data", read);
  });
}

export async function localModel() {
  const prompt = "Remote check " + randomUUID(), reply = "Reply " + randomUUID();
  const local = "Local check " + randomUUID(), again = "Still here " + randomUUID();
  const step = (name: string) => ({ ask: `${name} ` + randomUUID(), done: "Done " + randomUUID(), write: randomUUID() });
  /** Each asks for a command: one is sent from the other computer, one from this Mac. The agent works on for a while after `both`. `slow` answers until it is stopped. */
  const sent = step("Change remotely"), typed = step("Change locally"), both = step("Change on either"), slow = "Talk slowly " + randomUUID();
  /** Asked from this Mac while the other one can't reach it, and from the other one once it can again. */
  const away = { ask: "While away " + randomUUID(), reply: "Written meanwhile " + randomUUID() }, returned = { ask: "Once back " + randomUUID(), reply: "Together again " + randomUUID() };
  /** Asked from this Mac once it can be reached again after a restart, and then from the other one. */
  const rounds = ["Reopened", "Restarted"].map(name => ({
    here: { ask: `${name} here ` + randomUUID(), reply: `${name} seen ` + randomUUID() },
    there: { ask: `${name} there ` + randomUUID(), reply: `${name} answered ` + randomUUID() },
  }));
  const talk = { started: false, ended: false };
  let seen = 0;
  const server = createServer(async (req, res) => {
    try {
      if (req.url !== "/v1/chat/completions") return void res.writeHead(404).end();
      let body = "";
      for await (const part of req) {
        body += part;
        if (body.length > 2_000_000) return void res.writeHead(413).end();
      }
      const { messages, model, tools } = JSON.parse(body);
      if (model !== "qwenlocal") return void res.writeHead(400).end();
      const last = JSON.stringify(messages.filter((m: { role: string }) => m.role === "user").at(-1)) ?? "";
      const remote = tools?.length && last.includes(prompt);
      if (remote) seen++;
      const say = (delta: object, finish_reason: string | null = null) => res.write("data: " + JSON.stringify({
        id: "chat", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
      if (tools?.length && last.includes(slow)) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.once("close", () => { talk.ended = true; });
        talk.started = true;
        for (let n = 0; n < 300 && !talk.ended; n++) { say({ role: "assistant", content: `word${n} ` }); await sleep(200); }
        return void res.end();
      }
      const change = tools?.length ? [sent, typed, both].find(({ ask }) => last.includes(ask)) : undefined;
      if (change) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (messages.at(-1)?.role === "tool") {
          if (change === both) await sleep(15_000);
          say({ role: "assistant", content: change.done });
          say({}, "stop");
        }
        else {
          say({ role: "assistant", tool_calls: [{ index: 0, id: "call_" + change.write, type: "function",
            function: { name: "shell", arguments: JSON.stringify({ command: `printf %s ${change.write} > README.md`, description: "Write local proof" }) } }] });
          say({}, "tool_calls");
        }
        return void res.end("data: [DONE]\n\n");
      }
      const said = tools?.length ? [{ ask: local, reply: again }, away, returned, ...rounds.flatMap(({ here, there }) => [here, there])].find(({ ask }) => last.includes(ask))?.reply : undefined;
      const content = remote ? reply : said ?? "Local proof";
      res.writeHead(200, { "content-type": "text/event-stream" });
      say({ role: "assistant", content });
      say({}, "stop");
      res.end("data: [DONE]\n\n");
    } catch { res.destroy(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No model port");
  const config = {
    enabled_providers: ["localtest"], model: "localtest/qwenlocal", small_model: "localtest/qwenlocal",
    share: "disabled", autoupdate: false,
    provider: { localtest: { npm: "@ai-sdk/openai-compatible", name: "Local Test",
      options: { baseURL: "http://127.0.0.1:" + address.port + "/v1" }, models: { qwenlocal: { name: "Local Qwen" } } } },
  };
  return { prompt, reply, local, again, sent, typed, both, away, returned, rounds, slow, talk, openCode: openCodeState(), storedChat: {} as Record<string, boolean>, count: () => seen,
    env: { ...offlineOpenCode, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }) };
}

export type Model = Awaited<ReturnType<typeof localModel>>;
export const exact = (name: string) => ({ name, exact: true });
const timeout = 20_000;
export const back = (page: Page) => page.getByRole("button", exact("Back")).click({ timeout });
export async function until(available: () => boolean | Promise<boolean>, ms = timeout) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await available()) return;
    await sleep(200);
  }
  throw new Error("Step unavailable");
}

export async function chooseModel(page: Page, openCode = openCodeState()) {
  const nav = page.locator('nav[aria-label="Settings sections"]');
  await nav.getByRole("tab", exact("Agents")).click({ timeout });
  await page.getByRole("tab", exact("OpenCode")).click({ timeout });
  await page.getByRole("button", exact("Configure")).click({ timeout });
  const dialog = page.getByRole("dialog", exact("Configure models"));
  const available = dialog.getByRole("group", exact("Personal"));
  const local = available.getByRole("checkbox", { name: /Local Qwen|qwenlocal/i });
  const version = page.getByText(/^Installed v?\d+\.\d+\.\d+/).filter({ visible: true }).first();
  const readVersion = async () => {
    const shown = await version.innerText({ timeout }).catch(() => "");
    return /^Installed v?(\d+\.\d+\.\d+)/.exec(shown.trim())?.[1] ?? null;
  };
  try {
    await local.waitFor({ timeout: 180_000 });
    openCode.found = true;
  } finally {
    openCode.models = await available.getByRole("checkbox").count().catch(() => null);
    if (await version.isVisible().catch(() => false)) openCode.version = await readVersion();
    if (openCode.found === null && openCode.models !== null) openCode.found = !!openCode.version || openCode.models > 0;
  }
  if (!await local.isChecked()) {
    await local.locator("xpath=ancestor::label").click({ timeout });
    await dialog.getByRole("button", exact("Save models")).click({ timeout });
  } else await dialog.getByRole("button", exact("Cancel")).click({ timeout });
  await dialog.waitFor({ state: "hidden", timeout });
  if (!openCode.version) {
    if (!await version.isVisible()) await page.getByRole("button", exact("Refresh")).click({ timeout });
    openCode.version = await readVersion();
  }
  await back(page);
}

function readLocal(data: string, chatId: string) {
  const db = new Database(join(data, "zeros.db"), { readonly: true, fileMustExist: true });
  try {
    return db.prepare(`SELECT w.id AS workspace, c.agent_id AS agent, c.model AS model FROM workspaces w
      JOIN chats c ON c.folder = w.path WHERE c.id = ? AND w.organization_id IS NULL AND w.placement = 'local'`)
      .get(chatId) as { workspace: string; agent: string; model: string } | undefined;
  } finally { db.close(); }
}

export async function storedWorkspace(data: string, chatId: string) {
  await until(() => {
    const row = readLocal(data, chatId);
    return row?.agent === "opencode" && row.model === "localtest/qwenlocal";
  });
  return readLocal(data, chatId)!.workspace;
}

/** `zeros host invite` in a terminal of its own: its line, and the code typed back once it asks. */
export function terminalInvite(engine: string) {
  // script supplies the real terminal required by host invite. /dev/null
  // discards its transcript. The invitation is never a command argument.
  // Node's pipes are sockets, which macOS's script refuses. cat hands it a real pipe.
  const term = spawn("/bin/sh", ["-c", '/bin/cat | /usr/bin/script -q /dev/null "$@"', "sh", engine, "host", "invite", "--app"], {
    detached: true, cwd: "/", env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TERM: "dumb", ZEROS_CHANNEL: "dev" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  term.stdin.on("error", () => {});
  const done = once(term, "close").then(([code]) => code === 0, () => false);
  let said = "", asking = false, printed = false, tail = "";
  term.stdout.on("data", (chunk: Buffer) => {
    said = (said + chunk.toString("utf8")).slice(-4096);
    if (!printed || asking) return;
    tail = (tail + chunk.toString()).slice(-256);
    asking = tail.includes("Type the code");
  });
  const received = waitForInvitation(term.stdout).catch(() => null);
  return {
    async line() {
      const line = await received;
      if (!line) throw new Error("Invitation unavailable: " + (INVITE_WORDS.find(words => said.includes(words)) ?? "it said nothing known"));
      printed = true;
      return line;
    },
    async type(code: string) {
      await until(() => asking);
      term.stdin.write(code + "\n");
    },
    async ended() {
      // The command has its answer. cat would keep the shell open until its input ends.
      await until(() => said.includes("Device approved") || term.exitCode !== null);
      term.stdin.end();
      await until(() => term.exitCode !== null);
      if (!await done) throw new Error("Pairing refused");
    },
    close() {
      term.stdin.end();
      if (term.exitCode === null && term.pid) try { process.kill(-term.pid, "SIGTERM"); } catch { /* It ended meanwhile. */ }
      term.stdout.destroy();
    },
  };
}

/** Pastes the line in Add machine, and gives the code the window shows for the other computer. */
export async function pasteInvitation(page: Page, line: Promise<string>) {
  await page.getByRole("button", exact("Add machine")).click({ timeout });
  const dialog = page.getByRole("dialog");
  // A failed fill can say what was filled: only the control's name leaves the diagnostics.
  await dialog.getByRole("textbox", exact("Invitation")).fill(await line, { timeout });
  await dialog.getByRole("button", exact("Continue")).click({ timeout });
  await dialog.getByText("It asks for the code before this Mac gets access.", { exact: true }).waitFor({ timeout });
  const code = (await dialog.locator(".font-mono").innerText({ timeout })).replace(/\s/g, "");
  if (!/^[A-Z0-9]{6}$/.test(code)) throw new Error("Missing confirmation");
  return { code, approved: (ms = timeout) => dialog.waitFor({ state: "hidden", timeout: ms }) };
}

async function invite(page: Page, engine: string) {
  const term = terminalInvite(engine);
  try {
    const { code, approved } = await pasteInvitation(page, term.line());
    await term.type(code);
    await approved();
    await term.ended();
  } finally { term.close(); }
}

export const sameWriter = (data: string, app: string, expected: ReturnType<typeof packagedWriter>) => {
  const owner = packagedWriter(data, app);
  return owner.pid === expected.pid && owner.bootId === expected.bootId;
};

export async function visibleOnce(page: Page, text: string) {
  // A chat without a name of its own is called after its first words: elsewhere on the page that can be a whole message.
  const match = page.locator("[data-checkpoint-id]").getByText(text, { exact: true }).filter({ visible: true });
  await match.first().waitFor({ timeout: 40_000 });
  if (await match.count() !== 1) throw new Error("Duplicate message: " + text.slice(0, text.lastIndexOf(" ")));
}

export async function runOwnMacProof(input: {
  page: Page; data: string; app: string; owner: ReturnType<typeof packagedWriter>;
  localWorkspace: string; chatId: string; model: Model; login(): Promise<boolean>;
  stage(step: string): void;
}) {
  const { page, data, app, owner, localWorkspace, chatId, model, login, stage } = input;
  const engine = realpathSync(join(app, "Contents", "Resources", "zeros-engine"));
  const local = page.locator(`[data-workspace-tab][data-workspace-id="${localWorkspace}"]`);
  const toggle = page.getByRole("switch", exact("Remote access"));
  await showMachines(page);
  await toggle.waitFor({ timeout });
  if (await toggle.isChecked() || await login() || connector(owner.pid, engine)) throw new Error("Expected a fresh profile");
  try {
    stage("confirm");
    await toggle.click({ timeout });
    await until(() => toggle.isChecked(), 150_000);
    await until(login);
    const pid = connector(owner.pid, engine);
    if (!pid || !sameWriter(data, app, owner)) throw new Error("No packaged connector");
    stage("waiting");
    await until(() => runningMacHosts().some(host => host.profileRoot === join(data, "remote") && host.writerBootId === owner.bootId), 15 * 60_000);
    stage("pair");
    await invite(page, engine);
    // A computer that was just added connects by itself, and tries again when the Relay asks it to wait.
    await page.getByText("Online", { exact: true }).waitFor({ timeout: 90_000 });
    await back(page);
    stage("open");
    // The Mac's own row can hold a comma too, before its line counts. This one ends with the computer.
    const openRemote = () => page.getByRole("button", { name: /^Open workspace / }).and(page.locator(`[aria-label$=${JSON.stringify(", " + hostname().slice(0, 64))}]`))
      .first().click({ timeout });
    await openRemote();
    const dock = page.locator("[data-remote-chat-dock]:visible");
    await dock.waitFor({ timeout });
    stage("remote");
    await dock.getByRole("textbox", exact("Message")).fill(model.prompt, { timeout });
    await dock.getByRole("button", exact("Send message")).click({ timeout });
    await visibleOnce(page, model.reply);
    await visibleOnce(page, model.prompt);
    const card = page.locator("[data-permission-card]:visible");
    const approve = async (done: string) => {
      await card.getByRole("button", { name: /Approve once/ }).click({ timeout: 40_000 });
      await visibleOnce(page, done);
    };
    stage("approve");
    await dock.getByRole("textbox", exact("Message")).fill(model.sent.ask, { timeout });
    await dock.getByRole("button", exact("Send message")).click({ timeout });
    await approve(model.sent.done);
    stage("changes");
    await page.getByText("Changes", { exact: true }).first().click({ timeout });
    await page.getByText(model.sent.write).filter({ visible: true }).last().waitFor({ timeout });
    const editor = page.locator('[data-composer-ask] [contenteditable="true"]:visible');
    const typeLocally = async (text: string) => {
      await local.click({ timeout });
      await dock.waitFor({ state: "hidden", timeout });
      await editor.click({ timeout });
      await page.keyboard.insertText(text);
      await page.keyboard.press("Enter");
    };
    stage("stop");
    await typeLocally(model.slow);
    await until(() => model.talk.started, 40_000);
    await openRemote();
    await page.getByText(/word\d/).filter({ visible: true }).first().waitFor({ timeout });
    await page.getByRole("button", exact("Stop agent")).first().click({ timeout });
    await until(() => model.talk.ended);
    stage("answer");
    await typeLocally(model.typed.ask);
    await openRemote();
    await approve(model.typed.done);
    stage("local");
    await local.click({ timeout });
    await dock.waitFor({ state: "hidden", timeout });
    if (await visibleLocalChat(page) !== chatId) throw new Error("Different Local chat selected");
    await visibleOnce(page, model.reply);
    await visibleOnce(page, model.prompt);
    if (model.count() !== 1 || !sameWriter(data, app, owner)) throw new Error("Unexpected delivery");
    stage("kill");
    if (connector(owner.pid, engine) !== pid) throw new Error("Connector replaced");
    process.kill(pid, "SIGKILL");
    await until(() => connector(owner.pid, engine) !== pid);
    stage("survival");
    await editor.click({ timeout });
    await page.keyboard.insertText(model.local);
    await page.keyboard.press("Enter");
    await visibleOnce(page, model.again);
    if (model.count() !== 1 || !sameWriter(data, app, owner)) throw new Error("Writer changed");
    stage("again");
    // By itself: nobody touches the switch.
    await until(() => { const next = connector(owner.pid, engine); return !!next && next !== pid; }, 60_000);
    await until(() => runningMacHosts().some(host => host.profileRoot === join(data, "remote") && host.writerBootId === owner.bootId), 120_000);
    await showMachines(page);
    if (!await toggle.isChecked()) throw new Error("The switch went off");
    await page.getByText("Online", { exact: true }).waitFor({ timeout: 90_000 });
    await back(page);
    await openRemote();
    await dock.waitFor({ timeout });
    await visibleOnce(page, model.again);
  } catch (error) {
    // Its own failure would hide what went wrong first.
    await turnOff().catch(() => {});
    throw error;
  }
  await turnOff();

  async function turnOff() {
    const cancel = page.getByRole("dialog").getByRole("button", exact("Cancel"));
    if (await cancel.isVisible()) await cancel.click({ timeout });
    await showMachines(page);
    if (await toggle.isChecked()) await toggle.click({ timeout });
    await until(async () => !await toggle.isChecked() && !await login());
  }
}
