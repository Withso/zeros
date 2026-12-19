import { expect } from "@playwright/test";

export async function runToolsSmoke({ page, check }) {
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-tools.html`,
  );
  const trigger = page.locator("[data-composer-tools-trigger]");
  const panel = page.locator("[data-composer-tools]");
  // Cust-MCP-Chat #3: the chat's MCP servers are one flat list.
  const mcpGroup = panel.getByRole("list", { name: "MCP servers in this chat", exact: true });
  const status = (id) => panel.locator(`[data-tool-id="${id}"] [data-tool-status]`);
  const expandMcp = () => mcpGroup.waitFor({ state: "visible" });
  await trigger.focus(); // Intent warms before the click.
  await trigger.press("Enter");
  await expect(
    panel.getByRole("heading", { name: "MCP servers in this chat", exact: true }),
  ).toBeVisible();
  // Arun, 17 Dec: the trigger is the Customize icon alone; the count is in its name only.
  await expect(trigger).toHaveAccessibleName("Tools, 3 MCP servers");
  await expect(trigger).toHaveText("");
  await expect(trigger.locator("svg[data-customize-icon]")).toHaveCount(1);
  await expect(panel.locator("[data-tool-group]")).toHaveCount(3);
  await expect(panel.locator("li")).toHaveCount(3);
  await expect(
    panel.getByRole("button", { name: "Plugins, 2", exact: true }),
  ).toHaveAttribute("aria-expanded", "false");
  await expect(
    panel.getByRole("button", { name: "Apps, 2", exact: true }),
  ).toHaveAttribute("aria-expanded", "false");
  await panel.getByRole("button", { name: "Plugins, 2", exact: true }).click();
  const plugins = panel.getByRole("list", { name: "Plugins", exact: true });
  await expect(plugins.locator("li")).toHaveText([
    "Disabled plugin",
    "Notes plugin",
  ]);
  await expect(
    plugins.getByRole("img", { name: "Enabled", exact: true }),
  ).toHaveCount(1);
  await expect(
    plugins.getByRole("img", { name: "Disabled", exact: true }),
  ).toHaveCount(1);
  await expect(plugins.getByRole("img", { name: "Connected" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Apps, 2", exact: true }).click();
  const apps = panel.getByRole("list", { name: "Apps", exact: true });
  await expect(apps.getByRole("img", { name: "Available" })).toHaveCount(1);
  await expect(apps.locator("li")).toHaveText(["Disabled app", "Notes app"]);
  await expect(
    apps.getByRole("img", { name: "Disabled", exact: true }),
  ).toHaveCount(1);
  await expect(panel.locator("p")).toHaveCount(0);
  await expect(apps.getByRole("button", { name: /^Sign in/ })).toHaveCount(
    0,
  );
  await panel.getByRole("button", { name: "Apps, 2", exact: true }).click();
  await panel.getByRole("button", { name: "Plugins, 2", exact: true }).click();
  await expect(apps).toHaveCount(0);
  await expect(plugins).toHaveCount(0);
  await expect(mcpGroup.locator("li")).toHaveCount(3);
  await expect(panel.locator('[data-tool-id="codex_apps"]')).toContainText(
    "codex_apps",
  );
  await expect(
    panel.locator('[data-tool-id="codex_apps"] [data-tool-count]'),
  ).toHaveText("12 tools");
  await expect(status("broken")).toHaveText("Couldn’t connect");
  await expect(status("notes")).toHaveText("Needs sign-in");
  await expect(panel.locator('[data-tool-id="broken"]')).toContainText("Broken");
  // Cust-MCP-Chat #3: a working list has no Refresh; the open list refreshes
  // itself every 5 seconds and when the window gains focus.
  await expect(panel.getByRole("button", { name: "Refresh tools", exact: true })).toHaveCount(0);
  const refreshOpen = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const textAction = panel.getByRole("button", {
    name: "Sign in to Notes",
    exact: true,
  });
  const matchesToken = (action, token) =>
    action.evaluate((element, name) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      element.append(probe);
      const expected = getComputedStyle(probe).color;
      probe.remove();
      return getComputedStyle(element).color === expected;
    }, token);
  const textAppearance = () =>
    textAction.evaluate((element) => {
      const style = getComputedStyle(element);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d");
      context.fillStyle = style.color;
      context.fillRect(0, 0, 1, 1);
      const rgb = [...context.getImageData(0, 0, 1, 1).data]
        .slice(0, 3)
        .map((value) => value / 255);
      const max = Math.max(...rgb),
        min = Math.min(...rgb);
      const lightness = (max + min) / 2;
      return {
        padding: [
          style.paddingTop,
          style.paddingRight,
          style.paddingBottom,
          style.paddingLeft,
        ],
        background: style.backgroundColor,
        lightness,
        saturation: (max - min) / (1 - Math.abs(2 * lightness - 1)),
      };
    });
  const originalTheme = await page.evaluate(() =>
    document.documentElement.getAttribute("data-theme"),
  );
  try {
    for (const theme of ["dark", "light"]) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await panel.getByRole("heading", { name: "MCP servers in this chat", exact: true }).hover();
      await expect.poll(() => matchesToken(textAction, "--accent-text")).toBe(true);
      const normal = await textAppearance();
      expect(normal.padding).toEqual(["0px", "0px", "0px", "0px"]);
      expect(normal.background).toBe("rgba(0, 0, 0, 0)");
      await textAction.hover();
      // Hover moves toward more contrast: lighter in Dark, darker in Light.
      const lightness = expect.poll(async () => (await textAppearance()).lightness);
      if (theme === "dark") await lightness.toBeGreaterThan(normal.lightness + 0.01);
      else await lightness.toBeLessThan(normal.lightness - 0.01);
      // Sample the endpoint, not an intermediate color in the CSS transition.
      await expect
        .poll(() => matchesToken(textAction, "--composer-tool-action-hover"))
        .toBe(true);
      const hovered = await textAppearance();
      expect(hovered.padding).toEqual(normal.padding);
      expect(hovered.background).toBe("rgba(0, 0, 0, 0)");
      expect(Math.abs(hovered.saturation - normal.saturation)).toBeLessThan(
        0.03,
      );
    }
  } finally {
    await page.evaluate((value) => {
      if (value === null)
        document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", value);
    }, originalTheme);
  }
  check(
    "Tools lists MCP servers in this chat with status words, no Refresh, and unpadded Sign in that lightens on hover in both themes",
    true,
  );
  await panel.getByRole("button", { name: "Sign in to Notes" }).click();
  await expect(page.locator("#opened-url")).toHaveText(
    "https://auth.example/authorize?state=fixture",
  );
  await page.getByRole("button", { name: "Complete sign-in" }).click();
  await trigger.click();
  await expandMcp();
  await refreshOpen();
  await expect(status("notes")).toHaveText("4 tools");
  await expect(
    panel.getByRole("button", { name: "Sign in to Notes" }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  check(
    "Tools opens supported OAuth in the browser, refreshes, and restores keyboard focus",
    true,
  );
  await page.getByRole("button", { name: "Chat B", exact: true }).click();
  await trigger.click();
  await expandMcp();
  await expect(mcpGroup.locator("li")).toHaveCount(1);
  await expect(mcpGroup.locator("li")).toContainText("Calendar");
  await expect(
    panel.locator('[data-tool-group="plugins"]'),
  ).toHaveCount(0);
  await expect(panel.locator("[data-tool-group]")).toHaveCount(2);
  await expect(
    panel.getByRole("button", { name: "Apps, 1", exact: true }),
  ).toHaveAttribute("aria-expanded", "false");
  await expect(panel.getByRole("button", { name: /^Sign in/ })).toHaveCount(
    0,
  );
  await expect(status("calendar")).toHaveText("Needs sign-in");
  await expect(panel.locator("p")).toHaveCount(0);
  await page.getByRole("button", { name: "Chat A", exact: true }).click();
  await trigger.click();
  await expandMcp();
  await expect(mcpGroup.locator("li")).toHaveCount(3);
  check(
    "Tools isolates chat/provider snapshots and omits unsupported authentication",
    true,
  );
  await page.getByRole("button", { name: "Chat C", exact: true }).click();
  await trigger.click();
  await expandMcp();
  // Locally configured servers follow Zeros' ones, marked local.
  await expect(mcpGroup.locator("li")).toHaveCount(2);
  await expect(mcpGroup.locator("li").first()).toHaveAttribute("data-tool-id", "calendar");
  await expect(status("calendar")).toHaveText("4 tools");
  await expect(status("repo-tools")).toHaveText("local · 4 tools");
  await page.getByRole("button", { name: "Chat A", exact: true }).click();
  await trigger.click();
  await expandMcp();
  await expect(mcpGroup.locator("li")).toHaveCount(3);
  await expect(panel.locator("[data-tool-status]").filter({ hasText: "local ·" })).toHaveCount(0);
  check("Tools lists locally configured MCP servers after Zeros' ones, marked local", true);
  // 5.A.2: an agent that reports no tools of its own lists what Zeros gave it,
  // never a lasting "Preparing this chat's tools…".
  await page.getByRole("button", { name: "OpenCode chat", exact: true }).click();
  await trigger.click();
  await expandMcp();
  await expect(panel).not.toContainText("Preparing");
  await expect(mcpGroup.locator("li")).toHaveCount(3);
  await expect(status("gateway:linear")).toHaveText("24 tools");
  await expect(status("gateway:figma")).toHaveText("Needs sign-in");
  await expect(status("docs")).toHaveText("Not verified");
  await expect(panel.getByRole("button", { name: "Sign in to Figma" })).toBeVisible();
  await expect(trigger).toHaveAccessibleName("Tools, 3 MCP servers");
  // The frame's 360px popover (Cust-MCP-Chat #3).
  expect((await panel.boundingBox())?.width).toBe(360);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Chat A", exact: true }).click();
  check("Tools lists an OpenCode chat's MCP servers instead of waiting to prepare", true);
  for (const fixture of ["Empty inventory", "Unavailable inventory"]) {
    await page.getByRole("button", { name: fixture, exact: true }).click();
    await trigger.click();
    await refreshOpen();
    await expect(panel.locator("[data-tool-group]")).toHaveCount(0);
    await expect(panel.getByRole("status")).toHaveText(
      "No tools reported for this session.",
    );
    await expect(
      panel.getByRole("button", { name: "Refresh tools" }),
    ).toBeEnabled();
  }
  await page
    .getByRole("button", { name: "Restore inventory", exact: true })
    .click();
  await trigger.click();
  // An unavailable list does not poll: its Refresh button brings it back.
  await panel.getByRole("button", { name: "Refresh tools" }).click();
  await expect(panel.locator("[data-tool-group]")).toHaveCount(3);
  await expect(panel.getByRole("status")).toHaveCount(0);
  await expandMcp();
  await expect(mcpGroup.locator("li")).toHaveCount(3);
  check(
    "Tools hides empty groups and refresh restores entries after empty or unsupported inventory",
    true,
  );
  await page.getByRole("button", { name: "Fail refresh" }).click();
  await trigger.click();
  await expandMcp();
  await refreshOpen();
  await expect(panel.getByRole("alert")).toContainText("last confirmed");
  await expect(mcpGroup.locator("li")).toHaveCount(3);
  await page.getByRole("button", { name: "Toggle retained chat" }).click();
  await expect(panel).toHaveCount(0);
  const requests = await page.locator("#requests").textContent();
  await page.waitForTimeout(5_200);
  expect(await page.locator("#requests").textContent()).toBe(requests);
  check(
    "Tools retains confirmed rows on errors and stops polling in hidden chats",
    true,
  );
  await page.reload();
  await page
    .getByRole("button", { name: "Delay authentication", exact: true })
    .click();
  await trigger.click();
  await expandMcp();
  await panel.getByRole("button", { name: "Sign in to Notes" }).click();
  await expect(page.locator("#pending-auth")).toHaveText("1");
  await page
    .getByRole("button", { name: "Switch account", exact: true })
    .click();
  await trigger.click();
  await expandMcp();
  await panel.getByRole("button", { name: "Sign in to Notes" }).click();
  await expect(page.locator("#pending-auth")).toHaveText("2");
  await page
    .getByRole("button", { name: "Release authentication", exact: true })
    .click();
  await expect(page.locator("#opened-count")).toHaveText("1");
  check(
    "Account changes discard stale OAuth links without blocking the new authentication action",
    true,
  );

  await page.reload();
  await page.getByRole("button", { name: "Cold chat", exact: true }).click();
  await trigger.click();
  await expandMcp();
  await expect(mcpGroup.locator("li")).toHaveCount(3);
  await expect(page.locator("#preparations")).toHaveText("1");
  await refreshOpen();
  await expect(mcpGroup.locator("li")).toHaveCount(3);
  await expect(page.locator("#preparations")).toHaveText("1");
  check(
    "Opening Tools prepares a cold chat without sending a message or closing the popover",
    true,
  );

  await page.reload();
  await page
    .getByRole("button", { name: "Claude skills", exact: true })
    .click();
  const editor = page.locator(
    "[data-claude-skills-composer] [contenteditable=true]",
  );
  await editor.fill("/");
  await expect(page.locator("#command-opens")).toHaveText("1");
  await expect(page.locator("#command-submissions")).toHaveText("0");
  await page.getByRole("button", { name: /^Skills/ }).click();
  await expect(page.getByRole("option", { name: /simplify/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(editor).toBeFocused();
  check(
    "Claude bundled skills appear in an already open slash picker without submitting a message",
    true,
  );
}
