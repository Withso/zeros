// A new person's first day with another computer, by clicks in the app's real
// window and commands at the other computer's terminal. The window runs in a
// browser over main's own service; the host, its CLI, managed OpenCode, the
// local Relay and Zeros' computer routes are real. Only the sign-in is imitated.
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Page } from "@playwright/test";
import { spawn } from "node-pty";
import { expect, it, onTestFinished } from "vitest";
import { runCliAccount } from "../../../src/cli-account";
import { updatesOff } from "../../../src/engine/host/update-files";
import { githubQuestionText } from "../../../shared/remote-github-confirmation";
import { appWindow } from "./fixtures/app-window";
import { hostEnvironment } from "./fixtures/host-environment";
import { livePreview } from "./fixtures/live-preview";
import { installedDirectHost } from "./installed-direct-host";
import { installOpenCode } from "./installed-opencode";
import { peer } from "./live-shared-peer";
import { localRelay } from "./recovery-fixture";
import { promptFor } from "./scripted-opencode-model";

const LEASE = "zd-1/0123456789ab", PRELOAD = join(__dirname, "fixtures/preview-fetch.mjs"), src = "/apps/desktop/src/renderer";
const DATABASE = process.env.TEST_DATABASE_URL, SHOTS = resolve(".context/tmp/walk");

/** What the agent asks for, and what its tool answered. */
const ASK = "Open a pull request.", PULL = { title: "Greet the reader", body: "Closes #7." }, heard: string[] = [];
it.runIf(process.env.ZEROS_TEST_WALK === "1" && !!DATABASE)("walks a new person's first day", async () => {
  mkdirSync(SHOTS, { recursive: true });
  const relay = await localRelay({ minutes: 14 }), preview = await livePreview(relay.issuer, LEASE, DATABASE!);
  onTestFinished(() => preview.close());
  process.env.ZEROS_JOURNEY_PREVIEW = preview.url;
  await import(PRELOAD);

  // ── At the other computer ──
  const host = await installedDirectHost({ localModel: true, env: { ...hostEnvironment(), NODE_OPTIONS: `--import=${PRELOAD}`, ZEROS_JOURNEY_PREVIEW: preview.url } });
  onTestFinished(() => host.cleanup());
  const model = await installOpenCode(host, { archive: process.env.ZEROS_TEST_OPENCODE_ARCHIVE! }, message =>
    message.includes(AWAY) ? { command: "", lines: 1_200 }
      : message.includes(WHERE) ? { command: "", lines: 0, says: "It is in `notes/two.txt`." }
      : message.includes(promptFor("allow")) ? { command: `printf %s ${EDIT} > README.md`, lines: 0 }
      : message.includes(ASK) ? { command: "", lines: 0, tool: { name: "zeros_open_pull_request", arguments: PULL }, onTool: content => { heard.push(JSON.stringify(content)); } }
      : message.includes("Commit all changes.") ? { command: "git add README.md && git commit -m Walk", lines: 0 } : { command: "", lines: 1 });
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
  await command(["host", "people", "trust", "on", ...at], [signIn]);
  const everything = "read,edit,create-workspace,commit-local,push-publish,run-agent,terminal";
  // Only a computer that keeps closed spaces takes somebody with a terminal who isn't trusted.
  const spaces = await terminal(["host", "spaces", "status", ...host.profileArgs]).exit === 0;
  console.log(`[walk] this computer keeps ${spaces ? "" : "no "}closed spaces`);
  for (const who of ["a", "b"] as const) await command(["host", "people", "set", preview.people[who].id, "--project", `${project}=${who === "a" || spaces ? everything : everything.replace(",terminal", "")}`, ...(who === "a" ? ["--trusted", "--full-terminal"] : []), ...at], [signIn]);
  const serving = terminal(["host", "start", "--relay", relay.origin, ...at, "--terminal"], [unlock, signIn]);
  await expect.poll(() => serving.text(), { timeout: 40_000 }).toContain("is online through Relay");

  // ── The app's window ──
  const appHome = mkdtempSync(join(realpathSync("/tmp"), "zday-"));
  onTestFinished(() => rmSync(appHome, { recursive: true, force: true }));
  const ownLogin = randomBytes(24).toString("hex");
  expect(await runCliAccount(["login", "--preview", LEASE], { home: appHome, secret: async () => ownLogin,
    out: line => { const code = /enter ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1]; if (code) preview.approve(code, "a"); } })).toBe(0);
  const me = preview.people.a.id;
  const questions: string[] = [];
  const main = peer({ home: appHome, lease: LEASE, login: ownLogin, account: me, relay: relay.origin, ask: async (...question) => { questions.push(githubQuestionText(...question).message); return true; } });
  onTestFinished(() => main.close());
  const { page, commands, operated } = await appWindow({ main, preview, lease: LEASE });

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
  await walk({ page, step, terminal, spaces, host, commands, main, preview, relay, questions, operated });
  console.log(`[walk] ${JSON.stringify(found)}`);
  // No message for another computer goes to Zeros, not even to name its chat.
  expect(preview.asked.filter(({ path, body }) => path === "/v1/chat-titles" || body.includes(promptFor("allow"))).map(({ path }) => path)).toEqual([]);
  expect(found.filter(item => !item.ok).map(item => `${item.step}: ${item.note}`)).toEqual([]);
}, 15 * 60_000);

interface Day {
  page: Page; step(name: string, work: () => Promise<string | void>): Promise<void>;
  terminal(args: string[], answers?: [string, string][]): { exit: Promise<number>; text(): string; type(line: string): void };
  /** This computer keeps closed spaces. */
  spaces: boolean;
  host: Awaited<ReturnType<typeof installedDirectHost>>; commands: Record<string, (args: never) => unknown>;
  main: ReturnType<typeof peer>; preview: Awaited<ReturnType<typeof livePreview>>; relay: Awaited<ReturnType<typeof localRelay>>;
  /** What macOS asked about GitHub, and what the window asked other computers to do. */
  questions: readonly string[]; operated: readonly string[];
}
/** What the scripted agent wrote into README.md, there and nowhere on this Mac. */
const EDIT = randomUUID();
/** Asks for an answer that takes a few seconds. */
const AWAY = "Count while I am away";
const WHERE = "Where is the note?";
const CONTENT = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/;
async function walk({ page, step, terminal, spaces, host, commands, main, preview, relay, questions, operated }: Day) {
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
    await page.getByRole("button", { name: /^Model: OpenCode/ }).waitFor();
    return (await page.locator("[data-remote-create]").innerText()).replace(/\s*\n\s*/g, " | ");
  });
  await step("write the first message and create", async () => {
    await page.getByRole("textbox", { name: "Prompt" }).fill(promptFor("allow"));
    await page.locator("[data-remote-create]").getByRole("button", { name: "Create", exact: true }).click();
    await page.locator("[data-permission-card]").waitFor({ timeout: 60_000 });
    // As on this Mac, the workspace takes the name of its first chat, and the chat the words of its first message.
    await page.getByRole("button", { name: `Open workspace ${promptFor("allow")}, ` }).waitFor({ timeout: 10_000 });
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
  await step("see, open and remove a file made in the terminal", async () => {
    const changed = (count: number) => page.locator("[data-workbench-tab]").filter({ hasText: /^Changes/ }).getByText(String(count), { exact: true });
    const opened = () => page.locator(".cm-content:visible").getByText("two", { exact: true });
    await changed(1).waitFor();
    await page.keyboard.type("mkdir notes && echo two > notes/two.txt && echo KEY=1 > .env");
    await page.keyboard.press("Enter");
    await changed(2).waitFor({ timeout: 10_000 });
    await page.getByText("Files", { exact: true }).first().click();
    await page.locator('[data-item-path="notes/"]:visible').first().click();
    await page.locator('[data-item-path="notes/two.txt"]:visible').first().click();
    expect(await page.locator('[data-item-path=".env"]').count()).toBe(0);
    await opened().waitFor({ timeout: 10_000 });
    await page.getByText("Changes", { exact: true }).first().click();
    await opened().waitFor({ state: "hidden" });
    await box().fill(WHERE);
    await box().press("Enter");
    await conversation().locator('[data-file-path="notes/two.txt"]').first().click({ timeout: 40_000 });
    await opened().waitFor({ timeout: 10_000 });
    await page.locator("[data-workbench-tab]").filter({ hasText: /^Terminal/ }).click();
    await page.locator(".xterm:visible").first().click();
    await page.keyboard.type("rm -r notes .env");
    await page.keyboard.press("Enter");
    await changed(1).waitFor({ timeout: 10_000 });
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
    const isolated = page.getByRole("menuitemradio", { name: "Isolated", exact: true });
    if (spaces) expect(await isolated.getAttribute("aria-checked")).toBe("true");
    else {
      await isolated.hover();
      await page.getByRole("tooltip").filter({ hasText: "This computer isn’t ready for Isolated." }).first().waitFor({ state: "attached" });
    }
    await page.screenshot({ path: join(SHOTS, "levels.png") });
    await page.getByRole("menuitemradio", { name: "Trusted", exact: true }).click();
    await page.getByRole("button", { name: /^Access for Person B.*: Trusted$/ }).waitFor({ timeout: 10_000 });
  });
  await step("turn its automatic updates off and on", async () => {
    const updates = page.getByRole("switch", { name: "Update automatically" });
    for (const on of [false, true]) {
      await updates.click();
      // The computer itself has it, from its next signed list.
      await expect.poll(() => updatesOff(host.profile), { timeout: 40_000 }).toBe(!on);
      await expect.poll(() => updates.isChecked(), { timeout: 10_000 }).toBe(on);
    }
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
    // Named as before, though its organization doesn't let chats be saved.
    await row().waitFor({ timeout: 10_000 });
    const shown = await sidebar();
    if (!shown.includes(promptFor("allow"))) throw new Error(`Its row is gone: ${shown}`);
    // ⌘K finds it too, though nothing of it was opened since the start.
    await page.keyboard.press("Meta+k");
    await page.getByRole("dialog").locator("[cmdk-input]").fill(promptFor("allow"));
    await page.getByRole("dialog").getByRole("option").filter({ hasText: promptFor("allow") }).first().click({ timeout: 10_000 });
    await page.getByText("Offline. Connect to see its chats.", { exact: true }).waitFor({ timeout: 10_000 });
    await page.getByText("Files", { exact: true }).first().click();
    await page.getByText("Offline. Connect to see its files.", { exact: true }).filter({ visible: true }).waitFor({ timeout: 10_000 });
    await page.screenshot({ path: join(SHOTS, "files-offline.png") });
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
  const why = async (name: string, reason: string) => {
    await expect.poll(() => button(name).getAttribute("aria-disabled")).toBe("true");
    await page.mouse.move(0, 0);
    await button(name).hover();
    await page.getByRole("tooltip").filter({ hasText: reason }).first().waitFor({ state: "attached" });
  };
  await step("commit with the agent", async () => {
    await button("Commit").click();
    await page.getByText("Commit all changes.", { exact: true }).first().waitFor();
    const approve = page.locator("[data-permission-card]").getByRole("button", { name: /Approve once/ });
    await approve.waitFor({ timeout: 30_000 });
    await why("Commit", "Agent is working — available when the turn finishes");
    await approve.click();
    await expect.poll(async () => (await read("git.log", { limit: 1 }))?.commits?.[0]?.subject, { timeout: 20_000, interval: 800 }).toBe("Walk");
    await button("Push").waitFor();
  });
  await step("see why Push is off, until the computer's owner names its GitHub repository", async () => {
    await why("Push", "This computer needs a GitHub repository and permission to publish.");
    host.cli("host", "repositories", "github", "web", "acme/web");
    await expect.poll(() => button("Push").getAttribute("aria-disabled"), { timeout: 20_000 }).toBe(null);
  });
  await step("push up to the preview GitHub refusal", async () => {
    const requests = () => preview.asked.filter(request => request.path === "/v1/remote-hosts/github-access").length;
    const before = requests(), from = operated.length;
    expect(questions).toEqual([]);
    await button("Push").click();
    await page.getByText(/Zeros could not check your GitHub access/).first().waitFor();
    expect(requests()).toBe(before + 1);
    // GitHub is asked through a fetch first, so its refusal means nothing was pushed.
    expect(operated.slice(from).filter(operation => operation.startsWith("git."))).toEqual(["git.fetch"]);
    expect(questions).toHaveLength(1);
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
  await step("let the agent ask for a pull request, and press for exactly its words", async () => {
    await tab("Files");
    await page.locator('[data-item-path="README.md"]:visible').first().click();
    const editor = page.locator(".cm-content[contenteditable=true]:visible").last();
    await editor.getByText(EDIT).waitFor();
    await editor.click();
    await editor.press("ControlOrMeta+a");
    await page.keyboard.insertText("Hello, reader");
    await editor.press("ControlOrMeta+s");
    await expect.poll(contents, { timeout: 8000, interval: 500 }).toBe("Hello, reader");
    await box().fill(ASK);
    await page.getByRole("button", { name: /^(Send|Queue)/ }).last().click();
    const card = page.locator("[data-permission-card]");
    await card.getByText(PULL.title).first().waitFor({ timeout: 30_000 });
    for (const text of ["Commit 1 file and push to acme/web", "Into main", PULL.body]) await card.getByText(text).first().waitFor();
    await page.screenshot({ path: join(SHOTS, "pull-request-card.png") });
    const before = questions.length;
    await card.getByRole("button", { name: /Approve once/ }).click();
    // Committed there in the person's name. The preview has no GitHub App, so nothing more, and the agent hears that.
    await expect.poll(async () => (await read("git.log", { limit: 1 }))?.commits?.[0]?.subject, { timeout: 20_000, interval: 800 }).toBe(PULL.title);
    await expect.poll(() => heard.at(-1), { timeout: 20_000 }).toContain("GitHub couldn't be reached");
    expect(heard).toHaveLength(1);
    expect(questions).toHaveLength(before);
    return heard[0]!.slice(0, 200);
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
  await loseTheNetwork({ page, step, main, relay });
  void main;

  // ── 410: what a person sees first in its workspace ──
  const readCommand = commands.remote_hosts_read!, files: string[] = [], refused: string[] = [];
  commands.remote_hosts_read = (async (args: { operation: string; params: { path?: string } }) => {
    if (args.operation === "checkout.read") files.push(args.params.path ?? "");
    const answer = await readCommand(args as never) as { ok: boolean; reason?: string };
    if (!answer.ok) refused.push(`${args.operation}: ${answer.reason}`);
    return answer;
  }) as typeof readCommand;
  // The chat before this one stays in the page, hidden.
  const inView = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true }).first();
  const first = () => page.getByRole("button", { name: `Open workspace ${promptFor("allow")}, ` }).first();
  const answered = async () => {
    const said = (text: string) => conversation().filter({ visible: true, hasText: promptFor("allow") }).first().getByText(text, { exact: true });
    await said("Finished").waitFor({ timeout: 40_000 });
    const [question, answer] = [await said(promptFor("allow")).boundingBox(), await said("Finished").boundingBox()];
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
  await step("be offered no child session, which only this Mac can have", async () => {
    await page.getByRole("button", { name: "Session actions" }).filter({ visible: true }).first().click();
    const items = await page.getByRole("menuitem").allInnerTexts();
    await page.keyboard.press("Escape");
    if (!items.length) throw new Error("The menu is empty");
    if (items.some(item => /child session/i.test(item))) throw new Error(`Offered: ${items.join(", ")}`);
  });
  await step("find it by name with ⌘K from Home, on its own computer", async () => {
    await page.getByRole("button", { name: "Home", exact: true }).first().click();
    await page.keyboard.press("Meta+k");
    const palette = page.getByRole("dialog");
    await palette.locator("[cmdk-input]").fill(promptFor("allow"));
    const found = palette.getByRole("option").filter({ hasText: promptFor("allow") }).first();
    await found.waitFor({ timeout: 10_000 });
    const said = (await found.innerText()).replace(/\s+/g, " ");
    if (/remote:|This Mac|[0-9a-f]{8}-[0-9a-f]{4}-4/.test(said) || !said.includes(hostname().slice(0, 64))) throw new Error(`It says: ${said}`);
    await found.click();
    await answered();
    return said;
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
    if (refused.length) throw new Error(`The host refused ${refused.join(", ")}`);
    await box().fill(promptFor("allow"));
    await box().press("Enter");
    const card = page.locator("[data-permission-card]");
    await card.waitFor({ timeout: 60_000 });
    await inView(promptFor("allow")).waitFor({ timeout: 10_000 });
    if (await page.locator("[data-turn-footer-actions]").filter({ visible: true }).count()) throw new Error("It looks finished while it waits");
    await page.locator("[data-workspace-header]").getByText(promptFor("allow"), { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 5_000 });
    await card.getByRole("button", { name: /Approve once/ }).click();
    await answered();
    await page.locator("[data-turn-footer-actions]").filter({ visible: true }).first().waitFor({ timeout: 10_000 });
    return `Offered: ${offered.join(", ")}`;
  });
  await step("allow saved chats, and read one after a restart", async () => {
    await settings();
    await page.getByText("Machines", { exact: true }).first().click();
    // On unless the person turned it off. Only its organization has to allow it.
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
  await step("read why its changes aren't shown while it is off", async () => {
    await page.getByText("Changes", { exact: true }).filter({ visible: true }).first().click();
    await page.locator("[data-workbench-frame=changes]").getByText("Offline. Connect to see its changes.", { exact: true }).filter({ visible: true }).waitFor({ timeout: 20_000 });
  });
  await step("be asked before switching it off deletes them", async () => {
    await settings();
    await page.getByText("Machines", { exact: true }).first().click();
    await page.getByRole("switch", { name: "Save chats for offline reading" }).click();
    await page.getByRole("dialog", { name: "Stop saving chats?" }).getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("switch", { name: "Save chats for offline reading", checked: false }).waitFor({ timeout: 10_000 });
    await page.getByText("Saved chats", { exact: true }).waitFor({ state: "hidden", timeout: 10_000 });
    await page.getByRole("button", { name: "Back", exact: true }).click();
    // What it is named stays, and so does who may open it.
    await first().waitFor({ timeout: 10_000 });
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
  const TEXT = "Kept through a lost answer";
  let before = 0, asked = 0;
  await step("cut the connection during a create", async () => {
    await page.getByRole("button", { name: "Back", exact: true }).click();
    before = await workspaces();
    await openCreate();
    await page.getByRole("button", { name: "Run on" }).click();
    await page.getByRole("menuitem").last().click();
    await create.getByRole("button", { name: /^Model: OpenCode/ }).waitFor();
    await page.evaluate('document.documentElement.dataset.theme = "light"');
    await prompt.fill(TEXT);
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
    await page.getByText(/^Waiting for .* It may have made the workspace\.$/).waitFor({ timeout: 20_000 });
    if (await prompt.inputValue() !== TEXT) throw new Error("The text is gone");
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
    // Done before Create is back on screen, the app offers to open it. Done after, it opens it. Until then Create keeps the text.
    const open = page.getByRole("button", { name: "Open", exact: true }), sent = page.locator("[data-checkpoint-id]").getByText(TEXT, { exact: true });
    const elsewhere = page.locator("main[aria-labelledby=create-workspace-title]:not([data-remote-create])");
    for (const end = Date.now() + 20_000; !await sent.isVisible() && !await open.isVisible(); await page.waitForTimeout(50)) {
      if (await elsewhere.isVisible()) throw new Error("Create is set to another place, without the text");
      const empty = async () => await create.isVisible() && await prompt.inputValue({ timeout: 500 }).catch(() => TEXT) === "" && !await open.isVisible();
      // A toast takes a moment to be drawn.
      if (await empty() && (await page.waitForTimeout(400), await empty())) throw new Error("Create lost the text");
      if (Date.now() > end) throw new Error("It never went on");
    }
    if (!await sent.isVisible()) await open.click();
    await sent.waitFor({ timeout: 20_000 });
    const made = await workspaces() - before;
    if (made !== 1) throw new Error(`${made} workspaces made, asked ${asked} times`);
    return `asked ${asked} times`;
  });
}

/** The connection drops by itself while an agent answers. */
async function loseTheNetwork({ page, step, main, relay }: Pick<Day, "page" | "step" | "main" | "relay">) {
  const answer = page.locator("[data-checkpoint-id]").getByText(AWAY, { exact: true }).last(), body = () => page.locator("body").innerText();
  const says = async (text: string, ms: number) => { for (const end = Date.now() + ms; !(await body()).includes(text); await page.waitForTimeout(50)) if (Date.now() > end) throw new Error(`It never said ${text}`); };
  const ended = page.locator("[data-turn-footer-actions]");
  let lost = 0, over = 0;
  await step("keep reading a chat while the connection is lost", async () => {
    await page.getByRole("textbox", { name: "Message" }).fill(AWAY);
    await page.keyboard.press("Enter");
    await says("line-16 ", 40_000);
    over = await ended.count();
    await relay.stop();
    lost = Date.now();
    await page.getByText("Offline", { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 40_000 });
    // Long enough for the answer to end there.
    for (let turn = 0; turn < 60; turn += 1, await page.waitForTimeout(100)) {
      if (!await answer.isVisible() || !(await body()).includes("line-16 ")) throw new Error("The chat went away");
      if (await ended.count() !== over) throw new Error("Half an answer looks finished");
    }
    if ((await body()).includes("line-1199 ")) throw new Error("It was not away");
  });
  await step("have the rest of the answer once it is back", async () => {
    const from = main.events.length;
    await relay.start();
    await says("line-1199 ", 60_000);
    if (!(await body()).includes("line-16 ")) throw new Error("What it showed is gone");
    await expect.poll(() => ended.count(), { timeout: 10_000 }).toBe(over + 1);
    // The answer takes some five seconds there, and the connection was gone for longer.
    const seconds = Number.parseInt(await ended.last().innerText(), 10), gone = Math.round((Date.now() - lost) / 1_000);
    if (!(seconds < 12 && gone > 12)) throw new Error(`It took ${seconds}s, away for ${gone}s`);
    return main.events.slice(from).flatMap(event => event.kind === "sync" ? [event.mode] : []).join(", ");
  });
}
