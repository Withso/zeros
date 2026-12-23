// The owner's own clicks and what their window draws, in a build that has the
// screens. The same code drives the installed app and the rehearsal's browser.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";

export type Sight = "the member's waiting message" | "the pause" | "who sent the running message" | "why the push stopped";
export type Press = "Stop" | "Resume" | "Push";
export interface Hands {
  /** Finds the workspace in the sidebar, in whichever organization lists it, and opens it. */
  open(name: string): Promise<void>;
  /** False: this build has nothing on screen for it. Something wrong on screen throws. */
  sees(sight: Sight, expected: { name: string; text: string }): Promise<boolean>;
  /** False: this build has no such button. */
  press(button: Press): Promise<boolean>;
}

const BUTTONS: Record<Press, string | RegExp> = { Stop: "Stop agent", Resume: "Resume", Push: /^Push/ };

export function handsAt(page: Page, picture?: (name: string) => Promise<unknown>): Hands {
  const card = () => page.locator("[data-queued-messages]").filter({ has: page.locator("[data-queued-id]") });
  const appears = (what: ReturnType<Page["locator"]>, timeout: number) => what.first().waitFor({ timeout }).then(() => true, () => false);
  return {
    async open(name) {
      const row = page.getByRole("button", { name: new RegExp(`^Open workspace ${name.replace(/[^\w -]/g, ".")}(,|$)`) }).first();
      const back = page.getByRole("button", { name: "Back", exact: true });
      if (await back.isVisible()) await back.click();
      for (let index = 0; !await appears(row, 2_000); index++) {
        await page.getByRole("button", { name: "Switch organization" }).first().click();
        const organizations = page.locator("[data-organization-rows]").getByRole("menuitem");
        if (index >= await organizations.count()) {
          await page.keyboard.press("Escape");
          await picture?.("no row");
          const rows = await page.getByRole("button", { name: /^Open workspace / }).evaluateAll(found => found.map(row => (row as unknown as { ariaLabel: string }).ariaLabel));
          throw new Error(`No organization lists the workspace, only ${rows.length}: ${rows.join("; ")}`);
        }
        await organizations.nth(index).click();
      }
      await row.click();
      await page.locator("[data-remote-chat-dock]").waitFor({ timeout: 20_000 });
    },
    async sees(sight, { name, text }) {
      await page.waitForTimeout(300);
      await picture?.(sight);
      if (sight === "who sent the running message") {
        await page.locator("[data-checkpoint-id]").getByText(text, { exact: true }).last().waitFor({ timeout: 20_000 });
        return await appears(page.locator("[data-prompt-sender]").filter({ hasText: name }), 3_000);
      }
      if (sight === "why the push stopped") {
        await page.getByText(/Zeros could not check your GitHub access/).first().waitFor({ timeout: 30_000 });
        return true;
      }
      await card().getByText(text).first().waitFor({ timeout: 20_000 });
      if (sight === "the pause") await card().getByText("Paused by you").waitFor({ timeout: 10_000 });
      else if ((await card().locator("[data-queued-sender]").first().innerText()).trim() !== name) throw new Error("The waiting message names someone else.");
      return true;
    },
    async press(button) {
      if (button === "Push") {
        await page.getByText("Changes", { exact: true }).first().click();
        await picture?.("before Push");
      }
      const found = page.getByRole("button", { name: BUTTONS[button], ...(typeof BUTTONS[button] === "string" && { exact: true }) }).first();
      if (!await appears(found, 5_000)) return false;
      await found.click();
      return true;
    },
  };
}

export function picturesOf(page: Page, folder: string) {
  mkdirSync(folder, { recursive: true });
  return (name: string) => page.screenshot({ path: join(folder, `${name.replace(/[^a-z]+/gi, "-")}.png`) }).catch(() => {});
}

/** The staff switch in Settings, as a person turns it on. */
export async function turnOnRemote(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).last().click();
  await page.getByText("Internal", { exact: true }).first().click();
  const toggle = page.getByRole("switch", { name: "Remote workspaces" });
  if (await toggle.getAttribute("aria-checked") !== "true") await toggle.click();
  await page.getByRole("button", { name: "Back", exact: true }).click();
}
