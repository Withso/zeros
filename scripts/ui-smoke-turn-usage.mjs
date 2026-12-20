import { expect } from "@playwright/test";

export async function runTurnUsageSmoke({ page, check }) {
  const fixture = page.locator("#turn-usage-fixture");
  const trigger = fixture.locator('[data-usage-provider="claude"] button');
  const card = page.getByRole("tooltip").filter({ hasText: "Cache read" });
  await trigger.hover();
  await expect(card).toBeVisible();
  await expect(card.locator("div").first()).toHaveText("Claude · Sonnet 5.5 · High");
  await expect(card).toContainText("Estimated");
  await expect(card).toContainText("$5.34");
  await expect(card.locator("dt")).toHaveText([
    "Input",
    "Output",
    "Cache read",
    "Speed",
    "Total cost · Estimated",
  ]);
  await expect(card.locator("dd").nth(3)).toHaveText("45 tokens/s");
  await expect(card.locator("dd").first()).toHaveText("214,405");
  await page.mouse.move(0, 0);
  await expect(card).toHaveCount(0);
  await trigger.focus();
  await expect(card).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  await trigger.click();
  await expect(card).toBeVisible();
  await fixture.getByRole("button", { name: "Toggle usage owner" }).click();
  await expect(card).toHaveCount(0);
  await trigger.hover();
  await expect(card).toHaveCount(0);
  await fixture.getByRole("button", { name: "Toggle usage owner" }).click();
  await fixture.getByRole("button", { name: "Settle late usage" }).click();
  await trigger.hover();
  await expect(card).toContainText("$5.39");
  await fixture.locator('[data-usage-provider="codex"] button').hover();
  await expect(card.filter({ hasText: "Codex" })).toContainText("Unavailable");
  // An older turn without a recorded run names only its agent and has no speed.
  await expect(card.filter({ hasText: "Codex" }).locator("div").first()).toHaveText("Codex");
  await expect(card.filter({ hasText: "Codex" }).locator("dt")).not.toContainText(["Speed"]);
  await fixture.locator('[data-usage-provider="cursor"] button').hover();
  await expect(card.filter({ hasText: "Cursor" })).toContainText("$0.00");
  await page.mouse.move(0, 0);
  check(
    "Timer usage names the model and effort with a reply speed, opens on hover, focus and click, closes with its owner, and distinguishes unknown from zero cost",
    true,
  );
}
