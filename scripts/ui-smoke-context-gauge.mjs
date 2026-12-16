import { expect } from "@playwright/test";

export async function runContextGaugeSmoke({ page, harnessBase }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${harnessBase}/harness-context-gauge.html`);
  const trigger = page.getByRole("button", { name: /^Context ·/ });
  await trigger.focus();
  await trigger.press("Enter");
  const panel = page.locator('[data-zeros-native-overlay="popover"]');
  const row = (name) => panel.getByText(name, { exact: true }).locator("..");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("80.0k / 200k");
  await expect(row("Free space")).toHaveText("Free space50.0%");
  await expect(row("Messages")).toHaveText("Messages30.0%");
  await expect(row("Autocompact buffer")).toHaveText("Autocompact buffer10.0%");
  await expect(panel).not.toContainText("Available room");
  await expect(panel).not.toContainText("On-demand tools");
  await expect(panel).not.toContainText("Not included");
  await expect(panel).not.toContainText("deferred");
  // The category rows are one continuous list. Only the existing action footer
  // has a divider; no new deferred section or explanatory paragraph.
  await expect(panel.locator(".border-t")).toHaveCount(1);
  await expect(panel.locator("p")).toHaveCount(0);
  await panel.getByRole("button", { name: "Compact now" }).click();
  expect(await page.evaluate(() => window.contextCompactions)).toBe(1);

  // A refresh updates the open popover in place. Native zero free space must
  // not be replaced by the computed remainder.
  await page.evaluate(() =>
    window.setContextFixture({
      compactDisabled: true,
      usage: {
        size: 100,
        used: 30,
        categories: [
          { name: "Available", tokens: 0, kind: "free" },
          { name: "Tools", tokens: 30, kind: "used" },
        ],
      },
    }),
  );
  await expect(panel).toContainText("30 / 100");
  await expect(row("Free space")).toHaveText("Free space0.0%");
  await expect(row("Tools")).toHaveText("Tools30.0%");
  await expect(
    panel.getByRole("button", { name: "Compact now" }),
  ).toBeDisabled();
  await page.evaluate(() =>
    window.setContextFixture({
      usage: {
        size: 100,
        used: 30,
        categories: [{ name: "Tools", tokens: 30, kind: "deferred" }],
      },
    }),
  );
  await expect(panel.getByText("Tools", { exact: true })).toHaveCount(0);
  await expect(row("Used")).toHaveText("Used30.0%");

  // Older snapshots have names only; providers without categories retain the
  // same Used/Free display. Compaction may validly reduce the reading to zero.
  await page.evaluate(() =>
    window.setContextFixture({
      usage: {
        size: 100,
        used: 30,
        categories: [
          { name: "Messages", tokens: 30 },
          { name: "Compact buffer", tokens: 10 },
          { name: "MCP tools (deferred)", tokens: 500 },
        ],
      },
    }),
  );
  await expect(row("Free space")).toHaveText("Free space60.0%");
  await expect(panel).not.toContainText("deferred");
  await page.evaluate(() =>
    window.setContextFixture({ usage: { size: 100, used: 0, categories: [] } }),
  );
  await expect(row("Free space")).toHaveText("Free space100.0%");
  await expect(row("Used")).toHaveText("Used0.0%");
  await expect(panel.getByText("Messages", { exact: true })).toHaveCount(0);

  await page.evaluate(() => {
    globalThis.contextMcpFixture = {
      size: 200_000, used: 80_000, categories: [
        { id: "messages", name: "Messages", tokens: 55_000, kind: "used" },
        { id: "free_space", name: "Available", tokens: 100_000, kind: "free" },
        { id: "system_prompt", name: "System prompt", tokens: 4_000, kind: "used" },
        { id: "system_tools", name: "System tools", tokens: 3_000, kind: "used" },
        { id: "skills", name: "Skills", tokens: 5_000, kind: "used" },
        { id: "mcp_tools", name: "Connected tools", tokens: 10_000, kind: "used", mcpServers: [
          { serverName: "Team_Docs", tokens: 4_000 }, { serverName: "build_ops", tokens: 3_000 },
          { serverName: "search", tokens: 1_500 }, { serverName: "alerts", tokens: 1_000 }, { serverName: "git", tokens: 500 },
        ] },
        { id: "mcp_instructions", name: "Server guidance", tokens: 3_000, kind: "used", mcpServers: [
          { serverName: "Team Docs", tokens: 1_000 }, { serverName: "build.ops", tokens: 1_000 },
          { serverName: "search", tokens: 500 }, { serverName: "alerts", tokens: 300 }, { serverName: "git", tokens: 200 },
        ] },
        { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 20_000, kind: "buffer" },
        { id: "mcp_tools_deferred", name: "Unloaded tools", tokens: 90_000, kind: "deferred" },
      ],
    };
    globalThis.setContextFixture({ usage: globalThis.contextMcpFixture });
  });
  const servers = panel.getByRole("button", { name: "MCP servers", exact: true });
  await expect(servers).toHaveAttribute("aria-expanded", "false");
  await expect(servers).toContainText("6.5%");
  await expect(row("Skills")).toHaveText("Skills2.5%");
  await servers.focus(); await servers.press("Enter");
  await expect(servers).toHaveAttribute("aria-expanded", "true");
  await expect(row("Team Docs")).toHaveText("Team Docs2.5%");
  await expect(row("build.ops")).toHaveText("build.ops2.0%");
  await expect(row("search")).toHaveText("search1.0%");
  const more = panel.getByRole("button", { name: "2 more MCP servers" });
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await expect(more).toContainText("1.0%");
  await expect(panel.getByText("alerts", { exact: true })).toHaveCount(0);
  await more.focus(); await more.press("Space");
  await expect(row("alerts")).toHaveText("alerts0.7%");
  await expect(row("git")).toHaveText("git0.3%");
  await expect(panel.getByText("Unloaded tools", { exact: true })).toHaveCount(0);
  // Stable row IDs preserve disclosure state and keyboard focus when native
  // labels/order change during a refresh. No owner-global selection is added.
  const less = panel.getByRole("button", { name: "Show fewer MCP servers" });
  await expect(less).toBeFocused();
  await page.evaluate(() => globalThis.setContextFixture({ usage: {
    ...globalThis.contextMcpFixture,
    categories: globalThis.contextMcpFixture.categories.toReversed().map(category =>
      category.id === "mcp_tools" ? { ...category, name: "Renamed connected tools" } : category),
  } }));
  await expect(servers).toHaveAttribute("aria-expanded", "true");
  await expect(less).toBeFocused();
  await expect(row("alerts")).toHaveText("alerts0.7%");
  await less.press("Enter");
  await expect(more).toBeFocused();
  await expect(panel.getByText("alerts", { exact: true })).toHaveCount(0);
  await servers.focus(); await servers.press("Space");
  await expect(servers).toHaveAttribute("aria-expanded", "false");
  await expect(panel.getByText("Team Docs", { exact: true })).toHaveCount(0);

  await page.evaluate(() =>
    window.setContextFixture({ usage: { size: 100, used: 120 } }),
  );
  await expect(panel).toContainText("120 / 100");
  await expect(row("Free space")).toHaveText("Free space0.0%");
  await expect(
    page.getByRole("img", { name: "Context 100% used" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.press("Enter");
  await expect(panel).toBeVisible();

  // A model Zeros has no window for: used tokens, no percentage, and the
  // agent's own Compact now.
  await page.evaluate(() =>
    window.setContextFixture({ usage: { size: 0, used: 42_000 } }),
  );
  await expect(panel).toContainText("Context42.0k used");
  await expect(panel.getByRole("button", { name: "Compact now" })).toHaveCount(1);
  await page.evaluate(() => window.setContextFixture({ usage: null }));
  await expect(panel).toHaveText("Send a message to see context usage.");
  await expect(panel.getByRole("button", { name: "Compact now" })).toHaveCount(
    0,
  );
  console.log(
    "  [ok] context categories: native/legacy IDs and kinds, MCP shares/disclosures, stable focus, reserve, deferred hiding, live refresh and compaction",
  );

  for (const [placement, query] of [
    ["Personal Local", "composer"],
    ["organization Local", "composer&organization"],
    ["organization Cloud", "composer&organization&chatFolder=cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
  ]) {
    await page.goto(`${harnessBase}/harness-pr-actions.html?${query}`);
    const setSession = (status, sessionId = "loaded-session") =>
      page.evaluate(([status, sessionId]) => window.prActionsFixture.setCompactSession(status, sessionId), [status, sessionId]);
    await setSession("ready");
    await expect(page.locator(".composer-pm")).toHaveText("");
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: /^Context ·/ }).click();
    const compact = panel.getByRole("button", { name: "Compact now", exact: true });
    await expect(compact).toBeEnabled();
    await setSession("streaming");
    await expect(compact).toBeDisabled();
    await setSession("warming");
    await expect(compact).toBeDisabled();
    await setSession("ready", null);
    await expect(compact).toBeDisabled();
    await setSession("ready");
    await expect(compact).toBeEnabled();
    console.log(`  [ok] ${placement}: Compact now follows readiness even with an empty composer`);
  }

  // Plan usage below Context (Chat-Prop-context-usage, -states): read when the
  // popup opens, yellow from 80%, red with the reset at 100%, Cursor's monthly
  // windows, one line for an API key, and before the first message too.
  const openPlan = async (query) => {
    await page.goto(`${harnessBase}/harness-context-gauge.html?${query}`);
    await page.getByRole("button", { name: /^(Context ·|Send a message)/ }).click();
    const plan = panel.locator("[data-plan-usage]");
    await expect(plan).toBeVisible();
    return plan;
  };
  const fill = (plan, id) => plan.locator(`[data-plan-window="${id}"] [role="progressbar"] > div`);
  let plan = await openPlan("plan=claude");
  await expect(plan).toContainText("Claude Max");
  await expect(plan).toContainText("ada@studio.dev");
  await expect(plan.locator('[data-plan-window="five-hour"]')).toContainText("64% used");
  await expect(plan.locator('[data-plan-window="five-hour"]')).toContainText("Resets in 2 h 10 min");
  const width = await panel.evaluate((element) => element instanceof HTMLElement ? element.offsetWidth : 0);
  expect(width).toBe(300);
  expect(await page.evaluate(() => window.planUsageReads)).toBe(1);
  plan = await openPlan("plan=codex&used=31,86");
  await expect(plan).toContainText("ChatGPT Pro");
  await expect(fill(plan, "weekly")).toHaveClass(/bg-yellow-text/);
  await expect(fill(plan, "five-hour")).toHaveClass(/bg-accent/);
  plan = await openPlan("plan=claude&used=100,71&reset=42,5940");
  await expect(plan.locator('[data-plan-window="five-hour"]')).toContainText("Limit reached");
  await expect(plan).toContainText("Resets in 42 min; switch model or account to keep going");
  await expect(fill(plan, "five-hour")).toHaveClass(/bg-red-text/);
  plan = await openPlan("plan=cursor&used=38,12");
  await expect(plan).toContainText("Cursor models · monthly");
  await expect(plan).toContainText("Third-party models · monthly");
  plan = await openPlan("plan=apikey");
  await expect(plan).toHaveText(/API key\s*No plan limits/);
  expect(await page.evaluate(() => window.planUsageReads)).toBe(0);
  plan = await openPlan("plan=claude&empty");
  await expect(panel).toContainText("Send a message to see context usage.");
  await expect(plan).toContainText("5-hour limit");
  await page.goto(`${harnessBase}/harness-context-gauge.html`);
  await page.getByRole("button", { name: /^Context ·/ }).click();
  await expect(panel).toBeVisible();
  await expect(panel.locator("[data-plan-usage]")).toHaveCount(0);
  // Account switch (Chat-Prop-account-switch): accounts with their 5-hour
  // usage; a pick switches with Undo and the popup stays open on the new plan.
  plan = await openPlan("plan=claude");
  await expect(plan.locator("[data-plan-account-switch]")).toHaveCount(0);
  plan = await openPlan("plan=claude&accounts");
  await plan.locator("[data-plan-account-switch]").click();
  const accountMenu = page.getByRole("menu");
  await expect(accountMenu).toContainText("ada@acme.dev");
  await expect(accountMenu).toContainText("Claude Team");
  await expect(accountMenu).toContainText("91%");
  await expect(accountMenu.locator('[aria-current="true"]')).toContainText("ada@studio.dev");
  await expect(accountMenu).toContainText("Percent is each account's 5-hour limit. Switching applies to every Claude Code chat on this Mac.");
  await accountMenu.getByRole("menuitem", { name: /ada@acme\.dev/ }).click();
  await expect(plan).toContainText("Claude Team");
  await expect(plan.locator("[data-plan-account-switch]")).toContainText("ada@acme.dev");
  // Undo sits in the toast, outside the popup, so it closes the popup.
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.planAccountSelections)).toEqual(["ada@acme.dev", "ada@studio.dev"]);
  await page.getByRole("button", { name: /^Context ·/ }).click();
  await expect(panel.locator("[data-plan-account-switch]")).toContainText("ada@studio.dev");
  plan = await openPlan("plan=apikey&accounts");
  await expect(plan.locator("[data-plan-account-switch]")).toHaveCount(0);
  console.log("  [ok] account switch: per-account 5-hour usage, current marked, footnote, pick switches and redraws, Undo, none for one account or an API key");

  console.log("  [ok] plan usage: header, 5-hour/weekly and Cursor monthly meters, 80%/100% tones, limit copy, API key line, before the first message, none without a plan");

  expect(errors).toEqual([]);
}
