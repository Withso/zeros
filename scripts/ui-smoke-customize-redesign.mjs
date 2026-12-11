import { expect } from "@playwright/test";

const HARNESS = "/apps/desktop/src/renderer/harnesses/harness-customize.html?servers=redesign";

async function openMcpList(page, url) {
  await page.goto(url);
  await page.getByRole("tab", { name: "MCP servers", exact: true }).click();
  await expect(page.locator("[data-customize-redesign]")).toBeVisible();
  await expect(page.getByRole("button", { name: /^docs/ })).toBeVisible();
}

// The entrance is a 150ms fade and 12px slide; measure where it settles.
const settled = (locator) => locator.evaluate((node) => Promise.all(node.getAnimations().map((animation) => animation.finished)));
const row = (page, name) => page.getByRole("button", { name: new RegExp(`^${name}\\b`) });

/** The dev-channel Customize page: rows open a non-modal 520px drawer at the
 * page's right edge, the list stays put, and another row swaps it in place. */
export async function runCustomizeRedesignSmoke({ page, check }) {
  await openMcpList(page, new URL(HARNESS, page.url()).href);
  await expect(page.getByRole("button", { name: "Customize scope" })).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveText(["MCP servers", "Skills"]);

  const docs = row(page, "docs");
  const before = await docs.boundingBox();
  await docs.click();
  const drawer = page.getByRole("dialog", { name: "docs", exact: true });
  await expect(drawer).toBeVisible();
  await settled(drawer);
  await expect(drawer).not.toHaveAttribute("aria-modal", /.*/);
  expect((await drawer.boundingBox()).width).toBe(520);
  const host = await page.locator("[data-customize-redesign]").boundingBox();
  const box = await drawer.boundingBox();
  expect(Math.round(box.x + box.width)).toBe(Math.round(host.x + host.width));
  expect(await docs.boundingBox()).toEqual(before);
  await expect(docs).toHaveAttribute("data-selected", "true");
  await expect(page.locator(".bg-scrim")).toHaveCount(0);
  await expect(drawer.getByRole("heading", { name: "docs" })).toBeFocused();
  // Metadata is the last section and reads from the list's own data.
  await expect(drawer.locator("section").last()).toContainText("Metadata");
  await expect(drawer.locator("dl")).toContainText("Streamable HTTP");
  await expect(drawer.locator("dl")).toContainText("https://docs.example/mcp");
  await expect(drawer.locator("dl")).toContainText("This computer");
  check("A row opens a non-modal 520px drawer at the island's edge without moving the list", true);

  await row(page, "filesystem").click();
  await expect(page.getByRole("dialog")).toHaveCount(1);
  const swapped = page.getByRole("dialog", { name: "filesystem", exact: true });
  await expect(swapped.locator("dl")).toContainText("npx fixture-files --root .");
  await expect(row(page, "filesystem")).toHaveAttribute("data-selected", "true");
  await expect(docs).not.toHaveAttribute("data-selected", /.*/);
  check("Another row swaps the drawer content in place", true);

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(row(page, "filesystem")).toBeFocused();
  await docs.click();
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(docs).toBeFocused();
  check("Escape and × close the drawer and return focus to its row", true);

  // The legacy page stays reachable with the flag pinned off.
  await page.goto(new URL(`${HARNESS}&feature-off=customize-redesign`, page.url()).href);
  await expect(page.getByRole("button", { name: "Customize scope" })).toBeVisible();
  await expect(page.locator("[data-customize-redesign]")).toHaveCount(0);
  check("feature-off=customize-redesign keeps the legacy Customize page", true);
}

/** Under 880px of island the drawer fills it like a page with Back; the list
 * behind is inert and keeps its scroll, and resizing keeps the item open. */
export async function runCustomizeRedesignNarrowSmoke({ page, check, harnessBase }) {
  await openMcpList(page, `${harnessBase}/harness-customize.html?servers=redesign&sidebar`);
  const list = page.locator("[data-customize-redesign] > div").first();
  await list.evaluate((node) => { node.scrollTop = 160; });
  const scrolled = await list.evaluate((node) => node.scrollTop);
  expect(scrolled).toBeGreaterThan(0);

  await row(page, "tools-6").click();
  const drawer = page.getByRole("dialog", { name: "tools-6", exact: true });
  await expect(drawer).toHaveAttribute("data-side-drawer", "full");
  await settled(drawer);
  const host = await page.locator("[data-customize-redesign]").boundingBox();
  expect(await drawer.boundingBox()).toEqual(host);
  await expect(list).toHaveAttribute("inert", "");
  await expect(drawer.getByRole("button", { name: "Close", exact: true })).toHaveCount(0);
  check("A narrow island shows the drawer as a page and makes the list inert", true);

  await page.setViewportSize({ width: 1440, height: 700 });
  await expect(drawer).toHaveAttribute("data-side-drawer", "side");
  await expect(list).not.toHaveAttribute("inert", /.*/);
  await page.setViewportSize({ width: 1000, height: 700 });
  await expect(drawer).toHaveAttribute("data-side-drawer", "full");
  await expect(page.getByRole("dialog")).toHaveCount(1);
  check("Resizing across 880px swaps modes and keeps the same item open", true);

  await drawer.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(row(page, "tools-6")).toBeFocused();
  expect(await list.evaluate((node) => node.scrollTop)).toBe(scrolled);
  check("Back returns to the list at the same scroll with the row focused", true);
}
