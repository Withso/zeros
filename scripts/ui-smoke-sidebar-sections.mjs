import { expect } from "@playwright/test";
import { closeSidebarMenu, openSidebarSubmenu, selectSidebarGrouping } from "./ui-smoke/sidebar-menu.mjs";

// Own sidebar sections: a workspace's menu names a new one in the list, the
// header renames, folds and deletes it, Undo brings it back, a pin wins while
// it lasts, and ⌘K makes, fills and empties one, also from a folded sidebar.
// A section's own Group, Sort and Filter change that section alone.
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
  const item = (name) => page.getByRole("menuitem", { name, exact: typeof name === "string" });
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

  const labels = () => listed().then((sections) => sections.map(([label]) => label));
  const inOrder = (names) => expect.poll(labels).toEqual([...names, "My workspaces"]);
  await inOrder(["Today", "Waiting"]);
  await section("Waiting").click({ button: "right", position: { x: 40, y: 10 } });
  await expect(item(/^Move down/)).toHaveAttribute("aria-disabled", "true");
  await item(/^Move up/).click();
  await inOrder(["Waiting", "Today"]);
  await expect(announcer).toHaveText("Waiting, 1 of 2");
  const inView = page.locator("[data-sidebar-group-order-list] > div");
  await openSidebarSubmenu(page, "Sections");
  await expect(inView).toHaveText([/^Pinned/, /^Waiting/, /^Today/, /^My workspaces/]);
  const grip = await inView.nth(1).locator("[data-sidebar-group-grip]").boundingBox();
  const last = await inView.nth(3).boundingBox();
  await page.mouse.move(grip.x + 6, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x + 6, last.y + last.height + 40, { steps: 4 });
  await page.mouse.up();
  await inOrder(["Today", "Waiting"]);
  await page.getByRole("menuitemcheckbox", { name: /^Today/ }).click();
  await inOrder(["Waiting"]);
  await page.getByRole("menuitemcheckbox", { name: "Show sections" }).click();
  await inOrder([]);
  expect(await under("My workspaces")).toEqual(expect.arrayContaining(["ws-atlanta", "ws-seville", "ws-boston"]));
  await page.getByRole("menu", { name: "Sections" }).getByRole("menuitem", { name: "Reset" }).click();
  await inOrder(["Today", "Waiting"]);
  await closeSidebarMenu(page);
  check("sections move from their menu and in View, hide one by one or all together, and Reset brings them back", true);

  const drag = async (name, y) => {
    const box = await section(name).boundingBox();
    await page.mouse.move(box.x + 50, box.y + 14);
    await page.mouse.down();
    await page.mouse.move(box.x + 50, box.y + 14 + y, { steps: 5 });
    await expect(page.locator("[data-sidebar-lifted]")).toContainText(name);
  };
  const line = page.locator("[data-sidebar-drop-line]");
  const shown = await page.locator("[data-workspace-tab]:visible").count();
  await drag("Today", 400);
  // Every section folds to its header, and My workspaces keeps the last place.
  await expect(page.locator("[data-workspace-tab]:visible")).toHaveCount(0);
  const [at, mine] = await Promise.all([line.boundingBox(), page.locator('[data-sidebar-section="mine"]').boundingBox()]);
  expect(at.y + at.height).toBeLessThanOrEqual(mine.y);
  await page.mouse.up();
  await inOrder(["Waiting", "Today"]);
  await expect(page.locator("[data-workspace-tab]:visible")).toHaveCount(shown);
  await drag("Today", -60);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await inOrder(["Waiting", "Today"]);
  const heading = section("Today").getByRole("button", { name: "Today, 1", exact: true });
  await heading.focus();
  await page.keyboard.press("Alt+ArrowDown");
  await page.keyboard.press("Alt+ArrowUp");
  await inOrder(["Today", "Waiting"]);
  await expect(heading).toBeFocused();
  await expect(page.locator("[data-sidebar-move-announcer]")).toHaveText("Today, 1 of 2");
  check("a section drags by its header, never below My workspaces, and moves with ⌥↑ and ⌥↓", true);

  const place = (name) => page.locator("[data-sidebar-place]").filter({ has: page.locator("[data-sidebar-section]", { hasText: name }) });
  const tint = page.locator("[data-sidebar-over]");
  const holdRow = async (id, over) => {
    const from = await row(id).boundingBox();
    await page.mouse.move(from.x + 90, from.y + 12);
    await page.mouse.down();
    await page.mouse.move(from.x + 90, from.y + 20, { steps: 2 });
    const to = await place(over).boundingBox();
    await page.mouse.move(from.x + 90, to.y + 20, { steps: 5 });
    await expect(tint).toHaveCount(1);
    await expect(tint).toContainText(over);
  };
  const opened = await page.locator('[data-workspace-tab][data-active="true"]').count();
  for (const [over, ids] of [["Today", ["ws-atlanta", "ws-seville"]], ["My workspaces", ["ws-seville"]]]) {
    await holdRow("ws-atlanta", over);
    await page.mouse.up();
    await expect.poll(() => under("Today").then((rows) => rows.sort())).toEqual(ids);
    await expect(tint).toHaveCount(0);
  }
  await holdRow("ws-atlanta", "Today");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(tint).toHaveCount(0);
  expect(await under("Today")).toEqual(["ws-seville"]);
  await expect(page.locator('[data-workspace-tab][data-active="true"]')).toHaveCount(opened);
  await row("ws-atlanta").click({ button: "right" });
  await item("Pin").click();
  await holdRow("ws-seville", "Pinned");
  // Its details would open beside a row that is only pressed.
  await page.waitForTimeout(600);
  await expect(page.locator("[data-workspace-preview]")).toHaveCount(0);
  await page.mouse.up();
  await expect.poll(() => under("Pinned").then((rows) => rows.sort())).toEqual(["ws-atlanta", "ws-seville"]);
  await holdRow("ws-seville", "Today");
  await page.mouse.up();
  await holdRow("ws-atlanta", "My workspaces");
  await page.mouse.up();
  await expect.poll(() => under("Today")).toEqual(["ws-seville"]);
  await expect.poll(() => under("Pinned")).toBeUndefined();
  check("a workspace drags into a section, Pinned and back to My workspaces, and a drag never opens it", true);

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
  await expect(section("Someday")).toHaveCount(1);
  await page.keyboard.press("Meta+b");
  await expect(section("Someday")).toBeVisible();
  expect(await under("Someday")).toEqual([]);
  check("⌘K makes, fills and empties a section, and brings a folded sidebar back to name one", true);

  await section("Waiting").getByRole("button", { name: "Waiting, 2", exact: true }).click();
  await moveMenu("ws-boston");
  await item("Today").click();
  const today = section("Today");
  const actions = page.getByRole("button", { name: "More actions for Today" });
  const mark = page.getByRole("button", { name: "Filter Today" });
  // By label: an open menu hides the list behind it from getByRole.
  const labelled = (name) => today.locator(`[aria-label="${name}"]`);
  const repositoriesIn = (name) => page.locator(`[role="group"][aria-label="${name}"] [data-sidebar-repository]`);
  await expect(repositoriesIn("Today")).toHaveCount(2);
  await today.hover();
  await actions.click();
  await openSidebarSubmenu(page, "Group");
  await page.getByRole("menuitemradio", { name: "None", exact: true }).click();
  await expect(repositoriesIn("Today")).toHaveCount(0);
  await expect(repositoriesIn("My workspaces")).not.toHaveCount(0);
  // Choosing keeps the menu open, as in View.
  await openSidebarSubmenu(page, "Sort");
  await expect(page.getByRole("menuitemradio", { name: "A to Z" })).toHaveCount(0);
  await page.getByRole("menuitemradio", { name: "Name", exact: true }).click();
  await expect.poll(() => under("Today")).toEqual(["ws-boston", "ws-seville"]);
  await page.getByRole("menuitemradio", { name: "Z to A" }).click();
  await expect.poll(() => under("Today")).toEqual(["ws-seville", "ws-boston"]);
  await closeSidebarMenu(page);
  await expect(actions).toBeFocused();
  await expect(mark).toHaveCount(0);
  // The mark waits for the menu to close, so the menu stays where it is.
  await actions.click();
  await openSidebarSubmenu(page, "Filter");
  const unread = page.getByRole("menuitemcheckbox", { name: "Unread only" });
  const resting = await labelled("More actions for Today").boundingBox();
  await unread.click();
  await expect(unread).toBeChecked();
  expect(await labelled("More actions for Today").boundingBox()).toEqual(resting);
  await closeSidebarMenu(page);
  await expect(mark).toBeVisible();
  // By keyboard, focus stays in the menu that Reset leaves, and never on Delete section.
  const reset = page.getByRole("menuitem", { name: "Reset" });
  await actions.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: /^Filter/ }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(reset).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(reset).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Status" })).toBeFocused();
  await page.keyboard.press("End");
  await expect(unread).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(unread).toBeChecked();
  await closeSidebarMenu(page);
  // The mark goes with its filter, and focus moves from it to ⋯.
  await mark.focus();
  await page.keyboard.press("Shift+F10");
  await openSidebarSubmenu(page, "Filter");
  await unread.click();
  await unread.click();
  await closeSidebarMenu(page);
  await expect(mark).toBeFocused();
  await page.keyboard.press("Shift+F10");
  await openSidebarSubmenu(page, "Filter");
  await unread.click();
  await closeSidebarMenu(page);
  await expect(mark).toHaveCount(0);
  await expect(actions).toBeFocused();

  const failBostonSetup = () => page.evaluate(() => window.appSidebarUpdateWorkspace("ws-boston", { setupState: "failed" }));
  await failBostonSetup();
  await today.click({ button: "right", position: { x: 40, y: 10 } });
  await openSidebarSubmenu(page, "Filter");
  await openSidebarSubmenu(page, "Status");
  await page.getByRole("menuitemcheckbox", { name: "Needs you 1" }).click();
  await expect.poll(() => under("Today")).toEqual(["ws-boston"]);
  expect(await under("My workspaces")).not.toContain("ws-seville");
  await closeSidebarMenu(page);
  await expect(labelled("Today, 1 of 2")).toBeVisible();
  await expect(mark).toBeVisible();
  await openSidebarSubmenu(page, "Sort");
  await page.getByRole("menuitemradio", { name: "Name", exact: true }).click();
  await page.getByRole("menuitem", { name: "Reset" }).last().click();
  await closeSidebarMenu(page);
  await page.reload({ waitUntil: "networkidle" });
  await expect(labelled("Today, 0 of 2")).toBeVisible();
  await failBostonSetup();
  await expect(labelled("Today, 1 of 2")).toBeVisible();

  await mark.focus();
  await page.keyboard.press("Enter");
  await openSidebarSubmenu(page, "Status");
  await page.getByRole("menuitemcheckbox", { name: "Needs you 1" }).click();
  await expect.poll(() => under("Today")).toEqual(["ws-seville", "ws-boston"]);
  await page.getByRole("menuitemcheckbox", { name: "Working 0" }).click();
  await expect.poll(() => under("Today")).toEqual([]);
  await expect(page.getByText("Drag workspaces here")).toHaveCount(1);
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("menu", { name: /^Status/ })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Reset" }).click();
  await expect(labelled("Today, 2")).toHaveCount(1);
  await expect(page.getByRole("menu", { name: "Filter Today" })).toBeVisible();
  await closeSidebarMenu(page);
  await expect(mark).toHaveCount(0);
  await expect(actions).toBeFocused();
  check("a section's own Group, Sort and Filter change it alone, and its mark opens the filter", true);

  expect(errors).toEqual([]);
}
