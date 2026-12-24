// The agents of another computer, by clicks in the app's window: one that has no repository and no workspace, and a Mac
// opened through its own app. The clicks are the same in the installed Mac app and in the rehearsal's window.
// Nothing here says a link, a code or what a terminal shows: a failure names its step and nothing else.
import type { Page } from "@playwright/test";
import { runningMacHosts } from "../../../src/engine/host/direct-registration";
import { packagedEngine, showMachines } from "./installed-own-mac";
import { exact, pasteInvitation, terminalInvite, until } from "./own-mac-proof";
import type { Confirmed, Handover, Pasted } from "./relay-journey-handover";
import { AGENT_LINES } from "./scripted-agent-logins";

const timeout = 20_000, minutes = 60_000;
/** From the empty computer, once this Mac may use no repository there. `typed`: what its scripted Claude accepts. */
export interface AgentsReady { typed: string }
/** Back to it. `events`: what its scripted Codex must have seen. */
export interface AgentsDone { events: string[] }
type FromMac = { line: string };
type ToMac = { code?: string; done?: true };

/** Opens the page of the only machine in the list and works on its agents. Returns what its Codex must have seen. */
export async function clickAgents(page: Page, { typed }: AgentsReady, stage: (step: string) => void): Promise<string[]> {
  const group = page.locator("section").filter({ has: page.getByRole("heading", exact("Agents")) }), dialog = page.getByRole("dialog");
  const button = (name: string) => group.getByRole("button", exact(name)), says = (text: string, ms = timeout) => group.getByText(text, { exact: true }).waitFor({ timeout: ms });
  const { claude, codex } = AGENT_LINES, events: string[] = [];
  const choose = async (agent: string, item: string) => {
    await button(`More actions for ${agent}`).click({ timeout });
    await page.getByRole("menuitem", exact(item)).click({ timeout });
  };
  /** Its code is there. Whether it is the right one is the computer's to know. */
  const codexAsks = async () => {
    await button("Sign in: Codex").click({ timeout });
    await codexStillAsks();
    events.push("start");
  };
  const codexStillAsks = async () => {
    await dialog.getByText(/^Sign in to Codex on /).waitFor({ timeout });
    await until(async () => /^[A-Z0-9-]{4,32}$/.test((await dialog.locator("code").textContent({ timeout }))?.trim() ?? ""));
  };
  const closed = async () => {
    await dialog.waitFor({ state: "hidden", timeout });
    events.push("cancel");
  };
  const closeCodex = async () => {
    await dialog.getByRole("button", exact("Cancel")).click({ timeout });
    await closed();
  };

  await page.getByRole("button", { name: /Online$/ }).click({ timeout });
  await says(claude("Not signed in"), 60_000);
  await says(codex("Not signed in"));
  await group.getByText("OpenCode", { exact: true }).waitFor({ timeout });
  await button("Install: OpenCode").waitFor({ timeout });
  stage("agents-shown");

  await codexAsks();
  await closeCodex();
  await says(codex("Not signed in"));
  stage("sign-in-closed");

  await button("Sign in: Claude").click({ timeout });
  await dialog.getByText(/^Sign in to Claude on /).waitFor({ timeout });
  await dialog.getByText("Paste code here if prompted >").waitFor({ timeout });
  await page.keyboard.type(typed);
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "hidden", timeout });
  const done = page.getByText(/^Signed in to Claude on /);
  // The dialog stays while the computer checks, so Claude's message comes in the same moment it closes.
  await codexAsks();
  stage("codex-asked-at-once");
  await done.waitFor({ timeout });
  // The page behind an open dialog is hidden from what looks for its roles: it is read once the dialog is closed.
  for (let n = 0; n < 5; n += 1, await page.waitForTimeout(300)) await codexStillAsks();
  stage("codex-kept-its-sign-in");
  await closeCodex();
  await says(claude("Signed in"));

  await choose("Claude", "Don’t allow here");
  await says("Not allowed here");
  stage("claude-not-allowed");
  await choose("Claude", "Allow here");
  await says(claude("Signed in"));
  stage("claude-allowed");

  await codexAsks();
  // A dialog keeps the mouse from the rest of the window, not the keyboard.
  await page.keyboard.press("Meta+Shift+h");
  await page.locator('nav[aria-label="Settings sections"]').waitFor({ state: "hidden", timeout });
  await closed();
  stage("left-during-a-sign-in");
  await page.locator("[data-app-rail]").getByRole("button", exact("Settings")).click({ timeout });
  await says(codex("Not signed in"));
  // One that starts by itself does so at once.
  for (let n = 0; n < 15; n += 1) {
    if (await dialog.count()) throw new Error("A sign-in started by itself");
    await page.waitForTimeout(200);
  }
  stage("none-started-by-itself");
  return events;
}

/** The app's side. `mac`: a second Mac serves itself for the last part. */
export async function manageAgents({ page, files, stage, name, mac, waitMs }: {
  page: Page; files: Handover; stage(step: string): void; name: string; mac: boolean; waitMs: number;
}) {
  let at = "machines";
  const reached = (step: string) => { at = step; stage(step); };
  const heard = <T>(file: string) => files.take<T>(file, AbortSignal.timeout(waitMs));
  const add = async (line: string, answer: (code: string) => void) => {
    const { code, approved } = await pasteInvitation(page, Promise.resolve(line));
    answer(code);
    await approved(4 * minutes);
  };
  try {
    await showMachines(page);
    const { text } = await heard<Pasted>(`invitation-${name}.json`);
    await add(text, code => files.write(`code-${name}.json`, { code } satisfies Confirmed));
    reached("computer-added");
    const ready = await heard<AgentsReady>(`agents-${name}.json`);
    const events = await clickAgents(page, ready, reached);
    files.write(`agents-done-${name}.json`, { events } satisfies AgentsDone);
    if (!mac) return;
    await showMachines(page);
    const { line } = await heard<FromMac>("shared.json");
    await add(line, code => files.write("code.json", { code } satisfies ToMac));
    reached("mac-added");
    // Both computers can have one name: the Mac's page is the one that says so.
    const rows = page.getByRole("button", { name: /Online$/ });
    await until(async () => await rows.count() > 0, minutes);
    const told = page.getByText("Manage its agents in Zeros on that Mac.", { exact: true });
    let found = false;
    for (let row = 0; row < await rows.count() && !found; row += 1) {
      await rows.nth(row).click({ timeout });
      await page.getByRole("heading", exact("Agents")).waitFor({ timeout });
      found = await told.waitFor({ timeout: 10_000 }).then(() => true, () => false);
      await showMachines(page);
    }
    if (!found) throw new Error("The Mac's page says something else");
    reached("mac-manages-its-own");
    files.write("code.json", { done: true } satisfies ToMac);
  } catch {
    if (mac) files.write("code.json", { done: true } satisfies ToMac);
    throw new Error(`The agents proof stopped after: ${at}`);
  }
}

/** The second Mac: Remote access on, one invitation, and off again. */
export async function serveForAgents({ page, app, files, stage, waitMs }: { page: Page; app: string; files: Handover; stage(step: string): void; waitMs: number }) {
  const toggle = () => page.getByRole("switch", exact("Remote access"));
  await showMachines(page);
  await toggle().waitFor({ timeout });
  stage("confirm");
  if (!await toggle().isChecked()) await toggle().click({ timeout });
  await until(() => toggle().isChecked(), 150_000);
  // Switched on is not reachable yet: an invitation needs the second one.
  await until(() => runningMacHosts().length > 0, 3 * minutes);
  const term = terminalInvite(packagedEngine(app)), heard = () => files.take<ToMac>("code.json", AbortSignal.timeout(waitMs));
  try {
    files.write("shared.json", { line: await term.line() } satisfies FromMac);
    stage("invited");
    const { code } = await heard();
    if (!code) throw new Error("The other computer gave up");
    await term.type(code);
    await term.ended();
    stage("paired");
    await heard();
  } finally {
    term.close();
    if (await toggle().isChecked().catch(() => false)) await toggle().click({ timeout }).catch(() => {});
  }
}
