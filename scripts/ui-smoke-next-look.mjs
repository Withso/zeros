import { expect } from "@playwright/test";

/** The shared parts of the new agent chat's look: their sizes, and how pieces take turns in the frame around the message box. */
export async function runNextLookSmoke({ page, harnessBase, check }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`${harnessBase}/harness-next-look.html`);
  const part = (name) => page.locator(`[data-look-part="${name}"]`);
  const heights = (name, selector) => part(name).locator(selector).evaluateAll((all) => all.map((each) => Math.round(each.getBoundingClientRect().height)));
  // From the part's left edge, where the box begins.
  const lefts = (name, selector) => part(name).locator(selector).evaluateAll((all) => all.map((each) => Math.round(each.getBoundingClientRect().left - each.closest("[data-look-part]").firstElementChild.getBoundingClientRect().left)));

  await expect(part("command").locator("[data-asks]")).toBeVisible();
  expect(await heights("notice", "[data-notice]")).toEqual([40]);
  expect(await heights("rows", "[data-frame-row]")).toEqual([28, 28]);
  expect(await heights("command", "[data-look=inner]")).toEqual([32]);
  expect(await heights("site", "[data-look=inner]")).toEqual([34]);
  expect(await heights("command", "[data-asks] p")).toEqual([18]);
  expect(await heights("command", "[data-choice]")).toEqual([28, 28, 28]);
  expect(await heights("question", "[data-choice]")).toEqual([46, 46]);
  expect(await heights("menu", "[data-menu-row]")).toEqual([28, 28, 28]);
  expect(await lefts("command", "[data-composer-frame]")).toEqual([-6]);
  expect(await lefts("command", "[data-look=inner]")).toEqual([0]);
  expect(await lefts("said", "[role=status] > span:first-child")).toEqual([0, 0, 0]);
  check("The frame around the box and everything in it have the sizes they were drawn with", true);

  // No higher than half of its chat; its title and its button stay.
  const long = part("long").locator("[data-asks]");
  const room = await part("long").evaluate((element) => element.clientHeight / 2);
  expect((await long.boundingBox()).height).toBeLessThanOrEqual(room + 1);
  await expect(long.getByText("Plan ready")).toBeVisible();
  await expect(long.getByRole("button", { name: "Approve" })).toBeVisible();
  const scroller = long.locator(".zeros-soft-scroll");
  await expect(scroller).toHaveAttribute("data-more-below");
  await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(scroller).not.toHaveAttribute("data-more-below");
  await expect(scroller).toHaveAttribute("data-more-above");
  check("A long plan takes half of the chat at most and scrolls inside", true);

  const together = part("together"), open = together.locator("[data-in-frame]:not([inert])"), rounds = together.locator("[data-round]");
  const ids = (all, name) => all.evaluateAll((each, name) => each.map((one) => one.getAttribute(name)), name);
  const state = async () => [await ids(open, "data-in-frame"), await ids(rounds, "data-round")];
  const toggle = (name) => together.getByRole("button", { name, exact: true }).click();
  await expect.poll(state).toEqual([["question"], ["agents", "waiting"]]);
  // What comes while a question is open waits as its small button.
  await toggle("permission");
  await expect.poll(state).toEqual([["question"], ["permission", "agents", "waiting"]]);
  await together.getByRole("button", { name: "Fold" }).click();
  await expect.poll(state).toEqual([["permission"], ["question", "agents", "waiting"]]);
  await expect(rounds.first()).toBeFocused();
  await rounds.first().click();
  await expect.poll(state).toEqual([["question"], ["permission", "agents", "waiting"]]);
  await expect(open).toBeFocused();
  // The list stands above the small buttons and keeps its own. There are never more than three.
  await together.getByRole("button", { name: "2 agents working" }).click();
  await expect.poll(state).toEqual([["agents"], ["question", "permission", "agents"]]);
  await together.getByRole("button", { name: "2 agents working" }).click();
  await expect.poll(state).toEqual([["question"], ["permission", "agents", "waiting"]]);
  check("One thing is open at a time, and the keyboard goes along when it is folded and opened", true);

  // In a narrow chat the small buttons keep their sign and their number, and still say all of it.
  const narrow = part("round-narrow").getByRole("button");
  await expect(narrow.nth(1)).toHaveText("2");
  await expect(narrow.nth(1)).toHaveAccessibleName("2 agents working");
  await expect(part("round").getByRole("button").nth(1)).toHaveText("2 agents working");
  expect(errors).toEqual([]);
  check("Where the small buttons don't fit they stay a sign and a number", true);
}
