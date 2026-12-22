// A new person's first day with another computer, by clicks in the app's real
// window and commands at the other computer's terminal. The window runs in a
// browser over main's own service; the host, its CLI, managed OpenCode, the
// local Relay and Zeros' computer routes are real. Only the sign-in is imitated.
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { chromium, type Page } from "@playwright/test";
import { spawn } from "node-pty";
import { createServer } from "vite";
import { expect, it, onTestFinished } from "vitest";
import { runCliAccount } from "../../../src/cli-account";
import { githubQuestionText } from "../../../shared/remote-github-confirmation";
import { livePreview } from "./fixtures/live-preview";
import { installedDirectHost } from "./installed-direct-host";
import { installOpenCode } from "./installed-opencode";
import { peer } from "./live-shared-peer";
import { localRelay } from "./recovery-fixture";
import { promptFor } from "./scripted-opencode-model";

const LEASE = "zd-1/0123456789ab", PRELOAD = join(__dirname, "fixtures/preview-fetch.mjs"), src = "/apps/desktop/src/renderer";
const DATABASE = process.env.TEST_DATABASE_URL, SHOTS = resolve(".context/tmp/walk");

it.runIf(process.env.ZEROS_TEST_WALK === "1" && !!DATABASE)("walks a new person's first day", async () => {
  mkdirSync(SHOTS, { recursive: true });
  const relay = await localRelay({ minutes: 14 }), preview = await livePreview(relay.issuer, LEASE, DATABASE!);
  onTestFinished(() => preview.close());
  process.env.ZEROS_JOURNEY_PREVIEW = preview.url;
  await import(PRELOAD);

  // ── At the other computer ──
  const host = await installedDirectHost({ localModel: true, env: { NODE_OPTIONS: `--import=${PRELOAD}`, ZEROS_JOURNEY_PREVIEW: preview.url } });
  onTestFinished(() => host.cleanup());
  const model = await installOpenCode(host, { archive: process.env.ZEROS_TEST_OPENCODE_ARCHIVE! }, [
    { command: `printf %s ${EDIT} > README.md`, lines: 0 },
    { command: "", lines: 1 },
    { command: "git add README.md && git commit -m Walk", lines: 0 },
  ]);
  onTestFinished(() => model.close());
  const login = randomBytes(24).toString("hex"), unlock: [string, string] = ["Host unlock phrase", host.phrase], signIn: [string, string] = ["CLI unlock phrase", login];
  const open = new Set<ReturnType<typeof spawn>>();
  onTestFinished(() => { for (const child of open) child.kill(); });
  const terminal = (args: string[], answers: [string, string][] = []) => {
    const child = spawn(host.node, ["--no-global-search-paths", host.script, ...args], { cwd: host.folder, env: host.env, cols: 4000 });
    open.add(child);
    let log = "", at = 0;
    child.onData(chunk => {
      log += chunk;
      const next = answers[0] && log.indexOf(answers[0][0], at);
      if (next === undefined || next < 0) return;
      at = next + answers[0]![0].length;
      child.write(answers.shift()![1] + "\r");
    });
    const exit = new Promise<number>(done => child.onExit(({ exitCode }) => { open.delete(child); done(exitCode); }));
    return { exit, text: () => stripVTControlCharacters(log), type: (line: string) => child.write(line + "\r") };
  };
  const command = async (args: string[], answers: [string, string][] = []) => {
    const ran = terminal(args, answers);
    expect(await ran.exit, `${args.slice(0, 3).join(" ")}: ${ran.text().slice(-400)}`).toBe(0);
    return ran.text();
  };
  const at = ["--preview", LEASE, ...host.profileArgs];
  const asked = terminal(["login", "--preview", LEASE], [["Choose a CLI unlock phrase", login], ["Confirm the phrase", login]]);
  await expect.poll(() => /enter ([A-Z]{4}-[A-Z]{4})/.exec(asked.text())?.[1], { timeout: 20_000 }).toBeTruthy();
  preview.approve(/enter ([A-Z]{4}-[A-Z]{4})/.exec(asked.text())![1]!, "a");
  expect(await asked.exit).toBe(0);
  host.cli("host", "stop");
  await host.host.exit;
  writeFileSync(join(host.profile, "state", "settings.toml"),
    '[scripts]\nsetup="echo Setup output && sleep 120"\nrun="echo Run output && sleep 120"\n', { flag: "wx", mode: 0o600 });
  if (process.env.ZEROS_TEST_BWRAP) {
    const bwrap = join(host.folder, "bwrap");
    copyFileSync(process.env.ZEROS_TEST_BWRAP, bwrap);
    chmodSync(bwrap, 0o755);
    const { createHash } = await import("node:crypto");
    host.cli("host", "bubblewrap", "set", "--executable", bwrap, "--sha256", createHash("sha256").update(readFileSync(bwrap)).digest("hex"));
  }
  await command(["host", "enroll", "--organization", preview.organization, "--name", "studio-linux", ...at], [unlock, signIn]);
  const project = /Created project ([0-9a-f-]{36})/.exec(await command(["host", "projects", "create", "Zeros", ...at], [signIn]))![1]!;
  host.cli("host", "repositories", "place", "web", "--project", project);
  host.cli("host", "repositories", "github", "web", "acme/web");
  await command(["host", "people", "trust", "on", ...at], [signIn]);
  const everything = "read,edit,create-workspace,commit-local,push-publish,run-agent,terminal";
  for (const who of ["a", "b"] as const) await command(["host", "people", "set", preview.people[who].id, "--project", `${project}=${everything}`, ...(who === "a" ? ["--trusted", "--full-terminal"] : []), ...at], [signIn]);
  const serving = terminal(["host", "start", "--relay", relay.origin, ...at, "--terminal"], [unlock, signIn]);
  await expect.poll(() => serving.text(), { timeout: 40_000 }).toContain("is online through Relay");

  // ── The app's window ──
  const appHome = mkdtempSync(join(realpathSync("/tmp"), "zday-"));
  onTestFinished(() => rmSync(appHome, { recursive: true, force: true }));
  const ownLogin = randomBytes(24).toString("hex");
  expect(await runCliAccount(["login", "--preview", LEASE], { home: appHome, secret: async () => ownLogin,
    out: line => { const code = /enter ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1]; if (code) preview.approve(code, "a"); } })).toBe(0);
  const me = preview.people.a.id;
  const main = peer({ home: appHome, lease: LEASE, login: ownLogin, account: me, relay: relay.origin, ask: async (...question) => { githubQuestionText(...question); return true; } });
  onTestFinished(() => main.close());
  const { service, caller } = main;
  type Args = Record<string, never>;
  const commands: Record<string, (args: Args) => unknown> = {
    remote_hosts_feature: args => service.setEnabled(caller, args.enabled!),
    remote_hosts_list: () => service.hosts(caller),
    remote_hosts_connect: args => service.connect(caller, args.hostId!),
    remote_hosts_disconnect: args => service.disconnect(caller, args.hostId!),
    remote_hosts_operate: args => service.operate(caller, args.hostId!, args.operation!, args.destination!, args.params, async (...question) => { githubQuestionText(...question); return true; }),
    remote_hosts_read: args => service.read(caller, args.hostId!, args.operation!, args.destination, args.params!),
    remote_hosts_open_workspace: args => service.openWorkspace(caller, args.hostId!, args.workspaceId!),
    remote_hosts_prompts: args => { const { action, ...chat } = args; return service.devicePrompts(caller, chat as never, action!); },
    remote_hosts_history: args => {
      const { do: kind, ...chat } = args as unknown as { do: string; on: boolean; page: never; names: never };
      return kind === "keep" ? service.keepHistory(caller, chat.on) : kind === "clear" ? service.clearHistory(caller) : kind === "state" ? service.historyState(caller)
        : kind === "list" ? service.savedChats(caller) : kind === "read" ? service.savedHistory(caller, chat as never) : service.saveHistory(caller, chat as never, chat as never, chat.page, chat.names);
    },
    remote_hosts_answer: args => service.answer(caller, args.hostId!, args.answer!, args.response),
    remote_hosts_pending: args => service.pending(caller, args.hostId!),
    remote_hosts_pair: args => service.startPairing(caller, args as never),
    remote_hosts_pair_answer: args => service.answerPairing(caller, args.pairingId!, args.go!),
    remote_hosts_pair_cancel: args => service.cancelPairing(caller, args.pairingId!),
    remote_hosts_pairings: () => service.pairingState(caller),
    remote_hosts_pair_abandon: args => service.abandonPairing(caller, args.alias!),
    remote_hosts_forget: args => service.forget(caller, args.hostId!, args.pairing),
    remote_hosts_resync: args => service.resync(caller, args.hostId!),
    remote_hosts_uncertain: args => service.uncertain(caller, args.hostId!),
    remote_hosts_uncertain_status: args => service.checkStatus(caller, args.hostId!, args.operationId!),
    app_info: () => ({ runtimeMode: "dev", channel: "dev", version: "0.1.0", platform: "darwin", arch: "arm64" }),
    auth_get_access_token: async () => ({ access_token: await main.token() }),
    auth_get_session_user: () => ({ sub: "fixture", accountId: me, sessionId: "s", email: preview.people.a.email, name: "Person A", provider: "workos" }),
  };
  const listener = createHttpServer(), cache = mkdtempSync(join(resolve("node_modules/.cache"), "first-day-"));
  const server = await createServer({ mode: "ui-smoke", cacheDir: cache, logLevel: "error", define: { "import.meta.env.VITE_CONTROL_PLANE_URL": JSON.stringify("https://api.example.test") },
    server: { middlewareMode: true, watch: null, hmr: { server: listener } } });
  listener.on("request", server.middlewares);
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`, browser = await chromium.launch();
  onTestFinished(async () => { await browser.close(); await server.close(); listener.close(); rmSync(cache, { recursive: true, force: true }); });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(12_000);
  const html = await server.transformIndexHtml("/app.html", `<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="${src}/main.tsx"></script></body></html>`);
  await page.route(`${origin}/app.html`, route => route.fulfill({ contentType: "text/html", body: html }));
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
  await page.route("https://api.example.test/**", async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (url.pathname === "/v1/me") return route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify({ user: { id: me, email: preview.people.a.email, displayName: "Person A", staffRole: "developer" },
      organizations: [{ id: preview.organization, slug: "live", name: "Live run", logo: null, role: "owner", isPersonal: false, defaultTeamId: null, workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false, canCreate: false } }], teams: [] }) });
    if (url.pathname.endsWith("/members")) return route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify({ members: (["a", "b"] as const).map(name => ({ id: preview.people[name].id, email: preview.people[name].email, display_name: `Person ${name.toUpperCase()}`, role: name === "a" ? "owner" : "member", created_at: "" })) }) });
    const reply = await fetch(`${preview.url}/preview/p/${LEASE}${url.pathname}`, { method: request.method(), headers: { authorization: request.headers().authorization ?? "", "content-type": "application/json" }, ...(request.postData() && { body: request.postData()! }) });
    return route.fulfill({ status: reply.status, headers: cors, contentType: "application/json", body: await reply.text() });
  });
  await page.exposeFunction("nativeInvoke", async (op: string, args: Args) => {
    if (!commands[op]) return { failed: `${op} is unavailable` };
    try {
      const value = await commands[op](args) ?? null, reply = value as { ok?: boolean; reason?: string; error?: { code: string } } | null;
      if (reply?.ok === false) console.log(`[refused] ${args.operation ?? op}${args.operation === "checkout.read" ? ` ${JSON.stringify(args.params).slice(0, 120)}` : ""}: ${reply.error?.code ?? reply.reason}`);
      return { value };
    } catch (error) { return { failed: String(error) }; }
  });
  let forwarded = 0;
  const forward = setInterval(() => {
    const events = main.events.slice(forwarded);
    forwarded = main.events.length;
    if (events.length) void page.evaluate(events => (globalThis as unknown as { heard?(events: unknown[]): void }).heard?.(events), structuredClone(events) as unknown[]).catch(() => {});
  }, 50);
  onTestFinished(() => clearInterval(forward));
  await page.addInitScript(() => {
    const listeners = new Set<(event: unknown) => void>();
    Object.assign(globalThis, { heard: (events: unknown[]) => { for (const event of events) for (const listener of listeners) listener(event); }, __ZEROS_NATIVE__: {
      on: (name: string, listener: (event: unknown) => void) => { if (name === "remote-hosts") listeners.add(listener); return () => listeners.delete(listener); },
      invoke: async (op: string, args: unknown = {}) => {
        const reply = await (globalThis as unknown as { nativeInvoke(op: string, args: unknown): Promise<{ value?: unknown; failed?: string }> }).nativeInvoke(op, args);
        if (reply.failed) throw new Error(reply.failed);
        return reply.value;
      },
    } });
  });
  await page.goto(`${origin}/app.html`, { timeout: 120_000 });
  await page.getByText("Create a workspace").or(page.getByText("My workspaces")).first().waitFor({ timeout: 60_000 });

  // ── The walk ──
  const found: { step: string; ok: boolean; note?: string }[] = [];
  let shot = 0;
  const step = async (name: string, work: () => Promise<string | void>) => {
    try { found.push({ step: name, ok: true, note: await work() || undefined }); }
    catch (error) { found.push({ step: name, ok: false, note: String(error).split("\n").slice(0, 3).join(" ").slice(0, 300) }); }
    await page.screenshot({ path: join(SHOTS, `${String(++shot).padStart(2, "0")}-${name.replace(/[^a-z]+/gi, "-")}.png`) }).catch(() => {});
    const last = found.at(-1)!;
    console.log(`[walk] ${last.ok ? "ok  " : "GAP "} ${last.step}${last.note ? `: ${last.note}` : ""}`);
  };
  await walk({ page, step, terminal, host, commands, main, preview });
  console.log(`[walk] ${JSON.stringify(found)}`);
  const start = found.findIndex(item => item.step === "return to the workspace");
  const actions = found.slice(start, found.findIndex(item => item.step === "cut the connection during a create"));
  expect(actions).toHaveLength(8);
  expect(actions.filter(item => !item.ok).map(item => item.step)).toEqual([]);
}, 15 * 60_000);

interface Day {
  page: Page; step(name: string, work: () => Promise<string | void>): Promise<void>;
  terminal(args: string[], answers?: [string, string][]): { exit: Promise<number>; text(): string; type(line: string): void };
  host: Awaited<ReturnType<typeof installedDirectHost>>; commands: Record<string, (args: never) => unknown>;
  main: ReturnType<typeof peer>; preview: Awaited<ReturnType<typeof livePreview>>;
}
/** What the scripted agent wrote into README.md, there and nowhere on this Mac. */
const EDIT = randomUUID();
const CONTENT = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/;
async function walk({ page, step, terminal, host, commands, main, preview }: Day) {
  const settings = () => page.getByRole("button", { name: "Settings", exact: true }).last().click();
  await step("switch it on", async () => {
    await settings();
    await page.getByText("Internal", { exact: true }).first().click();
    await page.getByRole("switch", { name: "Remote workspaces" }).click();
  });
  await step("open Machines", async () => { await page.getByText("Machines", { exact: true }).first().click(); await page.getByRole("button", { name: "Add machine" }).waitFor(); });
  await step("add the machine", async () => {
    const invite = terminal(["host", "invite", ...host.profileArgs]);
    await expect.poll(() => invite.text().split(/\r?\n/).find(line => line.startsWith("{")), { timeout: 20_000 }).toBeTruthy();
    await page.getByRole("button", { name: "Add machine" }).click();
    await page.getByRole("dialog").getByRole("textbox").fill(invite.text().split(/\r?\n/).find(line => line.startsWith("{"))!);
    await page.getByRole("dialog").getByRole("button", { name: /continue|next|add/i }).last().click();
    await page.getByText("It asks for the code before this Mac gets access.").waitFor({ timeout: 30_000 });
    const code = (await page.getByRole("dialog").locator(".font-mono").innerText()).replace(/\s/g, "");
    await expect.poll(() => invite.text().includes("Type the code"), { timeout: 20_000 }).toBe(true);
    invite.type(code);
    await expect.poll(() => invite.text(), { timeout: 20_000 }).toContain("Device approved.");
    if (invite.text().includes("Allow a full terminal?")) invite.type("");
    await page.getByRole("dialog").waitFor({ state: "hidden", timeout: 30_000 });
    return "Device approved.";
  });
  const sidebar = () => page.getByRole("region", { name: /^Workspaces/ }).innerText().then(text => text.replace(/\s*\n\s*/g, " | "));
  const machines = () => page.getByRole("region", { name: "Machines" }).or(page.locator("section[aria-label=Machines]")).first();
  const conversation = () => page.locator("[data-checkpoint-id]"), panel = (type: string) => page.locator(`[data-workbench-frame=${type}]`);
  const row = () => page.getByRole("button", { name: /^Open workspace .*, studio/i }).or(page.getByRole("button", { name: /^Open workspace .*, / })).first();
  await step("it is connected once added", async () => { await machines().getByText("Online", { exact: true }).waitFor({ timeout: 6_000 }); });
  await step("connect it", async () => {
    if (await machines().getByText("Online", { exact: true }).isVisible()) return "already";
    await page.getByRole("button", { name: /^More actions for/ }).click();
    await page.getByRole("menuitem", { name: "Connect", exact: true }).click();
    await machines().getByText("Online", { exact: true }).waitFor({ timeout: 20_000 });
  });
  const { hosts } = await commands.remote_hosts_list!({} as never) as { hosts: { hostId: string }[] };
  const hostId = hosts[0]?.hostId ?? "";
  const box = () => page.getByRole("textbox", { name: "Message" });
  await step("choose the organization", async () => {
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await page.getByRole("button", { name: /Person A|Account|Switch|organization/i }).first().click();
    await page.getByText("Live run", { exact: true }).first().click();
  });
  await step("choose it under Run on", async () => {
    await page.getByRole("button", { name: /^(Create|New workspace|Create workspace)/ }).first().click();
    await page.getByRole("button", { name: "Run on" }).click();
    await page.getByRole("menuitem").last().click();
    await page.locator("[data-remote-create]").waitFor();
    await page.getByRole("button", { name: "Agent", exact: true }).getByText("OpenCode").last().waitFor();
    return (await page.locator("[data-remote-create]").innerText()).replace(/\s*\n\s*/g, " | ");
  });
  await step("write the first message and create", async () => {
    await page.getByRole("textbox", { name: "Prompt" }).fill(promptFor("allow"));
    await page.locator("[data-remote-create]").getByRole("button", { name: "Create", exact: true }).click();
    await page.locator("[data-permission-card]").waitFor({ timeout: 60_000 });
    return sidebar();
  });
  const { rows } = await page.evaluate(`(async () => {
    const { activeRemoteHostBridge } = await import("${src}/platform/bridge/remote-host-bridge.ts");
    return { rows: activeRemoteHostBridge().rows.view().map(row => row.workspaceId) };
  })()`) as { rows: string[] };
  await step("make exactly one workspace", async () => { if (rows.length !== 1) throw new Error(`${rows.length} workspaces`); });
  const workspaceId = rows[0] ?? "";
  await step("answer the approval", async () => {
    await page.locator("[data-permission-card]").getByRole("button", { name: /Approve once/ }).click();
    await page.locator("[data-permission-card]").waitFor({ state: "hidden" });
    await conversation().getByText("Finished").first().waitFor({ timeout: 40_000 });
  });
  await step("send a message", async () => {
    await box().fill("And once more");
    await page.getByRole("button", { name: /^(Send|Queue)/ }).last().click();
    await conversation().getByText("And once more", { exact: true }).waitFor({ timeout: 20_000 });
  });
  await step("see the diff", async () => {
    await page.getByText("Changes", { exact: true }).first().click();
    await panel("changes").getByText("README.md", { exact: true }).first().waitFor({ timeout: 10_000 });
    await panel("changes").getByText(CONTENT).first().waitFor({ timeout: 10_000 });
  });
  await step("open a terminal", async () => {
    // The tools' own "+", beside Files, Changes and Agents.
    const plus = page.getByRole("button", { name: /tab|tool/i }).filter({ has: page.locator("svg.lucide-plus") }).last();
    await plus.click({ timeout: 5_000 });
    const choices = (await page.getByRole("menuitem").or(page.getByRole("option")).allInnerTexts()).join(", ").replace(/\n/g, " ");
    const terminal = page.getByRole("menuitem", { name: /Terminal/ }).or(page.getByRole("option", { name: /Terminal/ })).first();
    try { await terminal.click({ timeout: 4_000 }); } catch { await page.keyboard.press("Escape"); throw new Error(`Offered: ${choices || "nothing"}`); }
    await page.locator(".xterm").first().waitFor({ timeout: 10_000 });
    await page.keyboard.type("cat README.md");
    await page.keyboard.press("Enter");
    await page.locator(".xterm-rows").getByText(CONTENT).first().waitFor({ timeout: 10_000 });
  });
  await step("share it", async () => {
    await row().click({ button: "right" });
    await page.getByRole("menuitem", { name: "Share…" }).click();
    await page.getByRole("radio", { name: "Chosen people" }).click();
    await page.getByRole("dialog").getByText("Person B").click();
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden", timeout: 6_000 }).catch(async error => { await page.screenshot({ path: join(SHOTS, "share-refused.png") }); await page.getByRole("button", { name: "Cancel" }).click(); throw error; });
    const access = await commands.remote_hosts_read!({ hostId, operation: "workspace.access", destination: { kind: "workspace", hostId, workspaceId }, params: {} } as never) as { result?: { sharing: { visibility: string; sharedWith: { accountId: string }[] } } };
    if (access.result?.sharing.sharedWith[0]?.accountId !== preview.people.b.id) throw new Error("Not shared");
  });
  await step("see who may use the computer", async () => {
    await settings();
    await page.getByText("Machines", { exact: true }).first().click();
    await page.getByRole("button", { name: /online/i }).first().click();
    await page.getByText("Works offline for").waitFor({ timeout: 10_000 });
    return (await page.locator("main, body").first().innerText()).split("Personal").pop()!.slice(0, 200).replace(/\n/g, " | ");
  });
  await step("trust the other person", async () => {
    await page.getByRole("button", { name: /^Access for Person B/ }).click();
    await page.getByRole("menuitemradio", { name: "Trusted", exact: true }).click();
    await page.getByRole("button", { name: /^Access for Person B.*: Trusted$/ }).waitFor({ timeout: 10_000 });
  });
  await step("disconnect", async () => {
    await page.getByText("Machines", { exact: true }).first().click();
    await page.getByRole("button", { name: "Add machine" }).waitFor();
    await page.getByRole("button", { name: /^More actions for/ }).click();
    await page.getByRole("menuitem", { name: "Disconnect" }).click();
    await machines().getByText("Offline", { exact: true }).waitFor({ timeout: 10_000 });
  });
  await step("reopen the app, and find the workspace again", async () => {
    await page.reload({ timeout: 60_000 });
    await page.waitForTimeout(6000);
    const back = page.getByRole("button", { name: "Back", exact: true });
    if (await back.isVisible()) await back.click();
    await page.getByText("My workspaces").first().waitFor({ timeout: 10_000 });
    const shown = await sidebar();
    if (!shown.includes("zeros/w-1") && !shown.includes("First")) throw new Error(`Its row is gone: ${shown}`);
    return shown;
  });
  await step("connect again from Machines", async () => {
    await settings();
    await page.getByText("Machines", { exact: true }).first().click();
    await page.getByRole("button", { name: /^More actions for/ }).click();
    await page.getByRole("menuitem", { name: "Connect", exact: true }).click();
    await machines().getByText("Online", { exact: true }).waitFor({ timeout: 20_000 });
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const tab = (name: string) => page.getByText(name, { exact: true }).first().click();
  const read = async (operation: string, params: object) => {
    const result = await commands.remote_hosts_read!({ hostId, operation, destination: { kind: "workspace", hostId, workspaceId }, params } as never) as
      { ok: boolean; result?: { text?: string; actions?: { latest?: { state: string } }[]; commits?: { subject: string }[] } };
    if (!result.ok) throw Error("The host refused the check.");
    return result.result;
  };
  await step("return to the workspace", async () => {
    await button("Back").click();
    await row().click();
    await tab("Changes");
  });
  await step("commit with the agent", async () => {
    await button("Commit").click();
    await page.getByText("Commit all changes.", { exact: true }).first().waitFor();
    await page.locator("[data-permission-card]").getByRole("button", { name: /Approve once/ }).click({ timeout: 30_000 });
    await expect.poll(async () => (await read("git.log", { limit: 1 }))?.commits?.[0]?.subject, { timeout: 20_000, interval: 800 }).toBe("Walk");
  });
  await step("push up to the preview GitHub refusal", async () => {
    const requests = () => preview.asked.filter(request => request.path === "/v1/remote-hosts/github-access").length;
    const before = requests();
    await button("Push").click();
    await page.getByText(/Zeros could not check your GitHub access/).first().waitFor();
    expect(requests()).toBe(before + 1);
  });
  const contents = async () => (await read("checkout.read", { path: "README.md" }))?.text;
  await step("edit and save a tracked file", async () => {
    await tab("Files");
    await page.locator('[data-item-path="README.md"]:visible').first().click();
    await button("Show code").click();
    const editor = page.locator(".cm-content[contenteditable=true]:visible").last();
    await editor.click();
    await editor.press("ControlOrMeta+a");
    await page.keyboard.insertText("Saved in the editor");
    await editor.press("ControlOrMeta+s");
    await expect.poll(contents, { timeout: 8000, interval: 500 }).toBe("Saved in the editor");
  });
  await step("discard the edit", async () => {
    await tab("Changes");
    await panel("changes").getByText("Saved in the editor", { exact: true }).first().waitFor();
    const file = page.locator('[data-change-file="README.md"]').first();
    await file.hover();
    await file.locator('[title="Discard"],[aria-label="Discard"]').first().click();
    await page.getByRole("dialog").getByRole("button", { name: /^Discard/ }).click();
    await expect.poll(contents, { timeout: 8000, interval: 500 }).toBe(EDIT);
  });
  await step("allow this device a full terminal on the host", async () => {
    const { grants } = JSON.parse(host.cli("host", "devices", "--json"));
    expect(grants).toHaveLength(1);
    const permit = terminal(["host", "grants", "full-terminal", "allow", grants[0].controllerId, ...host.profileArgs],
      [["Type yes to allow a full terminal", "yes"]]);
    expect(await permit.exit).toBe(0);
  });
  await step("start and stop setup", async () => {
    await tab("Setup");
    await button("Run setup").click();
    await button("Stop setup").click();
    await button("Rerun setup").waitFor();
  });
  await step("start and stop run", async () => {
    await page.getByRole("button", { name: /tab|tool/i }).filter({ has: page.locator("svg.lucide-plus") }).last().click();
    await page.getByLabel("Environment", { exact: true }).hover();
    await page.getByRole("menuitem", { name: "Run", exact: true }).click();
    await button("Start Run").click();
    await page.getByText("Run output", { exact: false }).first().waitFor();
    await page.getByRole("button", { name: /^Stop Run/ }).first().click();
    await expect.poll(async () => (await read("workspace.runInfo", {}))?.actions?.[0]?.latest?.state, { timeout: 8000, interval: 500 }).toBe("stopped");
  });
  await settings();
  await createWithTrouble({ page, step, commands, settings });
  void main;

  // ── 410: what a person sees first in its workspace ──
  const readCommand = commands.remote_hosts_read!, files: string[] = [];
  commands.remote_hosts_read = ((args: { operation: string; params: { path?: string } }) => {
    if (args.operation === "checkout.read") files.push(args.params.path ?? "");
    return readCommand(args as never);
  }) as typeof readCommand;
  // The chat before this one stays in the page, hidden.
  const inView = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true }).first();
  const first = () => page.getByRole("button", { name: /^Open workspace zeros\/w-1, / }).first();
  const answered = async () => {
    await inView("Finished").waitFor({ timeout: 40_000 });
    const [question, answer] = [await inView(promptFor("allow")).boundingBox(), await inView("Finished").boundingBox()];
    if (!question || !answer || question.y >= answer.y) throw new Error(`The answer is at ${answer?.y}, its question at ${question?.y}`);
  };
  await step("open its workspace again, and read the question above its answer", async () => {
    const back = page.getByRole("button", { name: "Back", exact: true });
    if (await back.isVisible()) await back.click();
    await first().click();
    await answered();
  });
  await step("see its name and its computer in the tab and the header", async () => {
    const tab = page.getByRole("tab", { selected: true }).filter({ has: page.getByRole("button", { name: /^Close / }) }).first(), name = await tab.innerText();
    if (/[0-9a-f]{8}-[0-9a-f]{4}/.test(name)) throw new Error(`The tab says ${name}`);
    await tab.getByRole("img", { name: "Another computer" }).waitFor({ timeout: 5_000 });
    await page.locator("[data-workspace-header] [data-workspace-placement=remote]").waitFor({ timeout: 5_000 });
    return name;
  });
  await step("see no merge target nobody named, and ask for no icon that isn't there", async () => {
    await page.getByText("Changes", { exact: true }).first().click();
    await page.getByText("README.md").first().waitFor({ timeout: 10_000 });
    if (await page.getByText("origin/", { exact: true }).count()) throw new Error("It says origin/");
    const missing = files.filter(path => path !== "README.md");
    if (missing.length) throw new Error(`Asked for ${missing.length} files: ${missing.slice(0, 3).join(", ")}`);
  });
  await step("start another chat with New chat, choose its agent and get an answer", async () => {
    await page.keyboard.press("Meta+t");
    const agent = page.getByRole("button", { name: /^Agent: / });
    await agent.waitFor({ timeout: 10_000 });
    await agent.click();
    const offered = await page.getByRole("menuitemradio").allInnerTexts();
    await page.keyboard.press("Escape");
    await box().fill(promptFor("allow"));
    await box().press("Enter");
    const card = page.locator("[data-permission-card]");
    await card.waitFor({ timeout: 60_000 });
    await card.getByRole("button", { name: /Approve once/ }).click();
    await answered();
    return `Offered: ${offered.join(", ")}`;
  });
  await step("save chats for offline reading, and read one after a restart", async () => {
    await settings();
    await page.getByText("Machines", { exact: true }).first().click();
    await page.getByRole("switch", { name: "Save chats for offline reading" }).click();
    await page.getByRole("switch", { name: "Save chats for offline reading", checked: true }).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: /online/i }).first().click();
    await page.getByRole("switch", { name: "Offline chats" }).click();
    await page.getByRole("switch", { name: "Offline chats", checked: true }).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await first().click();
    await answered();
    await settings();
    await page.getByText("Machines", { exact: true }).first().click();
    await page.getByText("Saved chats", { exact: true }).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: /^More actions for/ }).click();
    await page.getByRole("menuitem", { name: "Disconnect", exact: true }).click();
    await inView("Offline").waitFor({ timeout: 10_000 });
    await page.reload({ timeout: 60_000 });
    await page.getByRole("button", { name: "Back", exact: true }).click({ timeout: 20_000 });
    await first().click({ timeout: 20_000 });
    await answered();
  });
}

/** Create, when the connection ends right after the request left and before its answer. */
async function createWithTrouble({ page, step, commands, settings }: Pick<Day, "page" | "step" | "commands"> & { settings(): Promise<void> }) {
  const create = page.locator("[data-remote-create]"), prompt = page.getByRole("textbox", { name: "Prompt" });
  const state = page.getByRole("region", { name: "Machines" }).or(page.locator("section[aria-label=Machines]")).first();
  const machine = async (action: "Connect" | "Disconnect", then: string) => {
    await settings();
    await page.getByText("Machines", { exact: true }).first().click();
    await page.getByRole("button", { name: /^More actions for/ }).click();
    await page.getByRole("menuitem", { name: action, exact: true }).click();
    await state.getByText(then, { exact: true }).waitFor({ timeout: 20_000 });
    await page.getByRole("button", { name: "Back", exact: true }).click();
  };
  const openCreate = async () => { if (!await create.or(prompt).first().isVisible()) await page.getByRole("button", { name: /^(Create|New workspace|Create workspace)/ }).first().click(); };
  const workspaces = async () => {
    const { hosts } = await commands.remote_hosts_list!({} as never) as { hosts: { hostId: string }[] }, hostId = hosts[0]!.hostId;
    const reply = await commands.remote_hosts_read!({ hostId, operation: "workspace.list", params: {} } as never) as { result?: { workspaces: unknown[] } };
    if (!reply.result) throw new Error(`No list: ${JSON.stringify(reply).slice(0, 200)}`);
    return reply.result.workspaces.length;
  };
  let before = 0, asked = 0;
  await step("cut the connection during a create", async () => {
    await page.getByRole("button", { name: "Back", exact: true }).click();
    before = await workspaces();
    await openCreate();
    await page.getByRole("button", { name: "Run on" }).click();
    await page.getByRole("menuitem").last().click();
    await create.getByRole("button", { name: "Agent", exact: true }).getByText("OpenCode").last().waitFor();
    await page.evaluate('document.documentElement.dataset.theme = "light"');
    await prompt.fill("Kept through a lost answer");
    await page.screenshot({ path: join(SHOTS, "create-light.png") });
    const operate = commands.remote_hosts_operate!;
    commands.remote_hosts_operate = async args => {
      const { operation, hostId } = args as { operation: string; hostId: string };
      if (operation !== "workspace.create") return operate(args);
      asked++;
      const reply = operate(args);
      if (asked === 1) setTimeout(() => void commands.remote_hosts_disconnect!({ hostId } as never), 20);
      return reply;
    };
    await create.getByRole("button", { name: "Create", exact: true }).click();
    await create.getByText(/^Waiting for .* It may have made the workspace\.$/).waitFor({ timeout: 20_000 });
    if (await prompt.inputValue() !== "Kept through a lost answer") throw new Error("The text is gone");
  });
  await step("see that an offline computer can't be chosen", async () => {
    await page.getByRole("button", { name: "Run on" }).click();
    const item = page.getByRole("menuitem").last(), disabled = await item.getAttribute("aria-disabled"), text = await item.innerText();
    await page.screenshot({ path: join(SHOTS, "run-on-offline.png") });
    await page.keyboard.press("Escape");
    if (disabled !== "true") throw new Error(`It can be chosen: ${text}`);
    return text.replace(/\s*\n\s*/g, " | ");
  });
  await step("connect again, and have the one workspace with its message", async () => {
    await machine("Connect", "Online");
    // Done before Create is back on screen, the app offers to open it. Done after, it opens it.
    const open = page.getByRole("button", { name: "Open", exact: true });
    await expect.poll(async () => await open.isVisible() || !await create.isVisible(), { timeout: 20_000 }).toBe(true);
    if (await create.isVisible()) await open.click();
    await create.waitFor({ state: "hidden" });
    await page.locator("[data-checkpoint-id]").getByText("Kept through a lost answer", { exact: true }).waitFor({ timeout: 20_000 });
    const made = await workspaces() - before;
    if (made !== 1) throw new Error(`${made} workspaces made, asked ${asked} times`);
    return `asked ${asked} times`;
  });
}
