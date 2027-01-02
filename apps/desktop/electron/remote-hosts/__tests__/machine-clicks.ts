// What a person clicks to use a workspace on another computer, for the walk
// in a browser and for the packaged app. Everything is looked for in the
// panel it belongs to, and only where it is visible: what was open before
// stays in the page, hidden.
import type { Locator, Page } from "@playwright/test";
import { EDITED, promptFor } from "./scripted-opencode-model";

/** What the scripted agent writes, whichever computer it runs on. */
export const CONTENT = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/;
/** Shown for a push where Zeros has no GitHub App to ask. */
export const GITHUB_ANSWER = /Zeros could not check your GitHub access/;
export const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A machine in Settings that has a drawer, by how it stands. What is new there can follow. */
export const machineRow = (page: Page, state: "Online" | "Offline" | "No access") => page.locator('[aria-haspopup="dialog"]').filter({ hasText: new RegExp(`${state}( · .*)?$`) });
/** Something in the drawer that this row opens. "Forget" and "Remove from account" ask first. After the others the list is read again. */
export async function chooseInDrawer(page: Page, row: Locator, action: "Connect" | "Disconnect" | "Forget" | "Remove from account") {
  const drawer = page.locator("[data-side-drawer]"), named = (name: string | RegExp) => ({ name, ...(typeof name === "string" && { exact: true }) });
  await row.click();
  if (action === "Forget" || action === "Remove from account") return drawer.getByRole("button", named(new RegExp(`^${action}: `))).click();
  if (action === "Connect") await drawer.getByRole("button", named(action)).click();
  else {
    await drawer.locator("header").getByRole("button", named(/^More actions for /)).click();
    await page.getByRole("menuitem", named(action)).click();
  }
  await drawer.getByRole("button", named("Close")).click();
}

export function machineClicks(page: Page) {
  const seen = (locator: Locator) => locator.filter({ visible: true }).last();
  const button = (name: string | RegExp) => page.getByRole("button", { name, ...(typeof name === "string" && { exact: true }) }).filter({ visible: true }).first();
  const tab = (name: string) => page.getByText(name, { exact: true }).filter({ visible: true }).first().click();
  const panel = (type: string) => seen(page.locator(`[data-workbench-frame=${type}]`));
  const chat = (text: string) => seen(page.locator("[data-checkpoint-id]").getByText(text, { exact: true }));
  const appears = (locator: Locator, timeout: number) => locator.waitFor({ timeout }).then(() => true, () => false);
  const line = (machine: string) => page.locator('[aria-haspopup="dialog"]').filter({ has: page.getByText(machine, { exact: true }) });
  /** One that is added in its row has a menu there, and no drawer. */
  const unadded = (machine: string) => page.getByRole("button", { name: `More actions for ${machine}`, exact: true }).locator("xpath=ancestor::*[contains(., 'Not added on this Mac')][1]");
  const row = (machine: string, title: string) => page.getByRole("button", { name: `Open workspace ${title}, ${machine}`, exact: true });
  const leave = async () => { if (await button("Back").isVisible()) await button("Back").click(); };
  const clicks = {
    button, tab, panel, chat, row, leave, line, unadded,
    async openMachines() {
      await page.getByRole("button", { name: "Settings", exact: true }).last().click();
      await tab("Machines");
      await button("Add machine").waitFor();
    },
    /** Pastes what the other computer showed, and returns the code to type there. */
    async startAdding(invitation: string) {
      await button("Add machine").click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("textbox", { name: "Invitation" }).fill(invitation);
      await dialog.getByRole("button", { name: "Continue", exact: true }).click();
      await dialog.getByText("It asks for the code before this Mac gets access.").waitFor({ timeout: 30_000 });
      return (await dialog.locator(".font-mono").innerText()).replace(/\s/g, "");
    },
    /** Adds one's own computer from its row. */
    addOwn: (machine: string) => button(`Add ${machine}`).click(),
    added: (timeout: number) => page.getByRole("dialog").waitFor({ state: "hidden", timeout }),
    async reads(machine: string, state: "Online" | "Offline" | "No access", timeout: number) { await line(machine).getByText(new RegExp(`^(This Mac · )?${state}( · |$)`)).waitFor({ timeout }); },
    choose: (machine: string, action: "Connect" | "Disconnect" | "Forget") => chooseInDrawer(page, line(machine), action),
    /** Opens Create on that machine, under whichever owner lists it. */
    async createOn(machine: string, withAgent = true) {
      await leave();
      if (!await page.locator("[data-remote-create]").isVisible()) await button(/^(Create|New workspace|Create workspace)/).click();
      for (let owner = 0; ; owner++) {
        await button("Run on").click();
        const item = page.getByRole("menuitem").filter({ hasText: new RegExp(`^${escaped(machine)}`) }).first();
        await item.waitFor();
        if (await item.getAttribute("aria-disabled") !== "true") { await item.click(); break; }
        const why = await item.innerText();
        await page.keyboard.press("Escape");
        await button("Switch organization").click();
        const owners = page.locator("[data-organization-rows]").getByRole("menuitem");
        if (owner >= await owners.count()) throw new Error(`Nothing can be created there: ${why.replace(/\s+/g, " ")}`);
        await owners.nth(owner).click();
      }
      await page.locator("[data-remote-create]").waitFor();
      if (withAgent) await button(/^Model: OpenCode/).waitFor({ timeout: 30_000 });
    },
    async create(text: string) {
      await page.locator("[data-remote-create]").getByRole("textbox").fill(text);
      await page.locator("[data-remote-create]").getByRole("button", { name: "Create", exact: true }).click();
      await seen(page.locator("[data-permission-card]")).waitFor({ timeout: 60_000 });
    },
    async approve() {
      const card = seen(page.locator("[data-permission-card]"));
      await card.getByRole("button", { name: /^(Approve once|Yes)\b/ }).click({ timeout: 40_000 });
      await card.waitFor({ state: "hidden" });
    },
    async send(text: string) {
      await seen(page.getByRole("textbox", { name: "Message" })).fill(text);
      await button(/^(Send|Queue) message$/).click();
      await chat(text).waitFor({ timeout: 20_000 });
    },
    /** Returns what the agent wrote, as the diff shows it. */
    async diff() {
      await tab("Changes");
      await panel("changes").getByText(EDITED, { exact: true }).first().waitFor({ timeout: 15_000 });
      const shown = panel("changes").getByText(CONTENT).first();
      await shown.waitFor({ timeout: 15_000 });
      return CONTENT.exec(await shown.innerText())![0];
    },
    /** A new terminal, with the keyboard in it. */
    async terminal() {
      // The tools' own "+", beside Files, Changes and Agents.
      await seen(page.getByRole("button", { name: /tab|tool/i }).filter({ has: page.locator("svg.lucide-plus") })).click();
      const choice = page.getByRole("menuitem", { name: /Terminal/ }).or(page.getByRole("option", { name: /Terminal/ })).first();
      if (!await appears(choice, 4_000)) {
        const offered = (await page.getByRole("menuitem").or(page.getByRole("option")).allInnerTexts()).join(", ").replace(/\n/g, " ");
        await page.keyboard.press("Escape");
        throw new Error(`Offered: ${offered || "nothing"}`);
      }
      await choice.click();
      const screen = seen(page.locator(".xterm"));
      await screen.waitFor({ timeout: 15_000 });
      await screen.locator(".xterm-rows").getByText(/\S/).first().waitFor({ timeout: 20_000 });
      await screen.click();
      return {
        async type(text: string) { await page.keyboard.type(text); await page.keyboard.press("Enter"); },
        shows: (text: string | RegExp) => screen.locator(".xterm-rows").getByText(text).first().waitFor({ timeout: 20_000 }),
      };
    },
    async commit() {
      await tab("Changes");
      await button("Commit").click();
      await chat("Commit all changes.").waitFor({ timeout: 20_000 });
      await clicks.approve();
      await button("Push").waitFor({ timeout: 40_000 });
    },
    /** `asked`: the system's question, which comes before anything reaches GitHub. */
    async push(asked: () => Promise<void>) {
      await button("Push").click();
      await asked();
      const answer = page.getByText(GITHUB_ANSWER).first();
      await answer.waitFor({ timeout: 40_000 });
      return async () => { await page.locator("[data-sonner-toast]").filter({ has: answer }).getByRole("button", { name: "Dismiss" }).first().click(); await answer.waitFor({ state: "hidden" }); };
    },
    async save(text: string) {
      await tab("Files");
      await seen(page.locator(`[data-item-path="${EDITED}"]`)).click();
      if (await appears(button("Show code"), 3_000)) await button("Show code").click();
      const editor = seen(page.locator(".cm-content[contenteditable=true]"));
      await editor.click();
      await editor.press("ControlOrMeta+a");
      await page.keyboard.insertText(text);
      await editor.press("ControlOrMeta+s");
      await tab("Changes");
      await panel("changes").getByText(text, { exact: true }).first().waitFor({ timeout: 20_000 });
    },
    async discard(text: string) {
      const file = panel("changes").locator(`[data-change-file="${EDITED}"]`).first();
      await file.hover();
      await file.locator('[title="Discard"],[aria-label="Discard"]').first().click();
      await page.getByRole("dialog").getByRole("button", { name: /^Discard/ }).click();
      await panel("changes").getByText(text, { exact: true }).first().waitFor({ state: "hidden", timeout: 20_000 });
    },
    async setup() {
      await tab("Setup");
      await button("Run setup").click();
      await button("Stop setup").click({ timeout: 20_000 });
      await button("Rerun setup").waitFor({ timeout: 20_000 });
    },
    async run(output: string) {
      await seen(page.getByRole("button", { name: /tab|tool/i }).filter({ has: page.locator("svg.lucide-plus") })).click();
      await page.getByLabel("Environment", { exact: true }).hover();
      await page.getByRole("menuitem", { name: "Run", exact: true }).click();
      await button("Start Run").click();
      await seen(page.getByText(output)).waitFor({ timeout: 20_000 });
      await button(/^Stop Run/).click();
      await seen(page.getByText("Last run was stopped before it finished.")).waitFor({ timeout: 20_000 });
    },
  };
  return clicks;
}
export type MachineClicks = ReturnType<typeof machineClicks>;
/** What a workspace is called after its first message. */
export const TITLE = promptFor("allow");
