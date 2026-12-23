// The app's half of the live run of `zeros connect`: a person at a Mac, their
// Cloud chat, and the other computers they add to it. connect-live-computer.ts
// is each computer's half. Only clicks, keys and what is on screen.
import { randomBytes } from "node:crypto";
import type { Page } from "@playwright/test";
import { showMachines } from "./installed-own-mac";
import { exact, until } from "./own-mac-proof";
import { STEPS, toApp, toComputer, type Said, type Step, type Told } from "./connect-live-handover";
import type { Handover } from "./relay-journey-handover";

const timeout = 20_000, minutes = 60_000;
export type Outcome = { name: string; ok: boolean; step: Step | "not available"; reason?: string };

/** What a person presses for one computer. `machine` is the name both sides show. */
export function connectClicks(page: Page) {
  const panel = page.getByRole("dialog", exact("Cloud workspace details")), machines = panel.getByRole("region", exact("Connected machines"));
  const dialog = page.getByRole("dialog", { name: /^(Add machine|Does .+ show this code\?)$/ });
  const card = (machine: string) => page.getByRole("group", exact(`Run a command on ${machine}`)).filter({ visible: true });
  const open = async () => {
    if (!await panel.isVisible()) await page.getByRole("button", { name: /, Cloud workspace(,|$)/ }).filter({ visible: true }).first().click({ timeout });
    await machines.waitFor({ timeout: minutes });
  };
  const close = async () => { if (await panel.isVisible()) await page.keyboard.press("Escape"); await panel.waitFor({ state: "hidden", timeout }); };
  const settingsRow = (machine: string) => page.getByRole("button", exact(`More actions for ${machine}`)).filter({ visible: true });
  return {
    card, close,
    /** The line to type at the other computer. */
    async add() {
      await open();
      await machines.getByRole("button", exact("Add machine")).click({ timeout });
      const line = dialog.locator("code");
      await until(async () => /^zeros connect zc-\S+$/.test((await line.innerText({ timeout })).trim()), minutes);
      return (await line.innerText()).trim();
    },
    /** The code the dialog shows once the other computer took the line, and whose it says it is. */
    async compares() {
      const title = dialog.getByRole("heading", { name: /^Does .+ show this code\?$/ });
      await title.waitFor({ timeout: 3 * minutes });
      return { code: (await dialog.locator(".font-mono").innerText()).replace(/\s/g, ""), name: /^Does (.+) show this code\?$/.exec((await title.innerText()).trim())![1]! };
    },
    match: () => dialog.getByRole("button", exact("Codes match")).click({ timeout }),
    async cancel() { await dialog.getByRole("button", exact("Cancel")).click({ timeout }); },
    async added(machine: string) {
      await dialog.waitFor({ state: "hidden", timeout: 3 * minutes });
      await open();
      await machines.getByRole("button", exact(`Disconnect ${machine}`)).waitFor({ timeout: minutes });
      await close();
    },
    async reconnect(machine: string) {
      await open();
      await machines.getByRole("button", exact(`Disconnect ${machine}`)).click({ timeout });
      const other = machines.getByRole("button", { name: /^Other machines \(/ }), connect = machines.getByRole("button", exact(`Connect ${machine}`));
      await other.waitFor({ timeout });
      if (!await connect.isVisible()) await other.click({ timeout });
      await until(async () => await connect.isEnabled() && await connect.getAttribute("aria-disabled") !== "true", minutes);
      await connect.click({ timeout });
      await machines.getByRole("button", exact(`Disconnect ${machine}`)).waitFor({ timeout });
      await close();
    },
    async decide(machine: string, command: string, answer: "Deny" | "Yes" | "Yes always") {
      await card(machine).waitFor({ timeout: 3 * minutes });
      if (await card(machine).count() !== 1) throw new Error("More than one question");
      if ((await card(machine).locator("pre").innerText()).trim() !== command) throw new Error("The card shows another command");
      await card(machine).getByRole("button", exact(answer)).click({ timeout });
      await card(machine).waitFor({ state: "hidden", timeout: 30_000 });
    },
    settingsRow,
    row: (machine: string) => settingsRow(machine).locator("xpath=ancestor::*[contains(., 'Linux') or contains(., 'macOS') or contains(., 'Windows')][1]"),
    async choose(machine: string, action: "Ask each time" | "Remove") {
      await settingsRow(machine).click({ timeout });
      await page.getByRole("menuitem", exact(action)).click({ timeout });
      if (action !== "Remove") return;
      const question = page.getByRole("dialog");
      await question.getByRole("button", exact("Remove")).click({ timeout });
      await question.waitFor({ state: "hidden", timeout });
      await settingsRow(machine).waitFor({ state: "detached", timeout });
    },
  };
}

/** Opens the workspace from Home, in whichever organization lists it. */
export async function openCloudWorkspace(page: Page, title: string, picture?: (name: string) => Promise<unknown>) {
  const card = page.getByRole("button", { name: new RegExp(`^Open (workspace )?${title.replace(/[^\w -]/g, ".")}(,|$)`) }).filter({ visible: true }).first();
  const back = page.getByRole("button", exact("Back")), home = page.getByRole("button", exact("Home"));
  if (await back.isVisible()) await back.click({ timeout });
  const appears = async () => {
    if (await home.isVisible()) await home.click({ timeout });
    return card.waitFor({ timeout: 5_000 }).then(() => true, () => false);
  };
  for (let index = 0; !await appears(); index++) {
    await page.getByRole("button", exact("Switch organization")).first().click({ timeout });
    const owners = page.locator("[data-organization-rows]").getByRole("menuitem");
    await owners.first().waitFor({ timeout });
    if (index >= await owners.count()) {
      const cards = await page.getByRole("button", { name: /^Open / }).filter({ visible: true }).count();
      throw new Error(`No organization lists the Cloud workspace. ${index} organizations, ${cards} workspaces on screen`);
    }
    await picture?.(`organization ${"abcdefgh"[index]}`);
    await owners.nth(index).click({ timeout });
  }
  await card.click({ timeout });
  await page.getByRole("button", { name: /, Cloud workspace(,|$)/ }).filter({ visible: true }).first().waitFor({ timeout: minutes });
}

/** Sends one message a person could have typed, and gives the word its agent ends with. */
async function ask(page: Page, machine: string, command: string) {
  const word = "finished-" + randomBytes(5).toString("hex"), editor = page.locator('[data-composer-ask] [contenteditable="true"]:visible');
  await editor.click({ timeout });
  await page.keyboard.insertText(`Call RunLocalCommand exactly once, with device "${machine}" and this exact command, unchanged: ${command} `
    + `Set no working directory. Run nothing else, also not when it is declined or fails. Then answer with one word only: ${word}`);
  await page.keyboard.press("Enter");
  return () => page.locator("[data-agent-message]").getByText(word, { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 4 * minutes });
}
function command() {
  const text = randomBytes(8).toString("hex"), file = `zeros-live-${text}.txt`;
  // The same in a POSIX shell and in PowerShell.
  return { command: `echo ${text} > ${file}`, file, text };
}

async function oneComputer(page: Page, name: string, files: Handover, workspace: string, stage: (step: string) => void, reached: (step: Step) => void, picture: (name: string) => Promise<unknown>) {
  const clicks = connectClicks(page);
  const tell = (told: Told) => files.write(toComputer(name), told);
  const heard = async (wait = 5 * minutes) => {
    const said = await files.take<Said>(toApp(name), AbortSignal.timeout(wait));
    if (said.failed) throw new Error(`The computer: ${said.failed}`);
    return said;
  };
  const at = (step: Step) => { stage(`${name}: ${step}`); reached(step); };
  const machine = (await heard(40 * minutes)).ready!;
  at("ready");
  let open = true;
  try {
    await openCloudWorkspace(page, workspace, picture);
    tell({ do: "connect", line: await clicks.add() });
    const shown = await clicks.compares(), { code } = await heard();
    const same = !!code && code.replace(/\s/g, "") === shown.code && shown.name === machine;
    tell({ do: "compared", same });
    await picture(`${name} compared`);
    if (!same) { await clicks.cancel(); throw new Error("The two codes or names differ"); }
    await clicks.match();
    if ((await heard()).serving !== machine) throw new Error("The computer serves under another name");
    await clicks.added(machine);
    at("paired");

    const inTerminal = async (answer: "yes" | "no") => {
      const one = command();
      tell({ do: "answer", with: answer, ...one });
      const finished = await ask(page, machine, one.command);
      await clicks.card(machine).waitFor({ timeout: 3 * minutes });
      await picture(`${name} asked, answered ${answer} there`);
      await heard();
      await clicks.card(machine).waitFor({ state: "hidden", timeout: 30_000 });
      if (answer === "yes") return finished();
      // After a refusal a real agent may answer in its own words. What counts is that the row says so and the turn ends.
      await page.getByText("Denied", { exact: true }).filter({ visible: true }).last().waitFor({ timeout: minutes });
      await until(async () => !await page.getByRole("button", { name: "Stop agent", exact: true }).filter({ visible: true }).count(), 4 * minutes);
    };
    const inApp = async (answer: "Yes" | "Yes always") => {
      const one = command();
      tell({ do: "watch", for: answer === "Yes" ? "yes" : "always", ...one });
      const finished = await ask(page, machine, one.command);
      // Both places show it before one answers.
      if (!(await heard()).asked) throw new Error("The terminal never asked");
      await clicks.decide(machine, one.command, answer);
      await heard();
      await finished();
    };
    await inTerminal("yes");
    at("terminal");
    await inApp("Yes");
    at("app");
    await inApp("Yes always");
    at("always");

    const alone = command();
    tell({ do: "watch", for: "always", ...alone });
    let asked = false;
    const finished = await ask(page, machine, alone.command);
    const looking = heard().then(said => { if (said.asked) throw new Error("It asked although it is always allowed"); });
    let over = false;
    void looking.finally(() => { over = true; }).catch(() => {});
    await until(async () => { asked ||= await clicks.card(machine).isVisible(); return over; }, 5 * minutes);
    await looking;
    if (asked) throw new Error("The app asked although it is always allowed");
    await finished();
    at("unasked");

    await showMachines(page);
    await clicks.row(machine).getByText(/· Always allowed$/).waitFor({ timeout: minutes });
    await picture(`${name} always allowed`);
    await clicks.choose(machine, "Ask each time");
    await until(async () => !/Always allowed/.test(await clicks.row(machine).innerText()), minutes);
    at("asks again");

    await openCloudWorkspace(page, workspace);
    await clicks.reconnect(machine);
    at("reconnected");
    await inTerminal("no");
    at("declined");

    tell({ do: "restart" });
    await heard();
    await inTerminal("yes");
    at("restarted");

    await showMachines(page);
    await clicks.choose(machine, "Remove");
    tell({ do: "removed" });
    open = false;
    await heard();
    at("removed");
  } catch (error) {
    await picture(`${name} at the failure`);
    throw error;
  } finally {
    // What a failed run leaves is taken away by the same click.
    if (open) {
      await page.keyboard.press("Escape").catch(() => {});
      await showMachines(page).then(async () => { if (await clicks.settingsRow(machine).isVisible()) await clicks.choose(machine, "Remove"); }).catch(() => {});
      tell({ do: "stop" });
    }
  }
}

/** One computer after another: one that fails costs only itself. */
export async function connectFromCloudChat(input: { page: Page; files: Handover; computers: readonly string[]; workspace: string; stage(step: string): void; picture(name: string): Promise<unknown> }) {
  const outcomes: Outcome[] = [];
  for (const name of input.computers) {
    const outcome: Outcome = { name, ok: false, step: "not available" };
    outcomes.push(outcome);
    try {
      await oneComputer(input.page, name, input.files, input.workspace, input.stage, step => { outcome.step = step; }, input.picture);
      outcome.ok = true;
      outcome.step = STEPS.at(-1)!;
    } catch (error) {
      outcome.reason = String(error instanceof Error ? error.message : error).split("\n")[0]!.slice(0, 200);
      input.stage(`${name}: stopped after ${outcome.step}: ${outcome.reason}`);
      await input.picture(`${name} stopped`);
    }
  }
  return outcomes;
}
