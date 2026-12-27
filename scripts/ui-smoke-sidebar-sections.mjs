import { expect } from "@playwright/test";
import { closeSidebarMenu, openSidebarSubmenu, selectSidebarGrouping } from "./ui-smoke/sidebar-menu.mjs";

// Own sidebar sections: a workspace's menu names a new one in the list, the
// header renames, folds and deletes it, Undo brings it back, a pin wins while
// it lasts, and ⌘K makes, fills and empties one, also from a folded sidebar.
export async function runSidebarSectionsSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const harness = `${harnessBase}/harness-app-sidebar.html?palette`;
  await page.goto(harness, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goto(harness, { waitUntil: "networkidle" });

  const row = (id) => page.locator(`[data-workspace-id="${id}"]`);
  const field = page.getByRole("textbox", { name: "Section name" });
  const section = (name) => page.locator('[data-sidebar-section^="own-"]').filter({ hasText: name });
  const item = (name) => page.getByRole("menuitem", { name, exact: true });
  // Section headings and the rows on screen under each, in the order drawn.
  const listed = () => page.locator("[data-sidebar-section], [data-workspace-tab]").evaluateAll((nodes) => {
    const sections = [];
    for (const node of nodes) {
      if (node.hasAttribute("data-sidebar-section")) sections.push([node.querySelector(".truncate")?.textContent]);
      else sections.at(-1)?.push(node.getAttribute("data-workspace-id"));
    }
    return sections;
  });
  const under = (name) => listed().then((sections) => sections.find(([label]) => label === name)?.slice(1));
  const moveMenu = async (id) => {
    await row(id).click({ button: "right" });
    await item("Move to section").hover();
    await expect(item("Move to section")).toHaveAttribute("data-state", "open");
  };
  const nameSection = async (id, name) => {
    await moveMenu(id);
    await item("New section…").click();
    await expect(field).toBeFocused();
    await field.fill(name);
  };
  const palette = async (query) => {
    await page.keyboard.press("Meta+k");
    await expect(page.getByRole("combobox")).toBeFocused();
    await page.keyboard.type(query);
  };

  await expect(row("ws-seville")).toBeVisible();
  const before = await listed();
  await nameSection("ws-seville", "This week");
  await field.press("Escape");
  await expect(field).toHaveCount(0);
  expect(await listed()).toEqual(before);

  await nameSection("ws-seville", "This week");
  await field.press("Enter");
  await expect(section("This week")).toBeVisible();
  expect(await under("This week")).toEqual(["ws-seville"]);
  expect((await listed()).at(-1)[0]).toBe("My workspaces");

  await nameSection("ws-boston", "THIS WEEK");
  await field.press("Enter");
  await expect(page.getByText("You already have a section called This week.")).toBeVisible();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("THIS WEEK");
  // Left with that name, the field closes, so it can't pass for a second one.
  await page.mouse.click(900, 600);
  await expect(field).toHaveCount(0);
  await nameSection("ws-boston", "Waiting");
  // Clicking away saves, like Enter.
  await page.mouse.click(900, 600);
  await expect(field).toHaveCount(0);
  expect((await listed()).map(([label]) => label)).toEqual(["This week", "Waiting", "My workspaces"]);

  await moveMenu("ws-atlanta");
  await item("This week").click();
  await expect.poll(() => under("This week").then((ids) => ids.sort())).toEqual(["ws-atlanta", "ws-seville"]);
  const announcer = page.locator("[data-sidebar-section-announcer]");
  await expect(announcer).toHaveText("atlanta moved to This week");
  for (const grouping of ["Status", "None", "Repository"]) {
    await selectSidebarGrouping(page, grouping);
    expect((await under("This week")).sort(), grouping).toEqual(["ws-atlanta", "ws-seville"]);
    expect((await listed()).at(-1)[0], grouping).toBe("My workspaces");
  }
  check("a workspace moves to a new or existing section from its menu, in every grouping", true);

  await section("This week").hover();
  await section("This week").getByRole("button", { name: "More actions for This week" }).click();
  await item("Rename…").click();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("This week");
  await field.fill("Today");
  await field.press("Enter");
  await expect(section("Today")).toBeVisible();
  await section("Waiting").getByRole("button", { name: "Waiting, 1", exact: true }).click();
  await expect.poll(() => under("Waiting")).toEqual([]);
  await page.reload({ waitUntil: "networkidle" });
  await expect(section("Today")).toBeVisible();
  expect(await under("Waiting")).toEqual([]);
  expect((await under("Today")).sort()).toEqual(["ws-atlanta", "ws-seville"]);

  const kept = await listed();
  await section("Today").click({ button: "right", position: { x: 40, y: 10 } });
  await item("Delete section").click();
  await expect(section("Today")).toHaveCount(0);
  await expect(page.getByText("2 workspaces moved to My workspaces")).toBeVisible();
  expect(await under("My workspaces")).toEqual(expect.arrayContaining(["ws-atlanta", "ws-seville"]));
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(listed).toEqual(kept);
  check("a section renames, folds, survives a reload, and comes back whole after Delete and Undo", true);

  await row("ws-atlanta").click({ button: "right" });
  await item("Pin").click();
  await expect.poll(() => under("Pinned")).toEqual(["ws-atlanta"]);
  // The filter menu sits on the first header, and outlives it.
  await openSidebarSubmenu(page, "Filter");
  await openSidebarSubmenu(page, "Repository");
  const elsewhere = page.getByRole("menuitemcheckbox", { name: /ocolors|0colors/ });
  for (const pinned of [undefined, ["ws-atlanta"]]) {
    await elsewhere.click();
    await expect.poll(() => under("Pinned")).toEqual(pinned);
    await expect(elsewhere).toBeVisible();
  }
  await closeSidebarMenu(page);
  await expect(page.getByRole("button", { name: "Filter workspaces" })).toBeFocused();
  await row("ws-atlanta").click({ button: "right" });
  await item("Unpin").click();
  await expect.poll(() => under("Today").then((ids) => ids.includes("ws-atlanta"))).toBe(true);
  await moveMenu("ws-atlanta");
  await item("Remove from Today").click();
  await expect.poll(() => under("Today")).toEqual(["ws-seville"]);
  check("a pin wins over the section it lasts in, and Remove takes a workspace out", true);

  await row("ws-atlanta").click();
  await palette("move workspace to waiting");
  await expect(page.getByRole("option", { name: /Move workspace to Waiting/ })).toBeVisible();
  await page.keyboard.press("Enter");
  // Waiting is folded: only the open workspace shows under it.
  await expect.poll(() => under("Waiting")).toEqual(["ws-atlanta"]);
  await palette("remove workspace from waiting");
  await page.keyboard.press("Enter");
  await expect.poll(() => under("Waiting")).toEqual([]);
  await expect(announcer).toHaveText("atlanta removed from Waiting");

  const sidebar = page.locator("[data-app-sidebar]");
  await page.keyboard.press("Meta+b");
  await expect(sidebar).toHaveAttribute("aria-hidden", "true");
  await expect(announcer).toHaveText("");
  await palette("move workspace to waiting");
  await page.keyboard.press("Enter");
  await expect(page.getByText("atlanta moved to Waiting")).toBeVisible();
  await palette("new section");
  await page.keyboard.press("Enter");
  await expect(field).toBeFocused();
  await expect(sidebar).not.toHaveAttribute("aria-hidden", "true");
  await page.keyboard.type("Someday");
  // Folding the list leaves the field, which saves. A folded list has no roles to find it by.
  await page.keyboard.press("Meta+b");
  await expect(page.locator('[aria-label="Section name"]')).toHaveCount(0);
  await page.keyboard.press("Meta+b");
  await expect(section("Someday")).toContainText("Someday");
  expect(await under("Someday")).toEqual([]);
  check("⌘K makes, fills and empties a section, and brings a folded sidebar back to name one", true);

  expect(errors).toEqual([]);
}
