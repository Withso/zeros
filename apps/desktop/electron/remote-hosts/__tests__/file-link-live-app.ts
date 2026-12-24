// The live run of linked files: a person at a Mac with two Cloud workspaces of
// one repository. They link a folder from its menu, see a change arrive and one
// file that isn't copied named, and remove the link. Only clicks, keys and what
// is on screen; what is in a workspace is read in its own terminal.
import { randomBytes } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { openCloudWorkspace } from "./connect-live-app";
import { machineClicks } from "./machine-clicks";
import { exact, until } from "./own-mac-proof";

const timeout = 20_000, minutes = 60_000;
/** Every step in order, for the report. */
export const FILE_LINK_STEPS = ["prepared", "linked", "copied", "change arrived", "named", "listed", "paused", "resumed", "removed", "done"] as const;
export type FileLinkOutcome = { ok: boolean; step: (typeof FILE_LINK_STEPS)[number] | "not available"; reason?: string };

/** `workspace` has the files, `other` gets them. Both are titles, as Home shows them. */
export async function linkFilesBetweenWorkspaces(input: { page: Page; workspace: string; other: string; stage(step: string): void; picture(name: string): Promise<unknown> }): Promise<FileLinkOutcome> {
  const { page, workspace, other, stage, picture } = input, outcome: FileLinkOutcome = { ok: false, step: "not available" };
  const at = (step: (typeof FILE_LINK_STEPS)[number]) => { stage(step); outcome.step = step; };
  const clicks = machineClicks(page), run = randomBytes(5).toString("hex"), folder = `zeros-live-${run}`;
  const identity = page.getByRole("button", { name: /, Cloud workspace(,|$)/ }).filter({ visible: true }).first();
  const panel = page.getByRole("dialog", exact("Cloud workspace details")), section = panel.getByRole("region", exact("Linked files"));
  const said = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true }).first().waitFor({ timeout });
  /** Opens a workspace, waits until it runs, and gives a new terminal in it. */
  const terminal = async (title: string) => {
    await openCloudWorkspace(page, title);
    let shell: Awaited<ReturnType<typeof clicks.terminal>> | undefined, why: unknown;
    await until(async () => { shell = await clicks.terminal().catch(error => { why = error; return undefined; }); return !!shell; }, 6 * minutes)
      .catch(() => { throw new Error(`No terminal in ${title}: ${String(why).split("\n")[0]}`); });
    let turn = 0;
    /** Runs one line and waits until it succeeded. The word it prints isn't in what was typed. */
    return async (line: string, wait = timeout) => {
      const number = 1_000 * ++turn;
      await shell!.type(`${line} && echo ${run}-$((${number}+7))`);
      await page.locator(".xterm").filter({ visible: true }).last().locator(".xterm-rows").getByText(`${run}-${number + 7}`).first().waitFor({ timeout: wait })
        .catch(() => { throw new Error(`Not so in ${title}: ${line.replaceAll(folder, "the folder").slice(0, 80)}`); });
    };
  };
  const details = async () => {
    if (!await panel.isVisible()) await identity.click({ timeout });
    await section.waitFor({ timeout: minutes });
  };
  const close = async () => { if (await panel.isVisible()) await page.keyboard.press("Escape"); await panel.waitFor({ state: "hidden", timeout }); };
  /** The row of this link: this account may have others. */
  const row = (): Locator => section.getByRole("listitem").filter({ hasText: folder });
  const choose = async (action: string) => {
    await row().getByRole("button", { name: /^More actions for / }).click({ timeout });
    await page.getByRole("menuitem", exact(action)).click({ timeout });
  };
  const has = (file: string, text: string) => `[ "$(cat ${folder}/${file})" = ${text} ]`, waits = (file: string, text: string) => `until ${has(file, text)}; do sleep 2; done`;
  let made = false;
  const clean = async () => {
    for (const title of [workspace, other]) await (await terminal(title))(`rm -rf ${folder}`);
    made = false;
  };
  try {
    const theirs = await terminal(other);
    made = true;
    await theirs(`mkdir -p ${folder} && printf theirs > ${folder}/both.txt`);
    const name = (await identity.getAttribute("aria-label"))!.split(",")[0]!;
    const mine = await terminal(workspace);
    await mine(`mkdir -p ${folder}/deep && printf one-${run} > ${folder}/deep/a.txt && printf mine > ${folder}/both.txt && printf secret > ${folder}/.env`);
    const source = (await identity.getAttribute("aria-label"))!.split(",")[0]!;
    at("prepared");

    await clicks.tab("Files");
    const item = page.locator(`[data-item-path="${folder}/"]`).filter({ visible: true }).first();
    await item.waitFor({ timeout: minutes });
    await item.click({ button: "right", timeout });
    await page.getByRole("menuitem", exact("Link to workspace…")).waitFor({ timeout });
    await picture("menu");
    await page.getByRole("menuitem", exact("Link to workspace…")).click({ timeout });
    const dialog = page.getByRole("dialog", exact(`Link ${folder}`)), choice = dialog.getByRole("combobox", exact("Workspace"));
    await choice.waitFor({ timeout });
    const label = `${name} · ${other}`;
    if ((await choice.innerText()).trim() !== label) {
      await choice.click({ timeout });
      await page.getByRole("option", exact(label)).click({ timeout });
    }
    await picture("dialog");
    await dialog.getByRole("button", exact("Link")).click({ timeout });
    await dialog.waitFor({ state: "hidden", timeout });
    await said(`Linked to ${name}`);
    at("linked");

    const there = await terminal(other);
    await there(waits("deep/a.txt", `one-${run}`), 5 * minutes);
    await there(`${has("both.txt", "theirs")} && [ ! -e ${folder}/.env ]`);
    at("copied");
    await (await terminal(workspace))(`printf two-${run} > ${folder}/deep/a.txt`);
    const again = await terminal(other);
    await again(waits("deep/a.txt", `two-${run}`), 5 * minutes);
    at("change arrived");
    await details();
    await row().getByText(new RegExp(`^From ${source}( · .+)?$`)).waitFor({ timeout });
    await close();

    await openCloudWorkspace(page, workspace);
    await details();
    await row().getByText(label === name ? `To ${name}` : `To ${label}`, { exact: true }).waitFor({ timeout });
    await row().getByRole("button", exact(`1 file changed in ${name}`)).waitFor({ timeout: 3 * minutes });
    await picture("section");
    at("named");

    await choose("Show files…");
    const list = page.getByRole("dialog", exact("Linked files")), left = list.getByRole("region", exact("Not copied")).getByRole("listitem");
    await left.first().waitFor({ timeout });
    if ((await left.allInnerTexts()).map(text => text.replace(/\s+/g, " ").trim()).join() !== `${folder}/both.txt Changed in ${name}`) throw new Error("The list names something else");
    await list.getByRole("button", exact(`Remove ${folder}`)).waitFor({ timeout });
    await picture("files");
    await page.keyboard.press("Escape");
    await list.waitFor({ state: "hidden", timeout });
    // The details are open again.
    await section.waitFor({ timeout });
    at("listed");

    await choose("Pause");
    await row().getByText("Paused").waitFor({ timeout });
    at("paused");
    await choose("Resume");
    await row().getByRole("button", exact(`1 file changed in ${name}`)).waitFor({ timeout: 3 * minutes });
    at("resumed");
    await choose("Remove");
    await said("Link removed. The files stay.");
    await row().waitFor({ state: "detached", timeout });
    await close();
    at("removed");

    await (await terminal(other))(`${has("deep/a.txt", `two-${run}`)} && ${has("both.txt", "theirs")}`);
    await clean();
    at("done");
    outcome.ok = true;
  } catch (error) {
    outcome.reason = String(error instanceof Error ? error.message : error).split("\n")[0]!.slice(0, 200);
    stage(`stopped after ${outcome.step}: ${outcome.reason}`);
    await picture("at the failure");
    // What a failed run leaves is taken away by the same clicks.
    for (let tries = 0; tries < 2; tries++) await page.keyboard.press("Escape").catch(() => {});
    await openCloudWorkspace(page, workspace).then(details).then(async () => { if (await row().count()) await choose("Remove"); }).then(close).catch(() => {});
    if (made) await clean().catch(() => stage(`the folder ${folder} is left`));
  }
  return outcome;
}
