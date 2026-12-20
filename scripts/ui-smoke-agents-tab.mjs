import { expect } from "@playwright/test";

/** The Agents tab groups children like the sidebar's Group › Status, never
 * lists a side chat, keeps its right side to Open or Viewing, lists only
 * parents with a child session or native subagent in a strip that scrolls
 * without a scrollbar and fades the edges that hide tabs, and a side chat's
 * branch banner shows two lines, the second cut at half width. */
export async function runAgentsTabSmoke({ page, check, harnessBase }) {
  await page.goto(`${harnessBase}/harness-agents-tab.html`);
  const tab = page.locator("[data-agents-tab]");
  await expect(tab.locator("[data-agents-group]")).toHaveCount(5);
  expect(await tab.locator("[data-agents-group]").evaluateAll((groups) => groups.map((g) => g.dataset.agentsGroup)))
    .toEqual(["needs-you", "working", "background-commands", "idle", "archived"]);
  check("groups read Needs you, Working, Background commands, Idle, then Archived", true);

  await expect(tab.locator('[data-agents-row="side"]')).toHaveCount(0);
  await expect(tab.locator('[data-agents-row="side-legacy"]')).toHaveCount(0);
  await expect(tab.locator('[data-agents-row="side-blank"]')).toHaveCount(0);
  await expect(tab.getByText("Side chat", { exact: true })).toHaveCount(0);
  check("a side chat never appears in the Agents tab, nor one made before the marker, branched or blank", true);

  const archived = tab.locator('[data-agents-group="archived"]');
  await expect(archived.locator("[data-agents-row]")).toHaveCount(0);
  await archived.getByRole("button", { name: "Archived, 1" }).click();
  await expect(archived.locator('[data-agents-row="c-arch"]')).toBeVisible();
  check("Archived starts collapsed and expands from its header", true);

  const needs = tab.locator('[data-agents-group="needs-you"]');
  await expect(needs.locator("[data-agents-lead-dot]")).toHaveCount(3);
  await expect(tab.locator('[data-agents-row="c-done"] [data-agents-placement="cloud"]')).toBeVisible();
  await expect(tab.locator('[data-agents-row="c-input"] [data-agents-placement]')).toHaveCount(0);
  check("status dots take the lead, and only a child workspace shows its placement", true);

  await expect(tab.locator('[data-agents-row="c-idle"]')).toContainText("Viewing");
  await expect(tab.getByRole("button", { name: "Open Switch harness and model in place" })).toHaveAttribute("aria-current", "true");
  check("with a side chat focused, the chat column's session reads Viewing", true);

  const tabsList = tab.getByRole("tablist", { name: "Parent sessions" });
  const firstCard = tab.locator("[data-agents-group]").first();
  const gap = await tabsList.evaluate((list, card) => card.getBoundingClientRect().top - list.getBoundingClientRect().bottom, await firstCard.elementHandle());
  expect(Math.round(gap)).toBe(8);
  const widths = await page.evaluate(() => {
    const list = document.querySelector('[aria-label="Parent sessions"]').getBoundingClientRect();
    const card = document.querySelector("[data-agents-group]").getBoundingClientRect();
    return { list: list.width, card: card.width, left: list.left - card.left };
  });
  expect(widths.list).toBe(widths.card);
  expect(widths.left).toBe(0);
  expect(widths.card).toBeLessThanOrEqual(520);
  check("parent tabs float in the cards' 520px column, 8px above the first card", true);

  await expect(tab.locator('[data-agents-parent="p2"]')).toBeVisible();
  await expect(tab.locator('[data-agents-parent="p3"]')).toHaveCount(0);
  check("a parent with only a native subagent is listed, one with neither is not", true);

  const strip = await tabsList.evaluate((list) => ({
    overflows: list.scrollWidth > list.clientWidth,
    bar: list.offsetHeight - list.clientHeight,
    left: list.hasAttribute("data-more-left"),
    right: list.hasAttribute("data-more-right"),
    mask: getComputedStyle(list).maskImage,
  }));
  expect(strip).toMatchObject({ overflows: true, bar: 0, left: false, right: true });
  expect(strip.mask).not.toBe("none");
  await tabsList.evaluate((list) => { list.scrollLeft = list.scrollWidth; });
  await expect(tabsList).toHaveAttribute("data-more-left", "");
  await expect(tabsList).not.toHaveAttribute("data-more-right");
  await tabsList.evaluate((list) => { list.scrollLeft = list.scrollWidth / 2 - list.clientWidth / 2; });
  await expect(tabsList).toHaveAttribute("data-more-left", "");
  await expect(tabsList).toHaveAttribute("data-more-right", "");
  await tabsList.evaluate((list) => { list.scrollLeft = 0; });
  await expect(tabsList).not.toHaveAttribute("data-more-left");
  check("the parent strip scrolls without a scrollbar and fades each edge that hides a tab", true);

  const commands = tab.locator('[data-agents-group="background-commands"]');
  expect(await commands.locator("[data-background-command]").evaluateAll((rows) => rows.map((row) => row.textContent)))
    .toEqual([expect.stringMatching(/^pnpm devRunning/), expect.stringMatching(/^pnpm test --filter authDone/)]);
  await commands.getByRole("button", { name: "Open pnpm dev output" }).click();
  const output = tab.locator('[data-background-command-output="task-dev"]');
  await expect(output.getByLabel("Output")).toContainText("VITE v7.1.4  ready in 412 ms");
  await expect(output.getByLabel("Output")).not.toContainText("\u001b");
  await expect(output.locator("[data-background-command-state]")).toContainText(/Running · \d+m.*Read only/);
  await expect.poll(() => page.evaluate(() => window.__agentsTabFixture.outputReads.filter((id) => id === "task-dev").length)).toBeGreaterThan(1);
  await output.getByRole("button", { name: "Stop" }).click();
  await expect.poll(() => page.evaluate(() => window.__agentsTabFixture.stops)).toEqual(["task-dev"]);
  await output.getByRole("button", { name: "Back to agents" }).click();
  await expect(commands).toBeVisible();
  await commands.getByRole("button", { name: "Open pnpm test --filter auth output" }).click();
  const finished = tab.locator('[data-background-command-output="task-test"]');
  await expect(finished.getByLabel("Output")).toHaveText("This command printed nothing.");
  await expect(finished.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await finished.getByRole("button", { name: "Back to agents" }).click();
  check("background commands list beside subagents and open a read-only output view that follows a running command, with Stop", true);

  const banner = page.locator("[data-side-chat-banner]").first();
  await expect(banner.locator("[data-side-chat-source]")).toHaveText("Branched from Research multi-agent chat UX");
  const quote = await banner.locator("blockquote").evaluate((block) => {
    const lines = [...block.querySelectorAll(":scope > span.block")].map((line) => line.getBoundingClientRect().width);
    return { height: block.getBoundingClientRect().height, lines, full: block.clientWidth };
  });
  expect(quote.lines).toHaveLength(2);
  expect(quote.height).toBe(36);
  expect(quote.lines[1]).toBeLessThanOrEqual(quote.full / 2);
  check("the branch banner names the chat and quotes two lines, the second at half width", true);
}
