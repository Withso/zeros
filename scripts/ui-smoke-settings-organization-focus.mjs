import { expect } from "@playwright/test";

/** Choosing an organization by keyboard in the Settings navigation rebuilds Settings; the keyboard stays on that menu. */
export async function runSettingsOrganizationFocusSmoke({ page, check }) {
  const url = page.url();
  const viewport = page.viewportSize();
  const nav = page.locator('nav[aria-label="Settings sections"]');
  const trigger = nav.getByRole("button", { name: "Switch organization", exact: true });
  const menu = page.getByRole("menu");
  const focused = () => page.evaluate(() => document.activeElement === document.body ? "page" : document.activeElement.getAttribute("aria-label") ?? document.activeElement.textContent.trim());
  const pick = async name => {
    for (let step = 0; step < 4; step++) {
      const at = await focused();
      if (at.includes(name)) break;
      // The menu moves its focus after the key event.
      await page.keyboard.press(step ? "ArrowDown" : "Home");
      await expect.poll(async () => !step || await focused() !== at).toBe(true);
      if (!step) await expect.poll(() => menu.getByRole("menuitem").first().evaluate(node => node === document.activeElement)).toBe(true);
    }
    expect(await focused()).toContain(name);
    await page.keyboard.press("Enter");
    await expect(menu).toHaveCount(0);
  };
  const open = async () => {
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(menu).toBeVisible();
    await expect.poll(focused).not.toBe("Switch organization");
  };
  const switchInBackground = id => page.evaluate(async id => {
    const { setActiveOrganizationSelection } = await import("/apps/desktop/src/renderer/features/team/active-team.ts");
    setActiveOrganizationSelection(id, false);
  }, id);
  const harbor = "11111111-1111-4111-8111-111111111111", meadow = "11111111-1111-4111-8111-111111111112";
  try {
    await page.waitForFunction(() => typeof window.repoSettingsOpenApp === "function");
    await page.evaluate(async ([harbor, meadow]) => {
      const { acceptOrganizationSnapshot } = await import("/apps/desktop/src/renderer/features/team/team-store.ts");
      const organization = (id, name) => ({ id, slug: name.toLowerCase(), name, logo: null, role: "owner", isPersonal: false, isDefault: false, defaultTeamId: null,
        workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false, canCreate: false } });
      const organizations = [organization(harbor, "Harbor"), organization(meadow, "Meadow")];
      acceptOrganizationSnapshot({ user: { id: "fixture", email: "fixture@example.test", displayName: "Fixture", staffRole: null }, organizations, teams: organizations });
      window.repoSettingsOpenApp();
    }, [harbor, meadow]);
    for (const [theme, width, height] of [["dark", 1280, 800], ["light", 840, 700]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      for (const name of ["Harbor", "Meadow", "Fixture"]) {
        await open();
        await pick(name);
        await expect(trigger).toContainText(name);
        await expect(trigger).toBeFocused();
        expect(await trigger.evaluate(node => node.matches(":focus-visible"))).toBe(true);
        expect(await nav.evaluate(node => node.scrollTop)).toBe(0);
      }
      // The keyboard goes on from the menu in the page's own order.
      await page.keyboard.press("Enter");
      await expect(menu).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
      await page.keyboard.press("Tab");
      expect(await nav.evaluate(node => node.contains(document.activeElement))).toBe(true);
      await page.keyboard.press("Shift+Tab");
      await expect(trigger).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      expect(await focused()).toBe("Back");
    }
    check("A keyboard organization switch in Settings keeps focus on its menu, in both themes and widths", true);

    // The current organization: the menu's ordinary close, and nothing left for a later switch.
    await open();
    await pick("Fixture");
    await expect(trigger).toBeFocused();
    await trigger.blur();
    await switchInBackground(harbor);
    await expect(trigger).toContainText("Harbor");
    expect(await focused()).toBe("page");

    await trigger.click();
    await page.getByRole("menuitem", { name: "Meadow" }).click();
    await expect(trigger).toContainText("Meadow");
    await expect(menu).toHaveCount(0);
    expect(await focused()).toBe("page");
    check("A pointer or background organization switch in Settings moves no focus", true);
  } finally {
    if (viewport) await page.setViewportSize(viewport);
    await page.goto(url);
  }
}
