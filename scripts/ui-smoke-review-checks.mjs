import { expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

// A failed check run opens and closes why it failed under its row: its run
// output's reason, or GitHub's annotations, read once when it first opens.
// Hover or keyboard focus swaps the red X for the disclosure chevron; a failed
// commit status keeps the X and offers no toggle.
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

  // A run with a reason reads no annotations.
  expect(await page.evaluate(() => window.__checkAnnotationReads)).toEqual([]);

  // Without a reason, opening reads GitHub's annotations once and shows Loading… until they arrive.
  const lintDisclosure = lint.locator("button[aria-expanded]");
  const details = (name) => page.locator(`[data-review-check="${name}"] + div [data-review-check-reason]`);
  await lint.hover();
  await expect(lint.locator("[data-review-check-chevron]")).toBeVisible();
  await lintDisclosure.click();
  await expect(lintDisclosure).toHaveAttribute("aria-expanded", "true");
  await expect(details("lint")).toHaveText("Loading…");
  await expect(details("lint")).toHaveAttribute("aria-busy", "true");
  await page.evaluate(() => window.__releaseCheckAnnotations());
  await expect(details("lint")).toHaveText("Process completed with exit code 1.");
  await expect(details("lint")).not.toHaveAttribute("aria-busy", "true");
  await lintDisclosure.click();
  await expect(details("lint")).toHaveCount(0);
  await lintDisclosure.click();
  await expect(details("lint")).toHaveText("Process completed with exit code 1.");
  expect(await page.evaluate(() => window.__checkAnnotationReads)).toEqual([41]);
  if (screenshots) await page.locator("main").screenshot({ path: join(screenshots, "review-checks-annotations.png") });

  // GitHub had nothing, or the read failed: a short line, with Open logs still on the row.
  await page.locator('[data-review-check="docs"] button[aria-expanded]').click();
  await expect(details("docs")).toHaveText("No details from GitHub.");
  await page.locator('[data-review-check="e2e"] button[aria-expanded]').click();
  await expect(details("e2e")).toHaveText("Couldn’t load details.");
  await expect(page.locator('[data-review-check="e2e"]').getByRole("link", { name: "Open logs" })).toHaveCount(1);
  expect(await page.evaluate(() => window.__checkAnnotationReads)).toEqual([41, 43, 42]);

  // A GitHub Actions run's log opens under its row with its reason, read once, from its end, with Copy.
  const log = (name) => page.locator(`[data-review-check="${name}"] + div [data-review-check-log]`);
  await expect(log("lint")).toHaveAttribute("data-review-check-log", "loaded");
  await expect(log("lint").locator(".text-red-text")).toHaveText("Error: Process completed with exit code 1.");
  await expect(log("lint").getByRole("button", { name: "Copy log" })).toBeVisible();
  if (screenshots) await page.locator("main").screenshot({ path: join(screenshots, "review-checks-log.png") });
  await lintDisclosure.click();
  await expect(log("lint")).toHaveCount(0);
  await page.locator('section[aria-label="Passed checks"] button[aria-expanded]').first().click();
  await page.locator('[data-review-check="build"] button[aria-expanded]').click();
  await expect(log("build").locator("pre > span")).toHaveCount(300);
  await log("build").getByRole("button", { name: "Show all" }).click();
  await expect(log("build").locator("pre > span")).toHaveCount(420);
  expect(await page.evaluate(() => window.__checkLogReads)).toEqual([41, 44]);

  // A failed commit status has no check run to read: X, no toggle.
  const plain = page.locator('[data-review-check="legacy"]');
  await plain.hover();
  await expect(plain.locator(".lucide-circle-x")).toBeVisible();
  await expect(plain.locator("button[aria-expanded]")).toHaveCount(0);

  // A GitHub token that can't read every check: the rows it can read, what is missing, and a way to see the rest.
  await page.goto(`${harnessBase}/harness-review-checks.html?partial`);
  const partial = page.locator("[data-review-checks-partial]");
  await expect(partial).toContainText("Some checks may be missing.");
  await expect(partial).toContainText("Required but not shown: ci-ok.");
  await expect(partial.getByRole("link", { name: "Open on GitHub" }))
    .toHaveAttribute("href", "https://github.com/example/fixture/pull/7/checks");
  if (screenshots) await page.locator("main").screenshot({ path: join(screenshots, "review-checks-partial.png") });
  expect(errors).toEqual([]);
}
