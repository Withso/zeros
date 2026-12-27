import { expect } from "@playwright/test";
import { closeSidebarMenu, openSidebarSubmenu, selectSidebarGrouping } from "./ui-smoke/sidebar-menu.mjs";

export async function runSidebarReorderSmoke({ page, check, harnessBase }) {
  const harness = `${harnessBase}/harness-app-sidebar.html`;
  // The network rests before a slow machine has drawn the list.
  const painted = () => expect(header(zeros)).toBeVisible({ timeout: 20_000 });
  const fresh = async (search = "") => {
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await page.goto(harness + search, { waitUntil: "networkidle" });
    await painted();
  };
  const reload = async () => {
    await page.reload({ waitUntil: "networkidle" });
    await painted();
  };
  const [zeros, colors, kit, todo] = ["zeros", "ocolors", "okit", "todo-app"].map(id => `project-${id}`);
  const PLACE = 30;
  const list = page.locator("[data-app-sidebar] [role=region]");
  const header = (key) => page.locator(`[data-sidebar-move-key="${key}"]`).first();
  const lifted = page.locator("[data-sidebar-lifted]"), line = page.locator("[data-sidebar-drop-line]");
  const said = page.locator("[data-sidebar-move-announcer]");
  const order = (group = "groups:mine") => page.locator(`[data-sidebar-move-list="${group}"]`)
    .evaluateAll(nodes => nodes.map(node => node.dataset.sidebarMoveKey));
  const rows = () => page.locator("[data-workspace-tab]:visible").count();
  /** Presses on a header's name and moves by `y`; the folded list keeps that header where it was. */
  const hold = async (key, y, x = 60) => {
    const box = await header(key).boundingBox();
    await page.mouse.move(box.x + x, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + x, box.y + box.height / 2 + y, { steps: 4 });
    return box;
  };

  await fresh();
  expect(await order()).toEqual([zeros, colors, kit, todo]);
  const open = await rows();
  const before = await hold(todo, 0);
  await page.mouse.move(before.x + 62, before.y + before.height / 2 + 2);
  await expect(lifted).toHaveCount(0);
  await page.mouse.move(before.x + 60, before.y + before.height / 2 - 8);
  await expect(lifted).toHaveText(/To-do app/);
  expect(await rows()).toBe(0);
  // The list folds around the held header, and a drop here would change nothing.
  expect((await header(todo).boundingBox()).y).toBeCloseTo(before.y, 0);
  await expect(line).toHaveCount(0);
  await page.mouse.move(before.x + 60, before.y + before.height / 2 - 2.4 * PLACE, { steps: 3 });
  const [above, below, at] = await Promise.all([header(zeros).boundingBox(), header(colors).boundingBox(), line.boundingBox()]);
  expect(at.y).toBeGreaterThanOrEqual(above.y + above.height - 1);
  expect(at.y + at.height).toBeLessThanOrEqual(below.y + 1);
  if (process.env.SHELL_SHOTS) await page.screenshot({ path: `${process.env.SHELL_SHOTS}/sidebar-reorder.png` });
  await page.mouse.up();
  await expect(lifted).toHaveCount(0);
  expect(await order()).toEqual([zeros, todo, colors, kit]);
  expect(await rows()).toBe(open);
  await reload();
  expect(await order()).toEqual([zeros, todo, colors, kit]);
  check("A repository header drags to a new place: the list folds around it, a line shows where it lands, and the order stays after a reload", true);

  await hold(kit, -2.4 * PLACE);
  await expect(line).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(lifted).toHaveCount(0);
  await page.mouse.up();
  expect([await order(), await rows()]).toEqual([[zeros, todo, colors, kit], open]);
  const toggle = header(kit).getByRole("button", { name: /^0kit, / });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  // Its own buttons press, they don't drag.
  await header(kit).hover();
  const action = await header(kit).getByRole("button").last().boundingBox();
  await page.mouse.move(action.x + action.width / 2, action.y + action.height / 2);
  await page.mouse.down();
  await page.mouse.move(action.x + action.width / 2, action.y - 40, { steps: 3 });
  await expect(lifted).toHaveCount(0);
  await page.mouse.up();
  check("Esc puts a held header back, a click still folds it, and its buttons don't drag", true);

  await toggle.focus();
  await page.keyboard.press("Alt+ArrowUp");
  expect(await order()).toEqual([zeros, todo, kit, colors]);
  await expect(toggle).toBeFocused();
  await expect(said).toHaveText("0kit, 3 of 4");
  await page.keyboard.press("Alt+ArrowDown");
  await page.keyboard.press("Alt+ArrowDown");
  expect(await order()).toEqual([zeros, todo, colors, kit]);
  await expect(toggle).toBeFocused();
  check("Option with an arrow moves a focused header one place, keeps the focus, and says where it is", true);

  await selectSidebarGrouping(page, "Status");
  await page.evaluate(() => {
    window.appSidebarUpdateWorkspace("ws-seville", { setupState: "failed" });
    window.appSidebarUpdateWorkspace("ws-new-york", { archivedAt: 1 });
  });
  await expect.poll(order).toEqual(["needs-you", "idle"]);
  await hold("needs-you", 600);
  await page.mouse.up();
  expect(await order()).toEqual(["idle", "needs-you"]);
  const archived = page.getByRole("button", { name: /^Archived/ });
  await expect(archived).toBeVisible();
  expect((await archived.boundingBox()).y).toBeGreaterThan((await header("needs-you").boundingBox()).y);
  await openSidebarSubmenu(page, "Group");
  expect(await page.locator("[data-sidebar-group-order]").evaluateAll(nodes => nodes.map(node => node.dataset.sidebarGroupOrder)))
    .toEqual(["working", "idle", "needs-you", "archived"]);
  await closeSidebarMenu(page);
  check("Status headers drag too, Archived stays last, and View > Group shows the same order", true);

  await fresh();
  // One order for every section: a move in Pinned is a move in My workspaces.
  for (const id of ["ws-new-york", "ws-atlanta"]) {
    await page.locator(`[data-workspace-id="${id}"]`).first().click({ button: "right" });
    await page.getByRole("menuitem", { name: /^Pin/ }).click();
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
  await expect.poll(() => order("groups:pinned")).toEqual([zeros, todo]);
  await hold(todo, -1.4 * PLACE);
  await expect(line).toHaveCount(1);
  await page.mouse.up();
  expect(await order("groups:pinned")).toEqual([todo, zeros]);
  expect((await order()).slice(0, 2)).toEqual([todo, zeros]);
  check("A repository dragged in Pinned moves in every section", true);

  await fresh();
  const cloud = await page.evaluate(() => window.appSidebarSeedCloud());
  await page.evaluate(id => window.appSidebarSelectOwner(id), cloud.organizationId);
  await expect(header(cloud.projectIds[1])).toBeVisible();
  const mixed = await order();
  await hold(cloud.projectIds[1], -600);
  await page.mouse.up();
  await expect.poll(order).toEqual([cloud.projectIds[1], ...mixed.filter(key => key !== cloud.projectIds[1])]);
  check("A cloud repository drags among the ones on this Mac", true);

  await fresh();
  await page.getByRole("button", { name: "Hide sidebar", exact: true }).click();
  await page.locator("[data-rail-workspaces]").hover();
  const peek = page.locator('[data-sidebar-peek="open"]');
  await expect(peek).toBeVisible();
  await expect.poll(() => peek.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0);
  const start = await hold(todo, -8);
  await page.mouse.move(700, start.y - 2 * PLACE, { steps: 4 });
  // Longer than it waits before it slides away.
  await page.waitForTimeout(700);
  await expect(lifted).toHaveCount(1);
  await page.mouse.up();
  await expect.poll(order).toEqual([zeros, todo, colors, kit]);
  await expect(header(todo)).toBeHidden();
  check("The sliding sidebar stays open while a header is held outside it, and closes after the drop", true);

  // Few groups and many workspaces: the list is scrolled, and folds to less than its height.
  await fresh("?long-list");
  await header(zeros).getByRole("button", { name: /^Zeros, / }).focus();
  for (let place = 0; place < 3; place++) await page.keyboard.press("Alt+ArrowDown");
  const [view, last] = await Promise.all([list.boundingBox(), header(zeros).boundingBox()]);
  await list.evaluate((node, by) => { node.scrollTop += by; }, last.y - view.y - 60);
  const saved = await order();
  const nudged = await hold(zeros, 0);
  await page.mouse.move(nudged.x + 66, nudged.y + nudged.height / 2);
  await expect(lifted).toHaveCount(1);
  expect((await header(zeros).boundingBox()).y).toBeCloseTo(nudged.y, 0);
  await expect(line).toHaveCount(0);
  await page.mouse.up();
  expect(await order()).toEqual(saved);
  check("A nudge in a scrolled list moves nothing", true);

  await fresh();
  await page.evaluate(() => {
    const projects = JSON.parse(localStorage.getItem("zeros-projects-v1"));
    for (let index = 0; index < 40; index++) projects.push({ ...projects[2], id: `project-x${index}`, name: `repo ${index}`,
      repoRoot: `/fixture/x${index}`, repoSlug: `x${index}`, originUrl: `https://github.com/example/x${index}.git`, addedAt: 10 + index });
    localStorage.setItem("zeros-projects-v1", JSON.stringify(projects));
  });
  await reload();
  const area = await list.boundingBox();
  const from = await hold(zeros, 8);
  await page.mouse.move(from.x + 60, area.y + area.height - 2, { steps: 4 });
  await expect.poll(() => list.evaluate(node => node.scrollTop)).toBeGreaterThan(60);
  await expect(line).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  expect(await list.evaluate(node => node.scrollTop)).toBe(0);
  await hold(zeros, 8);
  await page.mouse.move(from.x + 60, area.y + area.height - 2, { steps: 4 });
  await expect(header("project-x39")).toBeInViewport({ ratio: 1 });
  await page.mouse.up();
  expect((await order()).at(-1)).toBe(zeros);
  await expect(header(zeros)).toBeInViewport({ ratio: 1 });
  check("Holding a header at the end of a long list scrolls it, up to a drop in the last place, and Esc scrolls back", true);
}
