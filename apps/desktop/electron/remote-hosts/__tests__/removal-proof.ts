// E1 between two computers of one person: one is removed from the account, the other removes it.
// Both run this at the same time. shared.json goes from the removed one to the other, code.json back,
// each several times in a run: whoever carries them moves a file and never copies it twice.
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Locator, Page } from "@playwright/test";
import Database from "better-sqlite3";
import { runningMacHosts } from "../../../src/engine/host/direct-registration";
import { hostProfileLayout, hostStateDbFile } from "../../../src/engine/host/profile";
import { MAC_REFUSALS } from "../../../shared/mac-access";
import { packagedEngine, packagedWriter, showMachines } from "./installed-own-mac";
import { chooseInDrawer, escaped } from "./machine-clicks";
import { back, connector, exact, pasteInvitation, terminalInvite, until, visibleOnce } from "./own-mac-proof";
import type { Handover } from "./relay-journey-handover";

const timeout = 20_000, minutes = 60_000;
export type Account = { email: string; password: string };
/** Which steps this window has room for: 1 while connected, 2 while it is gone, 3 with two accounts on it.
 * 4: the computer that serves takes the other one off its own list. */
export type Round = "1" | "2" | "3" | "4";
type Told = { line?: string; computer?: string; chat?: string; now?: "seen" | "started" | "back" | "away" | "remove" | "done" | "failed" };
type Answered = { code?: string; ready?: true; done?: true; failed?: true };

export interface Seat {
  page: Page; files: Handover; stage(step: string): void;
  /** Signs this app out, then in as the other one, by clicks. */
  become(account: Account): Promise<void>; accounts: Account[];
}
export interface RemovedSeat extends Seat {
  data: string; app: string; login(): Promise<boolean>; appPid(): number;
  /** What macOS was asked since this app started, with the button pressed. */
  questions(): Promise<string[]>;
  /** Quits the app and its engine. */
  quit(): Promise<void>;
  /** Opens it, also after it was killed. */
  open(): Promise<Page>;
  /** What an agent said in a chat of this computer. */
  chat?: string;
}

const settings = (page: Page) => page.locator('nav[aria-label="Settings sections"]');
/** The page as somebody finds it who comes back to it. */
async function machinesAgain(page: Page) {
  await settings(page).getByRole("tab", exact("Agents")).click({ timeout });
  await settings(page).getByRole("tab", exact("Machines")).click({ timeout });
  await page.getByRole("heading", { ...exact("Machines"), level: 1 }).waitFor({ timeout });
}
/** What either window says when something didn't work. */
const complaints = [...Object.values(MAC_REFUSALS), "Couldn’t update remote access for this Mac.", "Couldn’t remove this machine."];
async function complains(page: Page) {
  for (const text of complaints) if (await page.getByText(text, { exact: true }).count()) return true;
  return false;
}
const gaveUp = "The other computer gave up";

export async function beRemoved({ data, app, files, stage, login, appPid, questions, quit, open, become, accounts, round, chat, ...seat }: RemovedSeat & { round: Round }) {
  let { page } = seat, owner = packagedWriter(data, app);
  const engine = packagedEngine(app);
  const toggle = () => page.getByRole("switch", exact("Remote access")), on = () => toggle().isChecked();
  const served = () => runningMacHosts().some(host => host.writerBootId === owner.bootId);
  const tell = (told: Told) => files.write("shared.json", told);
  const heard = async () => {
    const said = await files.take<Answered>("code.json", AbortSignal.timeout(5 * minutes));
    if (said.failed) throw new Error(gaveUp);
    return said;
  };
  /** One press, and macOS asks once. */
  const press = async () => {
    const before = (await questions()).length;
    await toggle().click({ timeout });
    await until(on, 150_000).catch(async () => {
      const [answer] = (await questions()).slice(before);
      throw new Error(!answer ? "macOS never asked" : answer === "asked" ? "Nobody answered macOS" : "It stayed off after the answer");
    });
    let said = false;
    await until(async () => { said ||= await complains(page); return served(); }, 3 * minutes);
    if (said) throw new Error("It said why it wasn't reachable");
    if (!await login()) throw new Error("Not a login item");
  };
  /** The first thing that is not as it should be on a computer that is off. */
  const left = async (stays: boolean) => await on() ? "Still on: the switch" : served() ? "Still on: the host" : connector(owner.pid, engine) !== null ? "Still on: the connector"
    : await login() !== stays ? stays ? "The login item is gone" : "Still on: the login item" : undefined;
  const isOff = async (stays: boolean) => !await left(stays);
  /** Nobody here touches anything meanwhile. */
  const goesOff = async (stays = false) => {
    let said = false;
    await until(async () => { said ||= await complains(page); return isOff(stays); }, 3 * minutes);
    if (said) throw new Error("A removed computer said something");
  };
  const reopened = async () => {
    page = await open();
    await until(() => { try { owner = packagedWriter(data, app); return true; } catch { return false; } }, 2 * minutes);
    if (!await settings(page).isVisible()) await page.locator("[data-app-rail]").getByRole("button", exact("Settings")).click({ timeout });
    // Its one read of the account can fail, and only a page that shows the organization asks again.
    if (!await settings(page).getByRole("tab", exact("Machines")).waitFor({ timeout }).then(() => true, () => false)) {
      stage("account-read-again");
      await settings(page).getByRole("tab", exact("Members")).click({ timeout });
    }
    await showMachines(page);
    await toggle().waitFor({ timeout });
  };
  const invited = async () => {
    const term = terminalInvite(engine);
    try {
      tell({ line: await term.line(), computer: hostname().slice(0, 64), ...(chat && { chat }) });
      const { code } = await heard();
      if (!code) throw new Error("Missing confirmation");
      await term.type(code);
      await term.ended();
    } finally { term.close(); }
  };
  await showMachines(page);
  if (await on() || served()) throw new Error("Expected a fresh profile");
  try {
    // The other one first takes out of the account what an earlier run left there.
    await heard();
    stage("confirm");
    await press();
    if (round === "1") {
      stage("invite");
      await invited();
      stage("paired");
      tell({ now: "seen" });
      await goesOff();
      stage("off-by-itself");
      await quit();
      await reopened();
      if (!await isOff(false)) throw new Error("It came back by itself");
      stage("stayed-off");
      tell({ now: "started" });
      await heard();
      stage("confirm-again");
      await press();
      stage("invite-again");
      await invited();
      await heard();
      stage("invite-after-forget");
      await invited();
      await heard();
      stage("connected-again");
      await toggle().click({ timeout });
      await until(async () => !await on(), 1_000).catch(() => {});
      await quit();
      await reopened();
      if (await on()) throw new Error("The switch came back on");
      stage("confirm-after-quit");
      await press();
      stage("on-again");
      tell({ now: "back" });
      await goesOff();
    } else if (round === "2") {
      const answer = join(data, "personal-remote-access.json"), enough = Date.now() + 7 * minutes;
      let killedFirst = false;
      for (let n = 1; n <= 5 && !killedFirst && Date.now() < enough; n += 1) {
        const pids = [appPid(), owner.pid, connector(owner.pid, engine)];
        if (pids.some(pid => !pid)) throw new Error("No packaged connector");
        tell({ now: "remove", computer: hostname().slice(0, 64) });
        for (const late = Date.now() + 4 * minutes; existsSync(answer); await sleep(1)) if (Date.now() > late) throw new Error("The switch stayed on");
        // Its pairings can't end now. The login item is the app's own work, which goes on. Killed before that, the item stays: fixed after E1.
        try { process.kill(owner.pid, "SIGSTOP"); } catch { /* It ended meanwhile. */ }
        await until(async () => !await login(), minutes).catch(() => { throw new Error("Still on: the login item"); });
        for (const pid of pids) try { process.kill(pid!, "SIGKILL"); } catch { /* It ended meanwhile. */ }
        // The engine takes the enrollment away with the pairings.
        const db = new Database(hostStateDbFile(hostProfileLayout(join(data, "remote"))), { readonly: true });
        try { killedFirst = !!db.prepare("SELECT 1 FROM host_directory").get(); } finally { db.close(); }
        stage(killedFirst ? `killed-before-the-pairings-ended-${n}` : `the-pairings-ended-first-${n}`);
        await heard();
        await reopened();
        await until(() => isOff(false), minutes).catch(async error => { throw new Error(await left(false) ?? String(error)); });
        stage(`off-after-the-kill-${n}`);
        stage(`confirm-after-the-kill-${n}`);
        await press();
        stage(`on-with-one-press-${n}`);
      }
      if (!killedFirst) throw new Error("The pairings always ended first");
      stage("invite");
      await invited();
      await heard();
      await quit();
      stage("away");
      tell({ now: "away" });
      await heard();
      await reopened();
      await goesOff();
      tell({ now: "done" });
    } else if (round === "4") {
      const rows = () => page.getByRole("button", { name: /^More actions for / });
      const shows = (text: RegExp) => until(async () => await rows().count() === 1 && await page.getByText(text).isVisible(), 2 * minutes);
      const takeOff = async () => {
        await rows().click({ timeout });
        await page.getByRole("menuitem", exact("Remove")).click({ timeout });
        const dialog = page.getByRole("dialog");
        await dialog.getByRole("button", exact("Remove")).click({ timeout });
        await dialog.waitFor({ state: "hidden", timeout });
        if (await rows().count() || await page.getByText("Couldn’t remove this device.", { exact: true }).count()) throw new Error("The device stayed");
      };
      await invited();
      await heard();
      await shows(/^Connected · Added /);
      stage("device-connected");
      await takeOff();
      tell({ now: "remove" });
      stage("device-removed");
      if (!await on() || !served()) throw new Error("Removing a device ended remote access");
      await heard();
      await invited();
      await heard();
      await shows(/^Connected · Added /);
      stage("device-connected-again");
      await toggle().click({ timeout });
      await until(() => isOff(false), minutes);
      await shows(/^Added /);
      await takeOff();
      stage("device-removed-while-off");
      stage("confirm-again");
      await press();
      tell({ now: "back" });
      await heard();
      if (await rows().count()) throw new Error("The device came back");
      tell({ now: "done" });
      await goesOff();
    } else {
      const [first, second] = accounts as [Account, Account];
      const as = async (account: Account) => {
        await become(account);
        await showMachines(page);
        await toggle().waitFor({ timeout });
      };
      await as(second);
      if (await on()) throw new Error("It was on for somebody else");
      stage("confirm-second");
      await press();
      stage("both-on");
      tell({ now: "remove", computer: hostname().slice(0, 64) });
      await heard();
      if (!await on() || !served() || !await login()) throw new Error("The other account's removal ended it");
      stage("second-stays");
      await as(first);
      await goesOff(true);
      stage("first-is-off");
      await as(second);
      await until(async () => await on() && served(), 3 * minutes);
      stage("second-is-back");
      tell({ now: "remove", computer: hostname().slice(0, 64) });
      await goesOff();
    }
    stage("removed");
    await heard();
  } catch (error) {
    // The other computer takes it out of the account. The room goes back from here.
    tell({ now: "failed" });
    if (await toggle().isChecked().catch(() => false)) await toggle().click({ timeout }).catch(() => {});
    throw error;
  }
}

export async function removeOther({ page, files, stage, become, accounts, round }: Seat & { round: Round }) {
  let computer = "", now = 0;
  /** Each computer in the list, by its name. */
  const rows = () => page.locator('section[aria-label="Machines"] bdi'), row = () => rows().filter({ hasText: new RegExp(`^${escaped(computer)}$`) });
  /** In its drawer, or in the menu of its row where it has none. */
  const choose = async (machine: Locator, action: "Connect" | "Forget" | "Remove from account") => {
    const opens = machine.locator("xpath=ancestor::button[@aria-haspopup='dialog']");
    if (await opens.count()) return chooseInDrawer(page, opens, action);
    await machine.locator("xpath=ancestor::*[.//button[starts-with(@aria-label, 'More actions for ')]][1]").getByRole("button", { name: /^More actions for / }).click({ timeout });
    await page.getByRole("menuitem", { name: new RegExp(`^${action}`) }).click({ timeout });
  };
  const question = () => page.locator('[role="dialog"]:not([data-side-drawer])');
  const heard = async () => {
    const told = await files.take<Told>("shared.json", AbortSignal.timeout(20 * minutes));
    if (told.now === "failed") throw new Error(gaveUp);
    if (told.computer) computer = told.computer;
    return told;
  };
  const answer = (said: Answered) => files.write("code.json", said);
  /** What Zeros says now, not what the page kept. */
  const readAgain = async (tries = 3): Promise<void> => {
    const answered = page.waitForResponse(reply => reply.request().method() === "GET" && new URL(reply.url()).pathname.endsWith("/v1/remote-hosts/machines"), { timeout: 90_000 });
    let read = false;
    void answered.then(() => { read = true; }, () => { read = true; });
    await until(async () => { await machinesAgain(page); return read; }, 90_000);
    const status = (await answered).status();
    if (status === 200) return;
    // A test server can have a bad moment. Named, so it is never hidden.
    stage(`list-refused-${status}`);
    if (tries <= 1) throw new Error("The list couldn't be read");
    await sleep(3_000);
    return readAgain(tries - 1);
  };
  const listed = async (hint: string, ms: number) => {
    await until(async () => { await machinesAgain(page); return await row().count() === 1 && await page.getByText(new RegExp(`^${escaped(hint)}( · |$)`)).isVisible(); }, ms);
    if (await rows().count() !== 1) throw new Error("More than one row");
  };
  const add = async ({ line }: Told) => {
    const { code, approved } = await pasteInvitation(page, Promise.resolve(line!));
    answer({ code });
    await approved(4 * minutes);
    await listed("Online", 90_000);
  };
  const remove = async (machine = row()) => {
    const before = await rows().count();
    await choose(machine, "Remove from account");
    const dialog = question();
    await dialog.getByRole("button", exact("Remove")).click({ timeout });
    await dialog.waitFor({ state: "hidden", timeout });
    if (await rows().count() !== before - 1 || await complains(page)) throw new Error("The row stayed");
  };
  /** Only on this computer: it stays in the account. */
  const forget = async () => {
    await choose(row(), "Forget");
    const dialog = question();
    await dialog.getByRole("button", exact("Forget")).click({ timeout });
    await dialog.waitFor({ state: "hidden", timeout });
  };
  const none = async () => {
    await readAgain();
    if (await rows().count()) throw new Error("A computer is still in the account");
  };
  /** What an earlier run, or one that failed, left in the account. */
  const clean = async () => {
    await readAgain();
    for (let left = await rows().count(); left; left -= 1) await remove(rows().first());
  };
  const unadded = "Not added on this Mac · Online";
  await showMachines(page);
  await clean();
  stage("ready");
  answer({ ready: true });
  try {
    if (round === "1") {
      await add(await heard());
      stage("added");
      await heard();
      await remove();
      stage("removed");
      await heard();
      await none();
      stage("not-listed");
      answer({ done: true });
      await listed(unadded, 5 * minutes);
      stage("listed-as-new");
      await add(await heard());
      stage("added-again");
      await forget();
      await listed(unadded, 3 * minutes);
      answer({ done: true });
      await add(await heard());
      stage("added-after-forget");
      answer({ done: true });
      await heard();
      await listed("Online", 4 * minutes);
      stage("back-by-itself");
      await remove();
    } else if (round === "2") {
      let told: Told;
      while ((told = await heard()).now === "remove") {
        await listed(unadded, 3 * minutes);
        await remove();
        answer({ done: true });
        stage("removed");
      }
      await add(told);
      stage("added");
      answer({ done: true });
      await heard();
      await remove();
      stage("removed-while-away");
      answer({ done: true });
      await heard();
    } else if (round === "4") {
      const refused = async () => {
        await listed("Offline", minutes);
        await choose(row(), "Connect");
        await page.getByText("This Mac’s access to that computer has ended. Add it again.", { exact: true }).waitFor({ timeout: 90_000 });
        await listed("Offline", minutes);
      };
      const kept = page.getByText("Saved chats", { exact: true });
      const told = await heard();
      await add(told);
      await back(page);
      await page.locator(`[aria-label^="Open workspace "][aria-label$=${JSON.stringify(", " + computer)}]`).first().click({ timeout: 40_000 });
      await visibleOnce(page, told.chat!);
      await showMachines(page);
      await until(async () => { await machinesAgain(page); return kept.isVisible(); }, minutes);
      stage("chat-saved");
      answer({ done: true });
      stage("added");
      await heard();
      await refused();
      await until(async () => { await machinesAgain(page); return !await kept.isVisible(); }, minutes);
      stage("refused-and-chat-gone");
      await forget();
      await listed(unadded, 3 * minutes);
      answer({ done: true });
      await add(await heard());
      answer({ done: true });
      stage("added-again");
      await heard();
      await refused();
      stage("refused-after-off");
      answer({ done: true });
      await heard();
      await remove();
    } else {
      await heard();
      await listed(unadded, 3 * minutes);
      await remove();
      await none();
      stage("removed-first");
      answer({ done: true });
      await become(accounts[1]!);
      now = 1;
      await showMachines(page);
      await heard();
      await listed(unadded, 3 * minutes);
      await remove();
    }
    await none();
    stage("none-left");
    answer({ done: true });
  } catch (error) {
    answer({ failed: true });
    await clean().catch(() => {});
    if (round === "3") await become(accounts[now === 0 ? 1 : 0]!).then(() => showMachines(page)).then(clean).catch(() => {});
    throw error;
  }
}
