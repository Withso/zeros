// The live run of a command in another Cloud workspace: a person at a Mac, a
// chat in one workspace, and a second one that sleeps. Only clicks, keys and
// what is on screen.
import { createHash, randomBytes } from "node:crypto";
import type { Page } from "@playwright/test";
import { openCloudWorkspace } from "./connect-live-app";
import { exact, until } from "./own-mac-proof";

const timeout = 20_000, minutes = 60_000;
/** Every step in order, for the report. */
export const WORKSPACE_STEPS = ["asleep", "declined", "still asleep", "woken", "output", "asleep again", "stopped", "done"] as const;
export type WorkspaceOutcome = { ok: boolean; step: (typeof WORKSPACE_STEPS)[number] | "not available"; reason?: string };

/** What only the command's own output can tell: no agent works it out from the message. */
const proof = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const printed = (text: string) => `$(printf %s ${text} | sha256sum | cut -c1-16)`;

/** `workspace` holds the chat, `other` runs the commands. Both are titles, as Home shows them. */
export async function commandInOtherWorkspace(input: { page: Page; workspace: string; other: string; stage(step: string): void; picture(name: string): Promise<unknown> }): Promise<WorkspaceOutcome> {
  const { page, workspace, other, stage, picture } = input, outcome: WorkspaceOutcome = { ok: false, step: "not available" };
  const at = (step: (typeof WORKSPACE_STEPS)[number]) => { stage(step); outcome.step = step; };
  const visible = (text: string | RegExp) => page.getByText(text, typeof text === "string" ? { exact: true } : {}).filter({ visible: true });
  const identity = page.getByRole("button", { name: /, Cloud workspace(,|$)/ }).filter({ visible: true }).first();
  const panel = page.getByRole("dialog", exact("Cloud workspace details")), status = panel.getByRole("status").first();
  const stop = page.getByRole("button", exact("Stop agent")).filter({ visible: true });
  const over = () => until(async () => !await stop.count(), 4 * minutes);
  const details = async (work: () => Promise<unknown>) => {
    await openCloudWorkspace(page, other);
    await identity.click({ timeout });
    await status.waitFor({ timeout });
    await work();
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden", timeout });
  };
  const sleeps = (ms: number) => until(async () => (await status.innerText()).trim() === "Sleeping", ms);
  const putToSleep = () => details(async () => {
    const button = panel.getByRole("button", exact("Stop workspace"));
    // Opening one that sleeps wakes it, and it has no Stop until it runs.
    await until(() => button.isVisible(), 6 * minutes);
    await button.click({ timeout });
    await sleeps(3 * minutes);
  });
  let asked = 0;
  const ask = async (name: string, command: string, shown: string) => {
    const word = "finished-" + randomBytes(5).toString("hex"), editor = page.locator('[data-composer-ask] [contenteditable="true"]:visible');
    await editor.click({ timeout });
    await page.keyboard.insertText(`Call RunLocalCommand exactly once, with workspace "${name}" and this exact command, unchanged: ${command} `
      + `Set no working directory. Run nothing else, also not when it is declined or fails. Then answer with one line only: ${word} and after a space the last line the command printed`);
    await page.keyboard.press("Enter");
    const card = page.getByRole("group", { name: new RegExp(`^Run a command in ${name}( · .+)?$`) }).filter({ visible: true });
    await card.waitFor({ timeout: 3 * minutes });
    if (await card.count() !== 1) throw new Error("More than one question");
    if ((await card.locator("pre").innerText()).trim() !== command) throw new Error("The card shows another command");
    if (!(await card.innerText()).includes(other)) throw new Error("The card doesn't name the workspace's title");
    // The first message after opening a Cloud chat shows only the clock until its turn ends: an older fault with a fix of its own.
    const waits = await visible("Waiting for approval").last().waitFor({ timeout }).then(() => true, () => false);
    stage(`says that it waits: ${waits}`);
    const first = !asked++;
    if (!waits && !first) throw new Error("The chat doesn't say that the command waits");
    await picture(shown);
    return {
      asleep: async () => { if (!(await card.innerText()).includes("Asleep. It wakes for this.")) throw new Error("The card doesn't say that the workspace sleeps"); },
      async decide(answer: "Deny" | "Yes") {
        await card.getByRole("button", exact(answer)).click({ timeout });
        await card.waitFor({ state: "hidden", timeout: 30_000 });
      },
      says: (line: string) => page.locator("[data-agent-message]").filter({ hasText: new RegExp(`${word}\\W+${line}`) }).filter({ visible: true }).first().waitFor({ timeout: 7 * minutes }),
    };
  };
  const waking = (name: string) => visible(`Waking ${name}`).last();

  const run = randomBytes(6).toString("hex"), file = (which: string) => `zeros-live-${run}-${which}.txt`;
  try {
    await putToSleep();
    const name = (await identity.getAttribute("aria-label"))!.split(",")[0]!;
    at("asleep");

    await openCloudWorkspace(page, workspace);
    const refused = await ask(name, `touch ${file("no")}`, "asked while it sleeps");
    await refused.asleep();
    await refused.decide("Deny");
    // A real agent answers a refusal in its own words. What counts is that the row says so and the turn ends.
    await visible("Denied").last().waitFor({ timeout: minutes });
    await over();
    at("declined");

    const wanted = await ask(name, `echo run >> ${file("yes")}; sleep 20; echo ${printed(run)}-$(wc -l < ${file("yes")})`, "asked again");
    // The question tells: opening the workspace to look would wake it.
    await wanted.asleep();
    at("still asleep");
    await wanted.decide("Yes");
    await waking(name).waitFor({ timeout: 30_000 });
    await picture("waking");
    at("woken");
    // The command takes 20 seconds, and the row says "Waking" only until it starts.
    await waking(name).waitFor({ state: "hidden", timeout: 6 * minutes });
    const started = Date.now();
    await wanted.says(`${proof(run)}-1`);
    if (Date.now() - started < 10_000) throw new Error("The row said that it wakes while the command ran");
    await over();
    await picture("answered");
    at("output");

    await putToSleep();
    at("asleep again");
    await openCloudWorkspace(page, workspace);
    const stopped = await ask(name, `touch ${file("stopped")}`, "asked, then stopped");
    await stopped.decide("Yes");
    await waking(name).waitFor({ timeout: 30_000 });
    await stop.first().click({ timeout });
    await over();
    await waking(name).waitFor({ state: "hidden", timeout });
    at("stopped");

    // What ran leaves a file, so the workspace itself tells: one of three, and that one once.
    const last = await ask(name, `echo ${printed(`${run}-end`)}-$(ls zeros-live-${run}-*.txt | wc -l)-$(wc -l < ${file("yes")}); rm -f zeros-live-${run}-*.txt`, "looks what ran");
    await last.decide("Yes");
    await last.says(`${proof(`${run}-end`)}-1-1`);
    await over();
    at("done");
    outcome.ok = true;
  } catch (error) {
    outcome.reason = String(error instanceof Error ? error.message : error).split("\n")[0]!.slice(0, 200);
    stage(`stopped after ${outcome.step}: ${outcome.reason}`);
    await picture("at the failure");
    await page.keyboard.press("Escape").catch(() => {});
    if (await stop.count()) await stop.first().click({ timeout }).catch(() => {});
  }
  return outcome;
}
