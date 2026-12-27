import { expect } from "@playwright/test";

/** The Cloud branch field stands inside its card like every other field, wherever Settings shows it. */
export async function runCloudBranchFieldSmoke({ page, check }) {
  const url = `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-repo-settings.html`;
  const viewport = page.viewportSize(), writes = [], measured = [];
  const record = request => { if (request.url().includes("/v1/") && request.method() !== "GET") writes.push(request.url()); };
  page.on("request", record);
  const open = async (query = "") => {
    await page.goto(url + query);
    await page.waitForFunction(() => typeof window.repoSettingsOpenProject === "function");
  };
  const field = repository => page.getByRole("textbox", { name: `${repository} branch`, exact: true });
  const measure = async (place, repository) => {
    const input = field(repository);
    for (const theme of ["dark", "light"]) for (const width of [840, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await input.scrollIntoViewIfNeeded();
      await input.focus();
      // Reach it with the keyboard, so its focus edge is drawn too.
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(input).toBeFocused();
      const gaps = await input.evaluate(element => {
        let card = element.parentElement;
        while (getComputedStyle(card).borderTopWidth === "0px") card = card.parentElement;
        const style = getComputedStyle(element), ring = Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset)) * (style.outlineStyle === "none" ? 0 : 1);
        const box = element.getBoundingClientRect(), outer = card.getBoundingClientRect();
        return { top: box.top - outer.top - ring, bottom: outer.bottom - box.bottom - ring, left: box.left - outer.left, right: outer.right - box.right, overflow: document.documentElement.scrollWidth - innerWidth };
      });
      measured.push({ place, theme, width, ...gaps });
      expect(gaps.top, JSON.stringify(measured.at(-1))).toBeGreaterThanOrEqual(10);
      expect(Math.abs(gaps.top - gaps.bottom)).toBeLessThanOrEqual(1);
      expect([gaps.left, gaps.right, gaps.overflow]).toEqual([17, 17, 0]);
    }
  };
  try {
    await open();
    for (const [state, repository] of [["both-admin", "example/cloud-settings"], ["cloud-only", "example/cloud-only"]]) {
      await page.evaluate(value => window.repoSettingsOpenProject(value), state);
      await expect(field(repository)).toBeEnabled();
      await measure(state, repository);
    }
    await page.evaluate(() => window.repoSettingsOpenProject("both-member"));
    await expect(page.locator("[data-project-page]").getByText("Managed by admins", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("textbox", { name: / branch$/ })).toHaveCount(0);
    await page.evaluate(() => window.openLegacyRepoSettingsSection("git"));
    await expect(page.locator("[data-project-page]")).toBeVisible();
    await expect(page.getByRole("textbox", { name: / branch$/ })).toHaveCount(0);

    await open("?feature-off=unified-workspaces");
    await page.evaluate(() => window.repoSettingsOpenSelection("cloud-repo:git:example/cloud-settings"));
    await expect(page.getByRole("tab", { name: "Git", exact: true, selected: true })).toBeVisible();
    await measure("git-tab", "example/cloud-settings");
    expect(writes).toEqual([]);
    check("The Cloud branch field keeps its space in both themes and widths, and focus saves nothing", true, JSON.stringify(measured.filter(row => row.theme === "dark" && row.width === 840)));
  } finally {
    page.off("request", record);
    await page.evaluate(() => { delete document.documentElement.dataset.theme; }).catch(() => {});
    if (viewport) await page.setViewportSize(viewport);
  }
}
