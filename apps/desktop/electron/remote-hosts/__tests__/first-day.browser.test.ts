// A new person's first day with another computer, by clicks in the app's real
// window and commands at the other computer's terminal. The window runs in a
// browser over main's own service; the host, its CLI, managed OpenCode, the
// local Relay and Zeros' computer routes are real. Only the sign-in is imitated.
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Page } from "@playwright/test";
import { spawn } from "node-pty";
import { expect, it, onTestFinished } from "vitest";
import { runCliAccount } from "../../../src/cli-account";
import { githubQuestionText } from "../../../shared/remote-github-confirmation";
import { appWindow } from "./fixtures/app-window";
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
  const model = await installOpenCode(host, { archive: process.env.ZEROS_TEST_OPENCODE_ARCHIVE! });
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
  for (const who of ["a", "b"] as const) await command(["host", "people", "set", preview.people[who].id, "--project", `${project}=${everything}`, ...(who === "a" ? ["--trusted"] : []), ...at], [signIn]);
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
  const { page, commands } = await appWindow({ main, preview, lease: LEASE });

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
}, 15 * 60_000);

interface Day {
  page: Page; step(name: string, work: () => Promise<string | void>): Promise<void>;
  terminal(args: string[], answers?: [string, string][]): { exit: Promise<number>; text(): string; type(line: string): void };
  host: Awaited<ReturnType<typeof installedDirectHost>>; commands: Record<string, (args: never) => unknown>;
  main: ReturnType<typeof peer>; preview: Awaited<ReturnType<typeof livePreview>>;
}
/** What the scripted agent wrote into README.md, there and nowhere on this Mac. */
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
  await step("commit there", async () => { await page.getByRole("button", { name: /^Commit/ }).first().click({ timeout: 5_000 }); });
  await step("push from there", async () => { await page.getByRole("button", { name: /^Push/ }).first().click({ timeout: 5_000 }); });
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
  await createWithTrouble({ page, step, commands, settings });
  void main;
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
