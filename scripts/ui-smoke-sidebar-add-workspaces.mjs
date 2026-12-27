import { expect } from "@playwright/test";
import { closeSidebarMenu, openSidebarSubmenu } from "./ui-smoke/sidebar-menu.mjs";

// Filling an own sidebar section: "Add workspaces…" by keyboard and by mouse,
// past a filter and with a pinned one, then the three ways to make a workspace
// in a section (its +, a repository's + inside it and Create's Section) with
// the new row in its section while it is set up, and nothing left if it fails.
export async function runSidebarAddWorkspacesSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const harness = `${harnessBase}/harness-app-sidebar.html?palette&create`;
  await page.goto(harness, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    localStorage.setItem("zeros-sidebar-own-sections-v1", JSON.stringify({ local: [
      { id: "own-week", name: "This week", workspaceIds: ["ws-seville"], collapsed: false },
      { id: "own-wait", name: "Waiting", workspaceIds: ["ws-boston"], collapsed: false },
    ] }));
  });
  await page.goto(harness, { waitUntil: "networkidle" });

  const row = (id) => page.locator(`[data-workspace-id="${id}"]`);
  const section = (name) => page.locator('[data-sidebar-section^="own-"]').filter({ hasText: name });
  const item = (name) => page.getByRole("menuitem", { name, exact: true });
  const under = (name) => page.locator("[data-sidebar-section], [data-workspace-tab]").evaluateAll((nodes, wanted) => {
    let label = null;
    const ids = [];
    for (const node of nodes) {
      if (node.hasAttribute("data-sidebar-section")) label = node.querySelector(".truncate")?.textContent;
      else if (label === wanted) ids.push(node.getAttribute("data-workspace-id"));
    }
    return ids.sort();
  }, name);
  const saved = (id) => page.evaluate((wanted) =>
    JSON.parse(localStorage.getItem("zeros-sidebar-own-sections-v1")).local.find((entry) => entry.id === wanted).workspaceIds, id);
  const announcer = page.locator("[data-sidebar-section-announcer]");
  const list = page.locator("[data-sidebar-add-workspaces]");
  const search = list.getByRole("combobox");
  const offered = () => list.getByRole("option").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label")));
  const option = (name) => list.getByRole("option", { name: new RegExp(name) });
  const more = async (name) => {
    await section(name).hover();
    await section(name).getByRole("button", { name: `More actions for ${name}` }).click();
  };

  await expect(row("ws-seville")).toBeVisible();
  await row("ws-new-york").click({ button: "right" });
  await item("Pin").click();
  await expect.poll(() => under("Pinned")).toEqual(["ws-new-york"]);

  // By keyboard: the list opens on its search, ↵ checks and ⌘↵ adds.
  await more("This week");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(item("Add workspaces…")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(list).toHaveAccessibleName("Add workspaces to This week");
  await expect(search).toBeFocused();
  expect(await offered()).toEqual([
    "atlanta, Zeros, in My workspaces", "paris-mumbai-city-docs, 0kit, in My workspaces", "boston, Zeros, in Waiting", "new-york, To-do app, in Pinned",
  ]);
  const add = list.getByRole("button", { name: /^Add / });
  await expect(add).toBeDisabled();
  // The rows beside it stay quiet: no card opens over the list.
  await page.mouse.move(150, 120, { steps: 4 });
  await page.waitForTimeout(500);
  await expect(page.locator("[data-workspace-preview]")).toHaveCount(0);
  await page.keyboard.press("Meta+Enter");
  await expect(list).toBeVisible();
  await page.keyboard.type("zeros bos");
  await expect(list.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(option("boston")).toHaveAttribute("aria-checked", "true");
  // The next word replaces the last search, and what is checked stays so.
  await page.keyboard.type("to-do");
  await expect(option("new-york")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(add).toHaveText("Add 2 workspaces");
  await page.keyboard.type("nothing like it");
  await expect(list.getByText("No workspaces match")).toBeVisible();
  await expect(add).toHaveText("Add 2 workspaces");
  await page.keyboard.press("Meta+Enter");
  await expect(list).toHaveCount(0);
  await expect.poll(() => under("This week")).toEqual(["ws-boston", "ws-new-york", "ws-seville"]);
  await expect(announcer).toHaveText("2 workspaces moved to This week");
  expect(await under("Pinned")).toEqual([]);
  expect(await saved("own-wait")).toEqual([]);
  await expect(section("This week").getByRole("button", { name: "This week, 3", exact: true })).toBeFocused();
  check("Add workspaces moves several at once by keyboard, out of another section and out of Pinned", true);

  // By mouse, from the right-click menu, with a filter on.
  await openSidebarSubmenu(page, "Filter");
  await openSidebarSubmenu(page, "Repository");
  await page.getByRole("menuitemcheckbox", { name: /okit|0kit/ }).click();
  await closeSidebarMenu(page);
  await expect(row("ws-atlanta")).toHaveCount(0);
  await section("Waiting").click({ button: "right", position: { x: 60, y: 10 } });
  await item("Add workspaces…").click();
  await expect(search).toBeFocused();
  await option("atlanta").click();
  await option("paris-mumbai").click();
  await option("seville").click();
  await option("seville").click();
  await expect(option("seville")).toHaveAttribute("aria-checked", "false");
  await expect(search).toBeFocused();
  await add.click();
  await expect.poll(() => under("Waiting")).toEqual(["ws-paris-mumbai-city-docs"]);
  expect((await saved("own-wait")).sort()).toEqual(["ws-atlanta", "ws-paris-mumbai-city-docs"]);
  await expect(page.getByText("The sidebar's filters hide 1 of them.")).toBeVisible();
  await more("Waiting");
  await item("Add workspaces…").click();
  await option("seville").click();
  for (const close of [() => page.keyboard.press("Escape"), () => list.getByRole("button", { name: "Cancel" }).click(), () => page.mouse.click(900, 700)]) {
    await expect(list).toBeVisible();
    await close();
    await expect(list).toHaveCount(0);
    expect(await saved("own-wait")).toHaveLength(2);
    await more("Waiting");
    await item("Add workspaces…").click();
    await expect(option("seville")).toHaveAttribute("aria-checked", "false");
  }
  // ⌘K takes over: the list goes and leaves it the focus.
  await page.keyboard.press("Meta+k");
  await expect(list).toHaveCount(0);
  await expect(page.getByRole("dialog").getByRole("combobox")).toBeFocused();
  await page.keyboard.press("Escape");
  await openSidebarSubmenu(page, "Filter");
  await openSidebarSubmenu(page, "Repository");
  await page.getByRole("menuitemcheckbox", { name: /okit|0kit/ }).click();
  await closeSidebarMenu(page);
  await expect.poll(() => under("Waiting")).toEqual(["ws-atlanta", "ws-paris-mumbai-city-docs"]);
  // The section's own filter counts as well.
  await more("This week");
  await openSidebarSubmenu(page, "Filter");
  await page.getByRole("menuitemcheckbox", { name: "Unread only" }).click();
  await closeSidebarMenu(page);
  const mark = page.getByRole("button", { name: "Filter This week" });
  await expect(mark).toBeVisible();
  await more("This week");
  await item("Add workspaces…").click();
  await option("atlanta").click();
  await add.click();
  await expect(page.getByText("The sidebar's filters hide it.")).toBeVisible();
  expect(await saved("own-week")).toContain("ws-atlanta");
  expect(await under("This week")).not.toContain("ws-atlanta");
  await mark.click();
  await page.getByRole("menuitem", { name: "Reset" }).click();
  await closeSidebarMenu(page);
  await expect(mark).toHaveCount(0);
  await expect(row("ws-atlanta")).toBeVisible();
  check("Add workspaces works by mouse, says when a filter hides one, and changes nothing when it is left", true);

  // With the sidebar only peeking out the list docks it, also after a long look
  // at the menu; Home has no place for it, so there it peeks until the list closes.
  const sidebar = page.locator("[data-app-sidebar]");
  const peekAndAdd = async () => {
    await page.locator("[data-rail-workspaces]").hover();
    await expect(page.locator('[data-sidebar-peek="open"]')).toBeVisible();
    await more("Waiting");
    await page.waitForTimeout(700);
    await item("Add workspaces…").click();
    await expect(search).toBeFocused();
    await page.mouse.move(900, 700);
    await page.waitForTimeout(700);
    await expect(list).toBeVisible();
    const [box, header] = await Promise.all([list.boundingBox(), section("Waiting").boundingBox()]);
    expect(box.x).toBeGreaterThan(header.x + header.width);
  };
  await page.keyboard.press("Meta+b");
  await expect(sidebar).toHaveAttribute("aria-hidden", "true");
  await peekAndAdd();
  await expect(page.locator("[data-sidebar-peek]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(sidebar).not.toHaveAttribute("aria-hidden", "true");
  await page.evaluate(() => window.appSidebarNavigate("dashboard"));
  await expect(sidebar).toHaveAttribute("aria-hidden", "true");
  await peekAndAdd();
  await expect(page.locator('[data-sidebar-peek="open"]')).toBeVisible();
  await page.mouse.click(900, 700);
  await expect(list).toHaveCount(0);
  await expect(page.locator("[data-sidebar-peek]")).toHaveCount(0);
  await peekAndAdd();
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(page.locator("[data-sidebar-peek]")).toHaveCount(0);
  await expect(page.locator("[data-rail-workspaces]")).toBeFocused();
  check("Add workspaces keeps the sidebar beside it, docked where the page has a list and peeking on Home", true);

  await page.evaluate(() => window.appSidebarNavigate("create"));
  const picker = page.locator("[data-create-section-trigger]");
  await expect(picker).toHaveAccessibleName("Section: None");
  const send = page.getByRole("button", { name: "Create", exact: true });
  const pending = page.locator("[data-app-sidebar]").getByText("Creating…");
  const finish = (failure) => page.evaluate((message) => window.appSidebarFinishCreate(message), failure);
  const sectionOf = (locator) => locator.evaluate((node) => {
    const heads = [...document.querySelectorAll("[data-sidebar-section]")];
    return heads.filter((head) => head.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING).at(-1)?.querySelector(".truncate")?.textContent;
  });

  await section("Waiting").hover();
  await section("Waiting").getByRole("button", { name: "Create workspace in Waiting" }).click();
  await expect(picker).toHaveAccessibleName("Section: Waiting");
  await expect(send).toBeEnabled();
  await send.click();
  await expect(pending).toHaveCount(1);
  expect(await sectionOf(pending)).toBe("Waiting");
  await finish();
  await expect(row("ws-created-1")).toBeVisible();
  await expect(pending).toHaveCount(0);
  expect(await under("Waiting")).toContain("ws-created-1");

  // A repository's + inside a section, the same + outside the sections, and ⌘N.
  const headerPlus = (sectionId, repository) => page.locator(`[data-sidebar-section="${sectionId}"]`)
    .locator("xpath=following::*[@data-sidebar-repository]").filter({ hasText: repository }).first();
  await headerPlus("own-week", "To-do app").hover();
  await headerPlus("own-week", "To-do app").getByRole("button", { name: /Create workspace/ }).click();
  await expect(picker).toHaveAccessibleName("Section: This week");
  await expect(page.locator("[data-dispatcher-context]")).toContainText("To-do app");
  await headerPlus("mine", "0kit").hover();
  await headerPlus("mine", "0kit").getByRole("button", { name: /Create workspace/ }).click();
  await expect(picker).toHaveAccessibleName("Section: None");
  await section("This week").hover();
  await section("This week").getByRole("button", { name: "Create workspace in This week" }).click();
  await expect(picker).toHaveAccessibleName("Section: This week");
  const newTab = page.getByRole("button", { name: "New tab", exact: true });
  await newTab.click();
  await expect(picker).toHaveAccessibleName("Section: None");

  // A prompt that isn't sent yet keeps its section, and gives it to no other one.
  const prompt = page.locator("[data-dispatcher-composer] .ProseMirror");
  await headerPlus("own-week", "To-do app").hover();
  await headerPlus("own-week", "To-do app").getByRole("button", { name: /Create workspace/ }).click();
  await prompt.click();
  await page.keyboard.type("Fix the menu");
  await newTab.click();
  await expect(prompt).toHaveText("Fix the menu");
  await expect(picker).toHaveAccessibleName("Section: This week");
  await headerPlus("mine", "0kit").hover();
  await headerPlus("mine", "0kit").getByRole("button", { name: /Create workspace/ }).click();
  await expect(prompt).not.toHaveText("Fix the menu");
  await expect(picker).toHaveAccessibleName("Section: None");
  // A section's + goes back to that prompt, as the sidebar's own + does, and asks for its section.
  const plus = async (name) => {
    await section(name).hover();
    await section(name).getByRole("button", { name: `Create workspace in ${name}` }).click();
    await expect(prompt).toHaveText("Fix the menu");
    await expect(picker).toHaveAccessibleName(`Section: ${name}`);
  };
  await plus("Waiting");
  await plus("This week");
  await row("ws-seville").click();
  await expect(picker).toHaveCount(0);
  await page.evaluate(() => window.appSidebarNavigate("create"));
  await page.getByRole("button", { name: "Choose project" }).click();
  await item("To-do app").click();
  await expect(prompt).toHaveText("Fix the menu");
  await expect(picker).toHaveAccessibleName("Section: This week");
  await prompt.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await newTab.click();
  await expect(picker).toHaveAccessibleName("Section: None");
  check("An unsent prompt keeps its section in Create, and an empty one starts at None", true);

  await picker.click();
  await page.getByRole("menuitemradio", { name: "Waiting" }).click();
  await expect(picker).toHaveAccessibleName("Section: Waiting");
  await expect(send).toBeEnabled();
  await send.click();
  await expect(pending).toHaveCount(1);
  expect(await sectionOf(pending)).toBe("Waiting");
  const before = await saved("own-wait");
  await finish("Fixture refused");
  await expect(pending).toHaveCount(0);
  await expect.poll(() => saved("own-wait")).toEqual(before.filter((id) => id !== "ws-created-2"));
  check("+ on a section, + on a repository in it and Create's Section make the workspace there, and a failed one leaves nothing", true);

  expect(errors).toEqual([]);
}
