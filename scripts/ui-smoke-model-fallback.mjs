import { expect } from "@playwright/test";

export async function runModelFallbackSmoke({ page, check }) {
  const fixture = page.locator("#model-fallback-fixture");
  const selected = fixture.locator("[data-model-pill-name]");
  await expect(selected).toContainText("Fable 5");
  const refusal = fixture.getByRole("button", {
    name: "Local refusal fallback",
    exact: true,
  });
  await refusal.click();
  await fixture
    .getByRole("button", { name: "Agent Fallback audit", exact: true })
    .click();
  const refusalNotice = fixture.getByText("Model fallback used Opus 5", {
    exact: true,
  });
  await expect(refusalNotice).toBeVisible();
  await refusal.click();
  await expect(refusalNotice).toHaveCount(1);
  await fixture
    .getByRole("button", { name: "Local overload fallback", exact: true })
    .click();
  await expect(
    fixture.getByText("Model fallback used Haiku 4.5", { exact: true }),
  ).toHaveCount(0);
  await expect(selected).toContainText("Fable 5");
  await fixture
    .getByRole("button", { name: "Session fallback", exact: true })
    .click();
  await expect(
    fixture.getByText("Model switched to Sonnet 5", { exact: true }),
  ).toBeVisible();
  await expect(selected).toContainText("Sonnet 5");
  await fixture
    .getByRole("button", { name: "Codex safety fallback", exact: true })
    .click();
  await expect(
    fixture.getByText(
      "Model fallback to Sol 6.2 because of a cybersecurity-related safety check",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(selected).toContainText("GPT-6.2 Sol");
  await fixture.getByRole("button", { name: /^Model:/ }).click();
  await expect(page.locator("[cmdk-root]")).toBeVisible();
  await page.keyboard.press("Escape");
  const legacy = fixture.locator("[data-legacy-fallback]");
  // Prose alone is not a group: it stays inline.
  await expect(legacy.locator("[data-working-group]")).toHaveCount(0);
  await expect(
    legacy.getByText("Model switched to Haiku 4.5", { exact: true }),
  ).toBeVisible();
  await expect(
    fixture.getByRole("button", { name: /^(Model fallback|Model switched)/ }),
  ).toHaveCount(0);
  await expect(fixture.locator("[data-tool-detail]")).toHaveCount(0);
  check(
    "Claude refusal fallbacks, chat-wide model switches and the Codex safety fallback remain visible while routine local fallbacks stay hidden",
    true,
  );
}
