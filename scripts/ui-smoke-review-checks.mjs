import { expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

// A failed check whose run output says why opens and closes that reason under
// its row. Hover or keyboard focus swaps the red X for the disclosure chevron;
// rows without a reason keep the X and offer no toggle.
export async function runReviewChecksSmoke({ page, harnessBase }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${harnessBase}/harness-review-checks.html`);
  // Compare settled hover colours, not mid-transition ones.
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; }" });
  const row = page.locator('[data-review-check="deploy"]');
  const disclosure = row.locator("button[aria-expanded]");
  const chevron = row.locator("[data-review-check-chevron]");
  const cross = row.locator(".lucide-circle-x");
  const reason = page.locator("[data-review-check-reason]");
  const background = () => row.evaluate((node) => getComputedStyle(node).backgroundColor);

  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await expect(cross).toBeVisible();
  await expect(chevron).toBeHidden();
  await expect(reason).toHaveCount(0);
  const resting = await background();

  // Hover swaps the glyph in place; the row keeps its existing hover only.
  const before = await cross.boundingBox();
  const lint = page.locator('[data-review-check="lint"]');
  await lint.hover();
  const otherHover = await lint.evaluate((node) => getComputedStyle(node).backgroundColor);
  expect(otherHover).not.toBe(resting);
  await row.hover();
  await expect(chevron).toBeVisible();
  await expect(cross).toBeHidden();
  expect(await background()).toBe(otherHover);
  const swapped = await chevron.boundingBox();
  expect(Math.abs(swapped.x - before.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(swapped.y - before.y)).toBeLessThanOrEqual(1);
  await expect(chevron).toHaveClass(/lucide-chevron-right/);

  await row.getByText("deploy", { exact: true }).click();
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await expect(reason).toHaveText("Job not started\nNo runner matches the label gpu.");
  await expect(chevron).toHaveClass(/lucide-chevron-down/);
  const screenshots = process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR;
  if (screenshots) {
    await mkdir(screenshots, { recursive: true });
    await page.locator("main").screenshot({ path: join(screenshots, "review-checks-open.png") });
  }
  await disclosure.click();
  await expect(reason).toHaveCount(0);

  // Keyboard: Tab reaches the disclosure, which shows the chevron and toggles.
  await page.mouse.move(0, 0);
  await expect(cross).toBeVisible();
  expect(await background()).toBe(resting);
  await page.locator("main").click({ position: { x: 1, y: 1 } });
  for (let step = 0; step < 10 && !(await disclosure.evaluate((node) => node === document.activeElement)); step++)
    await page.keyboard.press("Tab");
  await expect(disclosure).toBeFocused();
  await expect(chevron).toBeVisible();
  await expect(cross).toBeHidden();
  await page.keyboard.press("Enter");
  await expect(reason).toBeVisible();
  await page.keyboard.press("Space");
  await expect(reason).toHaveCount(0);

  // A failure without a reason stays as it was: X, no toggle.
  const plain = page.locator('[data-review-check="lint"]');
  await plain.hover();
  await expect(plain.locator(".lucide-circle-x")).toBeVisible();
  await expect(plain.locator("button[aria-expanded]")).toHaveCount(0);
  expect(errors).toEqual([]);
}
