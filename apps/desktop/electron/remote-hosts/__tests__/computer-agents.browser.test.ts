// A person's own new computer, before any workspace exists there: signing its
// agents in and turning one off, by clicks in the app's window and commands at
// that computer's terminal. The host, its CLI, the local Relay and Zeros'
// computer routes are real. The two agents are scripts that answer as Claude
// Code's and Codex's own sign-in do, and nothing reaches their makers. OpenCode
// is really downloaded, which needs no account.
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { spawn } from "node-pty";
import { expect, it, onTestFinished } from "vitest";
import { runCliAccount } from "../../../src/cli-account";
import { appWindow } from "./fixtures/app-window";
import { livePreview } from "./fixtures/live-preview";
import { installedDirectHost } from "./installed-direct-host";
import { peer } from "./live-shared-peer";
import { machineRow } from "./machine-clicks";
import { localRelay } from "./recovery-fixture";

const LEASE = "zd-1/0123456789ab", PRELOAD = join(__dirname, "fixtures/preview-fetch.mjs"), DATABASE = process.env.TEST_DATABASE_URL, SHOTS = resolve(".context/tmp/computer-agents");

const claude = (code: string) => String.raw`const fs = require("node:fs"), path = require("node:path"), file = path.join(process.env.HOME, ".claude-signed-in"), args = process.argv.slice(2).join(" ");
if (args === "--version") console.log("2.1.353 (Claude Code)");
else if (args.startsWith("auth status")) { const loggedIn = fs.existsSync(file); console.log(JSON.stringify({ loggedIn })); process.exitCode = loggedIn ? 0 : 1; }
else if (args.startsWith("auth login")) {
  process.stdout.write("Browser didn't open? Use the link below to sign in:\r\n\r\nhttps://claude.example.invalid/oauth\r\n\r\nPaste code here if prompted > ");
  process.stdin.setEncoding("utf8").on("data", text => { if (text.trim() !== "${code}") process.exit(1); fs.writeFileSync(file, ""); console.log("\r\nLogin successful."); process.exit(0); });
} else process.exitCode = 1;
`;
const codex = String.raw`const fs = require("node:fs"), path = require("node:path"), at = name => path.join(process.env.HOME, name), args = process.argv.slice(2).join(" ");
const send = message => process.stdout.write(JSON.stringify(message) + "\n"), loginId = "11111111-2222-4333-8444-555555555555";
if (args === "--version") console.log("codex-cli 0.179.0");
else if (args === "login status") { const on = fs.existsSync(at(".codex-signed-in")); console.error(on ? "Logged in using ChatGPT" : "Not logged in"); process.exitCode = on ? 0 : 1; }
else if (args.startsWith("app-server")) require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") send({ id, result: {} });
  if (method === "account/login/cancel") { send({ id, result: { status: "canceled" } }); fs.writeFileSync(at("codex-cancelled"), ""); }
  if (method !== "account/login/start") return;
  send({ id, result: { type: "chatgptDeviceCode", loginId, verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-1234" } });
  setInterval(() => {
    if (!fs.existsSync(at("codex-approve"))) return;
    fs.rmSync(at("codex-approve"));
    fs.writeFileSync(at(".codex-signed-in"), "");
    send({ method: "account/login/completed", params: { loginId, success: true, error: null } });
  }, 50);
});
else process.exitCode = 1;
`;

it.runIf(process.env.ZEROS_TEST_WALK === "1" && !!DATABASE)("signs in the agents of a new computer that has no workspace", async () => {
  rmSync(SHOTS, { recursive: true, force: true });
  mkdirSync(SHOTS, { recursive: true });
  const relay = await localRelay({ minutes: 10 }), preview = await livePreview(relay.issuer, LEASE, DATABASE!);
  onTestFinished(() => preview.close());
  process.env.ZEROS_JOURNEY_PREVIEW = preview.url;
  await import(PRELOAD);

  // ── At the other computer ──
  const downloads = mkdtempSync(join(realpathSync("/tmp"), "zdownloads-")), goOn = join(downloads, "go-on");
  onTestFinished(() => rmSync(downloads, { recursive: true, force: true }));
  const host = await installedDirectHost({ env: { NODE_OPTIONS: `--import=${PRELOAD}`, ZEROS_JOURNEY_PREVIEW: preview.url, ZEROS_JOURNEY_HOLD: goOn } });
  onTestFinished(() => host.cleanup());
  const login = randomBytes(24).toString("hex"), typed = randomBytes(12).toString("hex"), bin = join(host.folder, ".local", "bin"), at = (name: string) => join(host.folder, name);
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  chmodSync(host.folder, 0o700);
  for (const [name, script] of [["claude", claude(typed)], ["codex", codex]] as const) {
    const file = join(host.staging, `${name}.cjs`);
    writeFileSync(file, script, { mode: 0o600 });
    writeFileSync(join(bin, name), `#!/bin/sh\nexec '${process.execPath}' '${file}' "$@"\n`, { mode: 0o700 });
  }
  const open = new Set<ReturnType<typeof spawn>>();
  onTestFinished(() => { for (const child of open) child.kill(); });
  const terminal = (args: string[], answers: [string, string][] = []) => {
    const child = spawn(host.node, ["--no-global-search-paths", host.script, ...args], { cwd: host.folder, env: host.env, cols: 4000 });
    open.add(child);
    let log = "", read = 0;
    child.onData(chunk => {
      log += chunk;
      const next = answers[0] ? log.indexOf(answers[0][0], read) : -1;
      if (next < 0) return;
      read = next + answers[0]![0].length;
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
  const remote = ["--preview", LEASE, ...host.profileArgs], unlock: [string, string] = ["Host unlock phrase", host.phrase], signIn: [string, string] = ["CLI unlock phrase", login];
  const asked = terminal(["login", "--preview", LEASE], [["Choose a CLI unlock phrase", login], ["Confirm the phrase", login]]);
  await expect.poll(() => /enter ([A-Z]{4}-[A-Z]{4})/.exec(asked.text())?.[1], { timeout: 20_000 }).toBeTruthy();
  preview.approve(/enter ([A-Z]{4}-[A-Z]{4})/.exec(asked.text())![1]!, "a");
  expect(await asked.exit).toBe(0);
  host.cli("host", "stop");
  await host.host.exit;
  await command(["host", "enroll", "--personal", "--name", "studio", ...remote], [unlock, signIn]);
  const serving = terminal(["host", "start", "--relay", relay.origin, ...remote], [unlock, signIn]);
  await expect.poll(() => serving.text(), { timeout: 40_000 }).toContain("is online through Relay");

  // ── The app's window ──
  const home = mkdtempSync(join(realpathSync("/tmp"), "zagents-")), own = randomBytes(24).toString("hex");
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  expect(await runCliAccount(["login", "--preview", LEASE], { home, secret: async () => own,
    out: line => { const code = /enter ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1]; if (code) preview.approve(code, "a"); } })).toBe(0);
  const main = peer({ home, lease: LEASE, login: own, account: preview.people.a.id, relay: relay.origin, ask: async () => false });
  onTestFinished(() => main.close());
  const { page, commands, operated } = await appWindow({ main, preview, lease: LEASE, personal: randomUUID() });
  let shot = 0;
  const picture = async (name: string) => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(150);
      await page.screenshot({ path: join(SHOTS, `${String(++shot).padStart(2, "0")}-${name}-${colorScheme}.png`) });
    }
  };
  const step = async (name: string, work: () => Promise<unknown>) => {
    try { await work(); console.log(`[agents] ok   ${name}`); }
    catch (error) { await page.screenshot({ path: join(SHOTS, "failed.png") }).catch(() => {}); throw new Error(`${name}: ${String(error).slice(0, 600)}`, { cause: error }); }
  };
  const machines = async () => { await page.getByText("Machines", { exact: true }).first().click(); await page.getByRole("button", { name: "Add machine" }).waitFor(); };
  const group = () => page.locator("section").filter({ has: page.getByRole("heading", { name: "Agents", exact: true }) }), button = (name: string) => group().getByRole("button", { name, exact: true });
  const dialog = () => page.getByRole("dialog");
  /** The drawer, while a sign-in stands in it. */
  const signingIn = () => dialog().filter({ has: page.getByRole("heading", { name: /^Sign in to / }) });
  const says = (agent: string, line: string) => group().getByText(agent, { exact: true }).locator("xpath=following-sibling::*").getByText(line, { exact: true }).waitFor({ timeout: 15_000 });
  const choose = async (agent: string, item: string) => { await button(`More actions for ${agent}`).click(); await page.getByRole("menuitem", { name: item, exact: true }).click(); };

  await step("open Machines", async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).last().click();
    await page.getByText("Appearance", { exact: true }).first().click();
    await page.getByRole("radio", { name: "System" }).or(page.getByRole("button", { name: "System", exact: true })).first().click();
    await machines();
  });
  await step("add the computer, which has no workspace yet", async () => {
    const invite = terminal(["host", "invite", ...host.profileArgs], [["Which repositories?", "web"], ["What may this device do?", "read, edit, create-workspace, run-agent, terminal"]]);
    await expect.poll(() => invite.text().split(/\r?\n/).find(line => line.startsWith("{")), { timeout: 20_000 }).toBeTruthy();
    await page.getByRole("button", { name: "Add machine" }).click();
    await dialog().getByRole("textbox").fill(invite.text().split(/\r?\n/).find(line => line.startsWith("{"))!);
    await dialog().getByRole("button", { name: "Continue" }).click();
    await page.getByText("It asks for the code before this Mac gets access.").waitFor({ timeout: 30_000 });
    const code = (await dialog().locator(".font-mono").innerText()).replace(/\s/g, "");
    await expect.poll(() => invite.text().includes("Type the code"), { timeout: 20_000 }).toBe(true);
    invite.type(code);
    await expect.poll(() => invite.text(), { timeout: 20_000 }).toContain("Device approved.");
    if (invite.text().includes("Allow a full terminal?")) invite.type("");
    await dialog().waitFor({ state: "hidden", timeout: 30_000 });
    await machineRow(page, "Online").waitFor({ timeout: 20_000 });
  });
  await step("take its only repository away, so this Mac may use none there", async () => {
    host.cli("host", "repositories", "retire", "web");
    await expect.poll(async () => (await commands.remote_hosts_list!({} as never) as { hosts: { connected: boolean; grant: { repositories: object } }[] }).hosts
      .map(({ connected, grant }) => connected && Object.keys(grant.repositories).length), { timeout: 30_000 }).toEqual([0]);
  });
  await step("open its drawer, and see which agents it has", async () => {
    await machineRow(page, "Online").click();
    await says("Claude", "Not signed in");
    await says("Codex", "Not signed in");
    await button("Install: OpenCode").waitFor({ timeout: 15_000 });
    await picture("signed-out");
  });
  await step("see which Zeros it has, and that one started by hand is updated there", async () => {
    const zeros = page.getByRole("region", { name: "Machine", exact: true });
    await zeros.getByText("Build 1", { exact: true }).waitFor({ timeout: 15_000 });
    // As the computer's own look at its feed leaves it.
    writeFileSync(join(dirname(host.script), "update-feed"), JSON.stringify({ version: 2, at: Date.now(), name: "0.4.2" }), { mode: 0o600 });
    // The drawer keeps what it read a moment ago, so come back until it has asked again.
    await expect.poll(async () => {
      await machines();
      await machineRow(page, "Online").click();
      return zeros.textContent();
    }, { timeout: 20_000, interval: 500 }).toContain("Build 1 · 0.4.2 available");
    expect(await zeros.getByRole("button", { name: "Update: Zeros" }).getAttribute("aria-disabled")).toBe("true");
    await picture("zeros");
  });
  await step("sign Claude in with a code typed in its terminal", async () => {
    await button("Sign in: Claude").click();
    await signingIn().getByText(/^Sign in to Claude on /).waitFor();
    await signingIn().getByText("Paste code here if prompted >").waitFor({ timeout: 20_000 });
    await picture("claude-sign-in");
    await page.keyboard.type(typed);
    await page.keyboard.press("Enter");
    await page.getByText(/^Signed in to Claude on /).waitFor({ timeout: 20_000 });
    await signingIn().waitFor({ state: "hidden" });
    await says("Claude", "Signed in");
    expect(existsSync(at(".claude-signed-in"))).toBe(true);
  });
  await step("start Codex's sign-in and cancel it, there too", async () => {
    await button("Sign in: Codex").click();
    await signingIn().getByText("ABCD-1234", { exact: true }).waitFor({ timeout: 20_000 });
    await picture("codex-sign-in");
    await signingIn().getByRole("button", { name: "Cancel" }).click();
    await signingIn().waitFor({ state: "hidden" });
    await expect.poll(() => existsSync(at("codex-cancelled")), { timeout: 10_000 }).toBe(true);
    await says("Codex", "Not signed in");
  });
  await step("sign Codex in with a code", async () => {
    await button("Sign in: Codex").click();
    await signingIn().getByText("ABCD-1234", { exact: true }).waitFor({ timeout: 20_000 });
    writeFileSync(at("codex-approve"), "");
    await page.getByText(/^Signed in to Codex on /).waitFor({ timeout: 20_000 });
    await says("Codex", "Signed in");
  });
  await step("turn Codex off, and find it off at the computer", async () => {
    await choose("Codex", "Don’t allow here");
    await says("Codex", "Not allowed here");
    expect(JSON.parse(readFileSync(at(".zeros-host/agent-rules.json"), "utf8"))).toEqual({ version: 1, forbidden: ["codex"] });
    await picture("four-states");
  });
  await step("see it allowed again after the computer's own command", async () => {
    await command(["agents", "allow", "codex"]);
    await page.getByText("Machines", { exact: true }).first().click();
    await machineRow(page, "Online").click();
    await says("Codex", "Signed in");
  });
  await step("install OpenCode from its maker, once cancelled and once to the end", async () => {
    await button("Install: OpenCode").click();
    await group().getByText(/^Installing… \d+%$/).waitFor({ timeout: 30_000 });
    await button("Cancel: OpenCode").click();
    await button("Install: OpenCode").waitFor({ timeout: 20_000 });
    expect(readdirSync(at(".zeros-host/agent-runtimes/opencode/2.4.4"))).toEqual([]);
    await button("Install: OpenCode").click();
    await group().getByText(/^Installing… \d+%$/).waitFor({ timeout: 30_000 });
    await picture("installing");
    writeFileSync(goOn, "");
    // Its sign-in follows by itself.
    await signingIn().getByText(/^Sign in to OpenCode on /).waitFor({ timeout: 90_000 });
    await signingIn().getByRole("button", { name: "Back" }).click();
    await signingIn().waitFor({ state: "hidden" });
    await says("OpenCode", "Not signed in");
    await picture("installed");
  });
  await step("keep what it knew while the computer is off, and change nothing", async () => {
    host.cli("host", "stop");
    await serving.exit;
    await button("More actions for Claude").click();
    await expect.poll(() => page.getByRole("menuitem", { name: "Sign in again" }).getAttribute("aria-disabled"), { timeout: 40_000 }).toBe("true");
    await page.keyboard.press("Escape");
    await says("Claude", "Signed in");
    await picture("offline");
  });
  await step("say it is offline when it was never read", async () => {
    await page.reload({ timeout: 60_000 });
    await machines();
    await machineRow(page, "Offline").click();
    await group().getByText("Offline. Connect to see its agents.", { exact: true }).waitFor({ timeout: 15_000 });
    await picture("never-read");
  });
  expect(operated.filter(operation => !operation.startsWith("hostAgents."))).toEqual([]);
  expect(readdirSync(home).filter(name => name.includes("claude") || name.includes("codex"))).toEqual([]);
}, 8 * 60_000);
