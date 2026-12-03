import { expect } from "@playwright/test";
import { runDesignSelectionReferencesSmoke } from "./ui-smoke-design-selection-references.mjs";

export async function runDesignModeSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-mode.html`,
  );
  const plus = page.getByRole("button", {
    name: "Add attachment or link a workspace",
    exact: true,
  });
  const tag = page.locator("[data-composer-design-tag]");
  const hint = page.locator("[data-composer-design-pill]");
  await expect(tag).toHaveCount(0);
  await expect(hint).toHaveText("phone.html");
  await hint.getByRole("button", { name: "Remove phone.html" }).click();
  await expect(hint).toHaveCount(0);
  await page.getByRole("button", { name: "Send selection", exact: true }).click();
  await expect(page.getByLabel("Submitted frame target")).toHaveText("No submitted frame");
  await expect(hint).toHaveText("phone.html");
  await plus.click();
  await expect(page.getByRole("menuitem", { name: /Design/ })).toHaveCount(0);
  check("the composer shows its selection pill and the attachment menu contains no Design mode", true);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Agent switch", exact: true }).click();
  await expect(tag).toHaveCount(0);
  await expect(hint).toHaveText("phone.html");
  await plus.click();
  await page.keyboard.press("Escape");
  await expect(plus).toBeFocused();
  await plus.click();
  // A workspace/navigation transition can conceal the composer while a modal
  // menu has hidden background controls from the accessibility tree.
  await page
    .getByRole("button", {
      name: "Toggle concealed",
      exact: true,
      includeHidden: true,
    })
    .evaluate((button) => button.click());
  await expect(page.locator("[data-composer-attachment-menu]")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Toggle concealed", exact: true })
    .click();
  for (const label of [
    "List",
    "Inspect",
    "Inspect Styles",
    "Edit",
    "Validate",
    "Capture",
    "Undo",
  ]) {
    const row = page.getByRole("button", { name: label, exact: true });
    await expect(row.locator("svg.lucide-pen-tool")).toHaveCount(1);
    await row.click();
    await expect(row).toHaveAttribute("aria-expanded", "true");
    await row.click();
  }
  check(
    "Design tools use the Design icon and ordinary expandable code details",
    true,
  );
  await page.getByRole("button", { name: "Select tablet", exact: true }).click();
  await expect(hint).toHaveText("tablet.html");
  await page.getByRole("button", { name: "Send selection", exact: true }).click();
  await expect(page.getByLabel("Submitted frame target")).toContainText('"frame":"tablet.html"');
  await expect(page.getByLabel("Submitted frame target")).toContainText('"intent":"design"');
  await page.getByRole("button", { name: "Toggle Design tab", exact: true }).click();
  await expect(hint).toHaveCount(0);
  await page.getByRole("button", { name: "Send selection", exact: true }).click();
  await expect(page.getByLabel("Submitted frame target")).toHaveText("No submitted frame");
  await page.getByRole("button", { name: "Toggle Design tab", exact: true }).click();
  await expect(hint).toHaveText("tablet.html");
  await page.getByRole("button", { name: "Deselect frame", exact: true }).click();
  await expect(hint).toHaveCount(0);
  await page.getByRole("button", { name: "Select phone", exact: true }).click();
  await expect(hint).toHaveText("phone.html");
  await page.keyboard.press("Meta+Shift+F");
  await expect(page.locator("[data-composer-design-frame]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Attach selected frame", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Toggle concealed", exact: true }).click();
  await expect(hint).toHaveCount(0);
  await page.getByRole("button", { name: "Toggle concealed", exact: true }).click();
  await expect(hint).toHaveText("phone.html");
  check("selection is read at send, leaving Design removes context, and the retired shortcut cannot pin it", true);
  await page.mouse.move(900, 20);
  await page.locator("[data-design-mode-fixture]").screenshot({ path: ".context/design-auto-attachment.png" });
  await runDesignSelectionReferencesSmoke({ page, check });
}
