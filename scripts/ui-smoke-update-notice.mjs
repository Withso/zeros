// The real update notice over a native bridge double. macOS gives the click that brings Zeros to the front to no page:
// main tells where it was (electron/first-press.ts), and only the notice's own buttons act on it.
import { expect } from "@playwright/test";

export async function runUpdateNoticeSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${harnessBase}/harness-update-notice.html`);
  const restart = page.getByRole("button", { name: "Restart", exact: true });
  await expect(restart).toBeVisible();
  const middle = async (locator) => {
    const box = await locator.boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const installs = () => page.evaluate(() => window.updateNotice.calls.filter((call) => call === "updater_install").length);
  const firstPress = (down, up = down) => page.evaluate((press) => window.updateNotice.firstPress(press), { down, up });
  // The notice slides in.
  await page.waitForTimeout(600);
  const on = await middle(restart), menu = page.getByRole("button", { name: "Menu" });

  await firstPress(await middle(menu));
  await firstPress(on, { x: on.x, y: on.y - 60 });
  await firstPress({ x: 300, y: 300 });
  await expect(page.getByRole("menu")).toHaveCount(0);
  check("update-notice: the click that brings Zeros forward does nothing beside the notice", (await installs()) === 0);

  await menu.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await firstPress(on);
  check("update-notice: nor under an open menu", (await installs()) === 0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  await firstPress(on);
  await expect(page.getByText("Restarting to update")).toBeVisible();
  check("update-notice: on Restart it restarts", (await installs()) === 1);
  check("update-notice: no page errors", errors.length === 0, errors.join("; "));
}
