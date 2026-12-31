/* global document, getComputedStyle, navigator, window, Event, requestAnimationFrame, sessionStorage */
import { expect } from "@playwright/test";
import { runProviderUsageObservationSmoke } from "./ui-smoke-provider-usage-observation.mjs";
import { runProviderIdentitySmoke } from "./ui-smoke-provider-identity.mjs";

export async function runSubscriptionSmoke({ page, check }) {
  const base = new URL(page.url()).origin;
  await runProviderIdentitySmoke({ page, check });
  await runCursorTeamSmoke({ page, check });
  await runProviderKeyRefreshSmoke({ page, check });
  await runProviderApiKeySourceSmoke({ page, check });
  await runQueueSmoke({ page, check });
  await page.goto(
    `${base}/apps/desktop/src/renderer/harnesses/harness-model-menu.html?disconnected=claude`,
  );
  await page.getByRole("button", { name: /^Model:/ }).click();
  const search = page.getByPlaceholder("Search models");
  const claudeSection = page.locator("[data-model-section-title]").filter({ hasText: /^Claude Code$/ });
  await search.fill("opus");
  await expect(page.getByRole("option")).toHaveCount(0);
  for (const query of ["sonnet", "haiku", "fable"]) {
    await search.fill(query);
    await expect(claudeSection).toHaveCount(0);
  }
  await search.fill("gpt");
  await expect(
    page.locator("[data-model-section-title]").filter({ hasText: /^Codex$/ }),
  ).toBeVisible();
  await page.goto(
    `${base}/apps/desktop/src/renderer/harnesses/harness-model-menu.html?disconnected=claude,codex,cursor`,
  );
  await page.getByRole("button", { name: /^Model:/ }).click();
  await page.getByPlaceholder("Search models").fill("Opus");
  await expect(
    page.getByText("No models match “Opus”", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("option")).toHaveCount(0);
  await page.goto(`${base}/apps/desktop/src/renderer/harnesses/harness-model-menu.html`);
  await page.getByRole("button", { name: /^Model:/ }).click();
  for (const query of ["sonnet", "haiku", "fable"]) {
    await page.getByPlaceholder("Search models").fill(query);
    await expect(
      page.locator("[data-model-section-title]").filter({ hasText: /^Claude Code$/ }),
    ).toBeVisible();
  }
  check(
    "Disconnected providers never reappear as fallback composer models",
    true,
  );
  // Chat-Pick-17: a signed-out favorite opens its sign-in in place.
  await page.goto(`${base}/apps/desktop/src/renderer/harnesses/harness-model-menu.html`);
  await page.goto(`${base}/apps/desktop/src/renderer/harnesses/harness-model-menu.html?disconnected=codex`);
  await page.getByRole("button", { name: /^Model:/ }).click();
  await page.locator("[cmdk-item][data-model-favorite]").filter({ hasText: "GPT-6.2 Sol" }).click();
  const signInCard = page.locator('[data-model-signin-card="codex"]');
  await expect(signInCard).toBeVisible();
  await expect(page.locator("[data-model-picker]")).toHaveCount(0);
  await expect(signInCard).toContainText("Codex");
  await signInCard.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(signInCard.getByRole("alert")).toContainText("only in the Zeros Mac app");
  await page.keyboard.press("Escape");
  await expect(signInCard).toHaveCount(0);
  await expect(page.locator("[data-model-pill-label]")).toHaveText(/^Opus 5\.5/);
  check(
    "A signed-out favorite opens its sign-in card in place; Esc keeps the current model",
    true,
  );
  await runLocalAgentAccessSmoke({ page, check });
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-subscription.html`,
  );
  const counts = () =>
    page.locator("#counts").evaluate((el) => JSON.parse(el.textContent));
  const names = { claude: "Claude Code", codex: "Codex", cursor: "Cursor" };
  for (const provider of ["claude", "codex", "cursor"]) {
    await page.getByRole("button", { name: provider, exact: true }).click();
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click();
    const id = await page
      .locator("[data-user-prompt]")
      .getAttribute("data-message-id");
    let before = await counts();
    await expect(page.locator("[data-authentication-notice]")).toBeVisible();
    await expect(page.getByText("AGENT STOPPED", { exact: true })).toHaveCount(
      0,
    );
    await page.getByRole("button", { name: "Toggle read-only transcript" }).click();
    await expect(page.locator('[data-authentication-status="required"]')).toHaveCount(1);
    await expect(page.locator("[data-authentication-notice]")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Toggle read-only transcript" }).click();
    await expect(page.locator("[data-authentication-notice]")).toBeVisible();
    await page.getByRole("button", { name: "Stale credential hint" }).click();
    await expect(
      page.locator("[data-authentication-notice]"),
    ).not.toContainText("is connected");
    await expect(
      page.getByRole("button", { name: "Continue", exact: true }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Stale credential hint" }).click();
    if (provider === "claude") {
      await page
        .getByLabel("Message", { exact: true })
        .fill("Still not signed in");
      await page
        .getByRole("button", { name: "Send message", exact: true })
        .click();
      await expect(page.locator("#session-status")).toHaveText("auth-required");
      await expect(page.locator("[data-user-prompt]")).toHaveCount(2);
      await expect(page.getByText("AGENT STOPPED", { exact: true })).toHaveCount(0);
      await expect(page.locator('[data-authentication-status="required"]')).toHaveCount(1);
      await expect(page.locator('[data-authentication-status="signed-in"]')).toHaveCount(0);
      await expect(page.locator("[data-authentication-notice]")).toBeVisible();
      before = await counts();
    }
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    expect((await counts()).browser).toBe(before.browser);
    await expect(
      page.getByRole("tab", { name: names[provider], exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await page
      .getByRole("button", {
        name: `Configure ${provider === "claude" ? "Claude" : names[provider]}`,
        exact: true,
      })
      .click();
    await expect(page.getByRole("switch", { name: /^Enable / })).toHaveCount(0);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "API", exact: true }),
    ).toBeVisible();
    const custom = dialog.getByRole("region", { name: "Custom providers", exact: true });
    const add = custom.getByRole("button", { name: "Add provider", exact: true });
    const account = dialog.getByRole("button", { name: "Account", exact: true });
    const cli = dialog.getByRole("button", { name: "CLI", exact: true });
    if (provider === "cursor") {
      await expect(custom).toHaveCount(0);
      await expect(cli).toHaveCount(0);
      await account.click();
    } else {
      await expect(cli).toBeVisible();
      await expect(add).toBeEnabled();
    }
    if (provider === "claude") {
      await add.click();
      const picker = page.getByRole("dialog", { name: "Add provider", exact: true });
      await picker.getByRole("button", { name: /^Amazon Bedrock\b/ }).click();
      const drawer = page.getByRole("dialog", { name: "Amazon Bedrock", exact: true });
      const footer = drawer.locator('[data-slot="sheet-footer"]');
      const save = footer.getByRole("button", { name: "Save provider", exact: true });
      const region = drawer.getByLabel("AWS region");
      const profile = drawer.getByLabel("AWS profile");
      await region.fill("invalid");
      await expect(drawer.getByText("Enter an AWS region such as us-east-1.", { exact: true })).toBeVisible();
      await expect(save).toBeDisabled();
      await region.fill("eu-west-1");
      await profile.fill("invalid/profile");
      await expect(drawer.getByText("Use letters, numbers, spaces, or _ + = , . @ -.", { exact: true })).toBeVisible();
      await expect(save).toBeDisabled();
      await profile.fill("fixture");
      await expect(save).toBeEnabled();
      await save.click();
      await expect(drawer).toHaveCount(0);
      const saved = custom.getByRole("button", { name: "Amazon Bedrock eu-west-1", exact: true });
      await expect(saved).toBeVisible();
      await page.keyboard.press("Escape");
      const summary = page.getByRole("button", { name: "Amazon Bedrock · eu-west-1", exact: true });
      await expect(summary).toBeVisible();
      await summary.click();
      await saved.click();
      await expect(region).toHaveValue("eu-west-1");
      await expect(profile).toHaveValue("fixture");
      await footer.getByRole("button", { name: "Cancel", exact: true }).click();
      await account.click();
      await expect(account).toHaveAttribute("aria-pressed", "true");
      check("Local Claude validates, saves and reopens Bedrock in Custom providers, then switches to Account", true);

      await add.click();
      await picker.getByRole("button", { name: /^Google Cloud Vertex AI\b/ }).click();
      const google = page.getByRole("dialog", { name: "Google Cloud Vertex AI", exact: true });
      const saveGoogle = google.getByRole("button", { name: "Save provider", exact: true });
      const project = google.getByLabel("Project ID");
      const location = google.getByLabel("Region");
      await expect(saveGoogle).toBeDisabled();
      await project.fill("My Project");
      await expect(google.getByText("Enter a project ID such as my-project-123.", { exact: true })).toBeVisible();
      await project.fill("fixture-project");
      await expect(saveGoogle).toBeEnabled();
      await location.fill("US East");
      await expect(google.getByText("Enter a region such as global, us or eu.", { exact: true })).toBeVisible();
      await expect(saveGoogle).toBeDisabled();
      await location.fill("");
      await saveGoogle.click();
      await expect(google).toHaveCount(0);
      const savedGoogle = custom.getByRole("button", { name: "Google Cloud Vertex AI fixture-project", exact: true });
      await expect(savedGoogle).toBeVisible();
      await page.keyboard.press("Escape");
      const googleSummary = page.getByRole("button", { name: "Google Cloud Vertex AI · global", exact: true });
      await expect(googleSummary).toBeVisible();
      await googleSummary.click();
      await savedGoogle.click();
      await expect(project).toHaveValue("fixture-project");
      await google.getByRole("button", { name: "Cancel", exact: true }).click();
      await account.click();
      await expect(account).toHaveAttribute("aria-pressed", "true");
      await expect(savedGoogle).toHaveCount(0);
      check("Local Claude validates, saves and reopens Google Cloud Vertex AI, then switches to Account", true);
    } else {
      await expect(dialog.getByRole("button", { name: /^Amazon Bedrock\b/ })).toHaveCount(0);
    }
    await expect(dialog.getByRole("status")).toHaveText(
      `Sign in through ${provider === "codex" ? "ChatGPT" : provider === "claude" ? "Claude" : "Cursor"} to use your subscription`,
    );
    await expect(
      dialog.getByRole("button", {
        name: `Refresh ${provider === "claude" ? "Claude" : names[provider]} subscription`,
      }),
    ).toHaveText("");
    await dialog
      .getByRole("button", { name: "Connect via subscription", exact: true })
      .click();
    await expect
      .poll(async () => (await counts()).browser)
      .toBe(before.browser + 1);
    await expect(
      dialog.getByText(/Sign-in expires after 5 minutes\./),
    ).toBeVisible();
    if (provider === "claude") {
      await expect(dialog.getByLabel("Claude sign-in code")).toHaveCount(0);
      await dialog.getByRole("button", { name: "Use a sign-in code" }).click();
      await dialog
        .getByLabel("Claude sign-in code")
        .fill("fixture-code#fixture-state");
      await dialog.getByRole("button", { name: "Submit code" }).click();
      await expect(dialog.getByRole("status")).toContainText("is connected");
      await page.keyboard.press("Escape");
    } else {
      await dialog.getByRole("button", { name: "Cancel sign-in" }).click();
      await expect(dialog.getByRole("alert")).toContainText("canceled");
      await dialog
        .getByRole("button", { name: "Connect via subscription" })
        .click();
      await expect
        .poll(async () => (await counts()).browser)
        .toBe(before.browser + 2);
      await page.keyboard.press("Escape");
      await page
        .getByRole("button", { name: "Complete browser login" })
        .click();
    }
    await expect(dialog).not.toBeVisible();
    await expect(
      page.getByRole("button", {
        name: "Connected via subscription",
        exact: true,
      }),
    ).toBeVisible();
    const info = page.getByRole("region", {
      name: `${provider === "claude" ? "Claude" : names[provider]} account information`,
    });
    await expect(info).toContainText("user@example.test");
    await expect(info.getByRole("progressbar").first()).toHaveAttribute(
      "aria-valuenow",
      "20",
    );
    await expect(info).toContainText("Resets in");
    await page.getByRole("button", { name: "Return to chat" }).click();
    await expect(
      page.getByRole("button", { name: "Continue", exact: true }),
    ).toHaveCount(0);
    expect((await counts()).prompts).toBe(before.prompts);
    const message =
      provider === "codex"
        ? "Please continue with the original request"
        : "Continue";
    await page.getByLabel("Message", { exact: true }).fill(message);
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click();
    await expect
      .poll(async () => (await counts()).prompts)
      .toBe(before.prompts + 1);
    expect((await counts()).newTurn).toBe(true);
    expect((await counts()).includedContext).toBe(true);
    expect((await counts()).newMessage).toBe(message);
    expect((await counts()).savedDuringReconnection).toBe(true);
    if (provider === "codex") {
      expect((await counts()).closed).toBe(before.closed + 1);
      expect((await counts()).resumed).toBe(before.resumed + 1);
    }
    await expect(page.locator("[data-user-prompt]")).toHaveCount(
      provider === "claude" ? 3 : 2,
    );
    await expect(page.locator("[data-user-prompt]").first()).toHaveAttribute(
      "data-message-id",
      id,
    );
    check(
      `${provider}: ordinary sends retain the chat and original context, then settle the blocked turn`,
      true,
    );
    await expect(page.getByText("AGENT STOPPED", { exact: true })).toHaveCount(0);
    await expect(page.locator('[data-authentication-status="signed-in"]')).toHaveCount(
      provider === "claude" ? 2 : 1,
    );
    await expect(page.locator("[data-authentication-notice]")).toHaveCount(0);
    await page.getByLabel("Message", { exact: true }).fill("Another message");
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click();
    await expect
      .poll(async () => (await counts()).prompts)
      .toBe(before.prompts + 2);
    expect((await counts()).includedContext).toBe(false);

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page
      .getByRole("button", { name: "Connected via subscription", exact: true })
      .click();
    const accountPicker = dialog.getByRole("radiogroup", {
      name: `${provider === "claude" ? "Claude" : names[provider]} accounts`,
    });
    const firstAccount = accountPicker.getByRole("radio", {
      name: "user@example.test · Pro",
      exact: true,
    });
    const secondAccount = accountPicker.getByRole("radio", {
      name: "second@example.test · Pro",
      exact: true,
    });
    await expect(firstAccount).toBeChecked();
    await expect(accountPicker).not.toContainText("Device account");
    await dialog
      .getByRole("button", { name: "Add account", exact: true })
      .click();
    await dialog
      .getByRole("button", { name: "Cancel sign-in", exact: true })
      .click();
    await expect(firstAccount).toBeChecked();
    await dialog
      .getByRole("button", { name: "Add account", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Complete browser login" }).click();
    await page
      .getByRole("button", { name: "Connected via subscription", exact: true })
      .click();
    await expect(secondAccount).toBeChecked();
    await page.keyboard.press("Escape");
    await expect(info).toContainText("second@example.test");
    await expect(info.getByRole("progressbar").first()).toHaveAttribute(
      "aria-valuenow",
      "70",
    );
    await page
      .getByRole("button", { name: "Connected via subscription", exact: true })
      .click();
    await firstAccount.click();
    await expect(firstAccount).toBeChecked();
    await expect(dialog.getByRole("status")).toHaveText(
      "user@example.test is connected",
    );
    await secondAccount.click();
    await expect(secondAccount).toBeChecked();
    const secondId = (await counts()).selectedAccount;
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Expire selected account", exact: true }).click();
    await page.getByRole("button", { name: `Configure ${provider === "claude" ? "Claude" : names[provider]}`, exact: true }).click();
    await expect(dialog.getByText(/second@example.test.*Sign in required/)).toBeVisible();
    const beforeReconnect = (await counts()).browser;
    await dialog.getByRole("button", { name: "Sign in to second@example.test", exact: true }).click();
    await expect.poll(async () => (await counts()).browser).toBe(beforeReconnect + 1);
    await expect(dialog.getByRole("button", { name: "Cancel sign-in", exact: true })).toBeEnabled();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Complete browser login", exact: true }).click();
    await page.getByRole("button", { name: "Connected via subscription", exact: true }).click();
    await expect(accountPicker.getByRole("radio")).toHaveCount(2);
    await expect(secondAccount).toBeChecked();
    await expect(dialog.getByRole("status")).toHaveText("second@example.test is connected");
    await page.keyboard.press("Escape");
    check(`${provider}: saved-account Sign in opens the browser and renews the same entry`, true);
    await page
      .getByRole("button", { name: "Return to chat", exact: true })
      .click();
    const priorPrompts = (await counts()).prompts;
    await page
      .getByLabel("Message", { exact: true })
      .fill("Continue with this account");
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click();
    await expect
      .poll(async () => (await counts()).prompts)
      .toBe(priorPrompts + 1);
    expect((await counts()).dispatchedAccount).toBe(secondId);
    expect((await counts()).replayedHistory).toBe(true);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page
      .getByRole("button", { name: "Connected via subscription", exact: true })
      .click();
    await dialog
      .getByRole("button", {
        name: "Account options for second@example.test",
        exact: true,
      })
      .click();
    const disconnect = page.getByRole("menuitem", { name: "Disconnect", exact: true });
    const red = await disconnect.evaluate((el) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--red-text)";
      el.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    await expect(disconnect).toHaveCSS("color", red);
    await disconnect.focus();
    await expect(disconnect).toHaveCSS("color", red);
    await disconnect.click();
    await expect(dialog.getByRole("status")).toContainText("Sign in through");
    await expect(accountPicker.getByRole("radio")).toHaveCount(1);
    await expect(firstAccount).not.toBeChecked();
    await firstAccount.click();
    await expect(dialog.getByRole("status")).toHaveText(
      "user@example.test is connected",
    );
    await page.keyboard.press("Escape");
    await page
      .getByRole("button", { name: "Return to chat", exact: true })
      .click();
    check(
      `${provider}: account switching, cancellation, removal and fresh-session context`,
      true,
    );
  }
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("button", { name: "Connected via subscription", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "API", exact: true }).click();
  await dialog.getByLabel("Cursor API key").fill("fixture-api-key");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    dialog.getByText("Cursor API key configured", { exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Connected via API", exact: true }),
  ).toBeVisible();
  check("Only the selected method supplies the connection label", true);

  await page.getByRole("tab", { name: "Claude Code", exact: true }).click();
  await page
    .getByRole("button", { name: "Connected via subscription", exact: true })
    .click();
  await page.clock.install();
  const beforeCli = await counts();
  await dialog.getByRole("button", { name: "CLI", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "Open terminal", exact: true }),
  ).toBeVisible();
  expect((await counts()).terminals).toBe(beforeCli.terminals);
  const widthBefore = (await dialog.boundingBox()).width;
  await dialog
    .getByRole("button", { name: "Open terminal", exact: true })
    .click();
  await expect
    .poll(async () => (await counts()).terminals)
    .toBe(beforeCli.terminals + 1);
  expect((await dialog.boundingBox()).width).toBe(widthBefore);
  expect((await counts()).browser).toBe(beforeCli.browser);
  expect((await counts()).terminalLoginProvider).toBe("claude");
  expect((await counts()).terminalWrites).toBe(0);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() =>
    navigator.clipboard.writeText("fixture-terminal-code"),
  );
  await dialog
    .getByRole("button", { name: "Paste into terminal", exact: true })
    .click();
  await expect
    .poll(async () => (await counts()).lastTerminalInput)
    .toBe("fixture-terminal-code");
  expect((await counts()).terminalWrites).toBe(1);
  await page.clock.fastForward(5 * 60_000 + 1);
  await expect(dialog.getByRole("alert")).toContainText("Sign-in timed out");
  await page.keyboard.press("Escape");
  check(
    "CLI opens an inline terminal and stops waiting after five minutes",
    true,
  );

  await page.getByRole("button", { name: "Toggle retained surface" }).click();
  const hiddenReads = (await counts()).reads;
  const hiddenUsageReads = (await counts()).usageReads;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.clock.fastForward(31 * 60_000);
  expect((await counts()).reads).toBe(hiddenReads);
  expect((await counts()).usageReads).toBe(hiddenUsageReads);
  check("Hidden connection surfaces do not poll or respond to focus", true);
  await runUsageSmoke({ page, check });

  for (const provider of ["claude", "codex", "cursor"]) {
    await page.goto(`${base}/apps/desktop/src/renderer/harnesses/harness-subscription.html?cloudProvider=${provider}`);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    const cloudDialog = page.getByRole("dialog", { name: names[provider], exact: true });
    await expect(cloudDialog.getByRole("button", { name: "Account", exact: true })).toBeVisible();
    await expect(cloudDialog.getByRole("region", { name: "Custom providers", exact: true })).toHaveCount(0);
    await expect(cloudDialog.getByRole("button", { name: "Add provider", exact: true })).toHaveCount(0);
    check(`${provider}: cloud connections omit Custom providers`, true);
  }
}

export async function runUsageSmoke({ page, check }) {
  const base = new URL(page.url()).origin;
  const counts = () => page.locator("#counts").evaluate((el) => JSON.parse(el.textContent));
  for (const provider of ["claude", "codex", "cursor"]) {
    await page.goto(`${base}/apps/desktop/src/renderer/harnesses/harness-subscription.html?usage=${provider}&holdUsage=1`);
    const name = { claude: "Claude", codex: "Codex", cursor: "Cursor" }[provider];
    const info = page.getByRole("region", { name: `${name} account information` });
    const loading = info.getByText("Loading usage limits", { exact: true });
    const refresh = info.getByRole("button", { name: `Refresh ${name} usage` });
    await expect(loading).toBeVisible();
    await expect(info.getByRole("progressbar")).toHaveCount(0);
    await expect(info).not.toContainText("Not available");
    await expect(page.getByRole("heading", { name: "Authentication", exact: true })).toHaveCount(0);
    await expect(info.getByRole("link", { name: /^View usage in/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Connected via subscription", exact: true })).toHaveCSS("height", "28px");
    await page.getByRole("button", { name: "Release usage responses" }).click();
    await expect(info.getByRole("progressbar").first()).toHaveAttribute("aria-valuenow", "20");
    await expect(loading).toHaveCount(0);

    await page.getByRole("button", { name: "Hold usage responses" }).click();
    await page.getByRole("button", { name: "Return to chat" }).click();
    const beforeReturn = (await counts()).usageReads;
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(refresh).toHaveAttribute("aria-busy", "true");
    await expect(refresh.locator("[data-run-stream]")).toHaveCount(1);
    expect((await counts()).usageReads).toBe(beforeReturn + 1);
    await expect(loading).toHaveCount(0);
    await expect(info.getByRole("progressbar").first()).toHaveAttribute("aria-valuenow", "20");
    await page.getByRole("button", { name: "Release usage responses" }).click();
    await expect(refresh).toHaveAttribute("aria-busy", "false");

    await page.reload();
    await expect(info.getByRole("progressbar").first()).toHaveAttribute("aria-valuenow", "20");
    await expect(loading).toHaveCount(0);
    await expect(refresh).toHaveAttribute("aria-busy", "true");
    await page.getByRole("button", { name: "Release usage responses" }).click();
    await expect(refresh).toHaveAttribute("aria-busy", "false");
    check(`${provider}: first-load spinner, retained usage on return and restart, and 28px connection button`, true);
  }
  const refresh = page.getByRole("button", { name: "Refresh Cursor usage" });
  const reads = (await counts()).usageReads;
  await page.clock.fastForward(29 * 60_000);
  expect((await counts()).usageReads).toBe(reads);
  await page.getByRole("button", { name: "Hold usage responses" }).click();
  await page.clock.fastForward(60_001);
  await expect(refresh).toHaveAttribute("aria-busy", "true");
  expect((await counts()).usageReads).toBe(reads + 1);
  await expect(page.getByText("Loading usage limits", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Release usage responses" }).click();
  await expect(refresh).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Toggle retained surface" }).click();
  const hiddenReads = (await counts()).usageReads;
  await page.clock.fastForward(31 * 60_000);
  expect((await counts()).usageReads).toBe(hiddenReads);
  check("Usage refreshes every 30 minutes while visible and pauses while hidden", true);
  await runProviderUsageObservationSmoke({ page, check });
}

export async function runCursorTeamSmoke({ page, check }) {
  const base = new URL(page.url()).origin;
  const fixture = `${base}/apps/desktop/src/renderer/harnesses/harness-subscription.html`;
  await page.goto(`${fixture}?usage=cursor`);
  await expect(page.getByRole("region", { name: "Cursor account information" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Cursor team" })).toHaveCount(0);
  await expect(page.locator("[data-cursor-team-fixture]")).toHaveCount(0);
  check("A Cursor login without a Team plan shows no team choice", true);
  for (const theme of ["dark", "light"]) {
    await page.goto(`${fixture}?usage=cursor&teams&theme=${theme}`);
    const team = page.locator("[data-cursor-team-fixture]").getByRole("combobox", { name: "Cursor team" });
    await expect(team).toHaveText("Design");
    // The provider card names the chosen team as its organization.
    await expect(page.getByRole("region", { name: "Cursor account information" })).toContainText("Design");
    await team.click();
    await page.getByRole("option", { name: "Platform" }).click();
    await expect(team).toHaveText("Platform");
    await expect(page.getByRole("region", { name: "Cursor account information" })).toContainText("Platform");
    const selections = await page.evaluate(() => globalThis.teamFixture.selections);
    check(`${theme} Team plan chooses a team for the selected login`, selections.length === 1 && selections[0].teamId === 9 && typeof selections[0].accountId === "string");
  }
}

export async function runProviderKeyRefreshSmoke({ page, check }) {
  const base = new URL(page.url()).origin;
  await page.goto(`${base}/apps/desktop/src/renderer/harnesses/harness-subscription.html?usage=cursor`);
  await page.getByRole("button", { name: "Connected via subscription", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "API", exact: true }).click();
  const configured = dialog.getByText("Cursor API key configured", { exact: true });
  // Another retained surface/window changes the native slot. The open form
  // must revalidate presence without reading the secret into the renderer.
  const updateKey = async (present) => page.evaluate(async (present) => {
    const { nativeInvoke } = await import("/apps/desktop/src/renderer/platform/runtime.ts");
    const { providerAuthChanged } = await import("/apps/desktop/src/renderer/platform/provider-auth-state.ts");
    await nativeInvoke(present ? "keychain_set" : "keychain_delete", { account: "cursor-api-key", value: "fixture-api-key" });
    providerAuthChanged();
  }, present);
  await updateKey(true);
  await expect(configured).toBeVisible();
  await expect(dialog.getByLabel("Cursor API key")).toHaveValue("");
  await updateKey(false);
  await expect(configured).toHaveCount(0);
  check("Provider key presence follows shared credential updates without populating the secret input", true);
}

export async function runProviderApiKeySourceSmoke({ page, check }) {
  const base = new URL(page.url()).origin;
  const fixture = `${base}/apps/desktop/src/renderer/harnesses/harness-subscription.html`;
  for (const [provider, vendor, variable] of [
    ["claude", "Anthropic", "ANTHROPIC_API_KEY"],
    ["codex", "OpenAI", "OPENAI_API_KEY"],
    ["cursor", "Cursor", "CURSOR_API_KEY"],
  ]) {
    await page.goto(`${fixture}?apiKey=${provider}`);
    const connection = page.getByRole("button", {
      name: new RegExp(`^(Configure ${provider === "claude" ? "Claude" : provider === "codex" ? "Codex" : "Cursor"}|Connected via API)$`),
    });
    await connection.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel(`${vendor} API key`, { exact: true })).toBeEnabled();
    expect(await dialog.innerText()).toContain(`${vendor} API key provided by ${variable}`);
    await expect(page.getByRole("button", { name: "Connected via API", exact: true, includeHidden: true })).toHaveCount(1);
    await expect(dialog.getByText(`No ${vendor} API key configured`, { exact: true })).toHaveCount(0);
    await expect(dialog.getByLabel(`${vendor} API key`, { exact: true })).toHaveValue("");
    await expect(dialog.getByRole("button", { name: "Remove", exact: true })).toHaveCount(0);
    await dialog.getByLabel(`${vendor} API key`, { exact: true }).fill("fixture-saved-key");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog.getByText(`${vendor} API key configured`, { exact: true })).toBeVisible();
    await expect(dialog.getByLabel(`${vendor} API key`, { exact: true })).toHaveValue("");
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(dialog.getByText(`${vendor} API key provided by ${variable}`, { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Remove", exact: true })).toHaveCount(0);
    check(`${provider}: Settings reports an inherited API key and manages only the saved key`, true);
  }

  for (const read of ["hold", "error"]) {
    await page.goto(`${fixture}?apiKey=cursor&keySource=none&keyRead=${read}`);
    await page.getByRole("button", { name: "Configure Cursor", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(read === "hold" ? "Checking Cursor API key…" : "Could not check the saved Cursor API key", { exact: true })).toBeVisible();
    await expect(dialog.getByText("No Cursor API key configured", { exact: true })).toHaveCount(0);
    await page.evaluate(() => window.__keyPresence.resume());
    await expect(dialog.getByText("No Cursor API key configured", { exact: true })).toBeVisible();
    check(`Cursor: ${read} credential read is not reported as a missing key and recovers`, true);
  }

  await page.goto(`${fixture}?apiKey=cursor&keySource=none&keyRead=hold`);
  await page.getByRole("button", { name: "Configure Cursor", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Checking Cursor API key…", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__keyPresence.pending())).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Toggle retained surface", exact: true }).click();
  const hiddenReads = await page.evaluate(() => window.__keyPresence.reads());
  await page.evaluate(async () => {
    await window.__ZEROS_NATIVE__.invoke("keychain_set", { account: "cursor-api-key", value: "fixture-shared-key" });
    window.__keyPresence.setMode(null);
    window.dispatchEvent(new Event("focus"));
  });
  expect(await page.evaluate(() => window.__keyPresence.reads())).toBe(hiddenReads);
  await page.getByRole("button", { name: "Toggle retained surface", exact: true }).click();
  await page.getByRole("button", { name: /^(Configure Cursor|Connected via API)$/ }).click();
  const remove = dialog.getByRole("button", { name: "Remove", exact: true });
  await expect(remove).toBeVisible();
  expect(await page.getByRole("button", { name: "Connected via API", exact: true, includeHidden: true }).count()).toBe(1);
  // Settle the original missing-key read only after the new saved key is shown.
  await page.evaluate(async () => {
    window.__keyPresence.release();
    await new Promise(requestAnimationFrame);
  });
  await expect(remove).toBeVisible();
  const confirmedReads = await page.evaluate(() => window.__keyPresence.reads());
  await page.evaluate(() => window.__keyPresence.setMode("error"));
  await expect.poll(() => page.evaluate(() => window.__keyPresence.reads())).toBeGreaterThan(confirmedReads);
  await expect(remove).toBeVisible();
  await expect(dialog.getByText("Cursor API key configured", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Cursor API key", { exact: true })).toHaveValue("");
  check("Cursor: hidden Settings pauses presence reads and retains the new saved key through stale replies and refresh failures", true);
}

export async function runQueueSmoke({ page, check }) {
  const base = new URL(page.url()).origin;
  await page.clock.install();
  for (const provider of ["claude", "codex", "cursor"]) {
    await page.goto(`${base}/apps/desktop/src/renderer/harnesses/harness-subscription.html?queue=${provider}`);
    const prompt = page.getByLabel("Message", { exact: true });
    const send = async (text) => { await prompt.fill(text); await page.getByRole("button", { name: "Send message", exact: true }).click(); };
    const row = (text) => page.locator("[data-queued-id]").filter({ has: page.getByText(text, { exact: true }) });
    const action = async (text, label) => { await row(text).hover(); await row(text).getByRole("button", { name: label, exact: true }).click(); };
    await send("A");
    await expect(page.locator("#queue-status")).toHaveText("streaming");
    for (const text of ["B", "C", "D"]) await send(text);
    await expect(page.locator("[data-queued-id]")).toHaveCount(3);
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(page.getByRole("button", { name: "3 queued messages · Paused after Stop" })).toBeVisible();
    await expect(page.locator("#queue-status")).toHaveText("ready");
    await action("B", "Edit"); await prompt.fill("edited B");
    await page.getByRole("button", { name: "Save message", exact: true }).click();
    await expect(page.locator("#queue-prompts")).toHaveText('["A"]');
    await action("C", "Send now");
    await expect(page.locator("#queue-prompts")).toHaveText('["A","C"]');
    // The fixture's load creates an empty native thread. Stop can settle A
    // before any history was delivered, so C must still carry that context.
    expect(await page.evaluate(() => window.__queueReplayRequests)).toEqual([false, true]);
    await page.getByRole("button", { name: "Finish turn", exact: true }).click();
    await expect(page.locator("#queue-prompts")).toHaveText('["A","C","edited B"]');
    expect(await page.evaluate(() => window.__queueReplayRequests)).toEqual([false, true, false]);
    check(`${provider}: Stop preserves fresh-thread replay and successful delivery clears it`, true);
    await page.getByRole("button", { name: "Finish turn", exact: true }).click();
    await expect(page.locator("#queue-prompts")).toHaveText('["A","C","edited B","D"]');
    await expect(page.locator("[data-queued-id]")).toHaveCount(0);
    await send("E"); await action("E", "Send now");
    await page.clock.fastForward(60_000);
    await expect(row("E").getByRole("button", { name: "Sending…", exact: true })).toBeDisabled();
    await expect(row("E").getByRole("button", { name: "Edit", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await page.getByRole("button", { name: "Return to queue", exact: true }).click();
    await expect(row("E").getByRole("button", { name: "Send now", exact: true })).toBeEnabled();
    await expect(row("E").getByRole("button", { name: "Edit", exact: true })).toBeEnabled();
    await expect(row("E").getByRole("button", { name: "Delete", exact: true })).toBeEnabled();
    await expect(page.getByRole("button", { name: "1 queued message · Paused after Stop" })).toBeVisible();
    await expect(page.locator("#queue-prompts")).toHaveText('["A","C","edited B","D"]');
    // A newly composed message also releases Stop and drains remaining work.
    await send("F");
    await expect(page.locator("#queue-prompts")).toHaveText('["A","C","edited B","D","F"]');
    await page.getByRole("button", { name: "Finish turn", exact: true }).click();
    await expect(page.locator("#queue-prompts")).toHaveText('["A","C","edited B","D","F","E"]');
    await send("G"); await action("G", "Send now");
    await page.clock.fastForward(60_000);
    await page.getByRole("button", { name: "Confirm delivery", exact: true }).click();
    await expect(row("G")).toHaveCount(0);
    await send("H"); await action("H", "Edit"); await prompt.fill("edited H");
    await page.getByRole("button", { name: "Save message", exact: true }).click();
    await action("edited H", "Delete");
    await expect(page.locator("[data-queued-id]")).toHaveCount(0);
    check(`${provider}: slow steering settles; Stop restores edit/delete; selected sends preserve FIFO`, true);
    await page.getByRole("button", { name: "Finish turn", exact: true }).click();
    await expect(page.locator("#queue-status")).toHaveText("ready");
    await page.getByRole("button", { name: "Reopen conversation", exact: true }).click();
    await expect(page.locator("#queue-status")).toHaveText("ready");
    await send("Resumed turn");
    await send("Resumed follow-up");
    await expect(row("Resumed follow-up").getByRole("button", { name: "Send now", exact: true })).toBeEnabled();
    await action("Resumed follow-up", "Send now");
    await page.getByRole("button", { name: "Confirm delivery", exact: true }).click();
    await expect(row("Resumed follow-up")).toHaveCount(0);
    check(`${provider}: reopened conversation restores native steering capability`, true);
    if (provider === "claude") {
      await page.getByRole("button", { name: "Start background task", exact: true }).click();
      await page.getByRole("button", { name: "Finish turn", exact: true }).click();
      await expect(page.locator("#queue-status")).toHaveText("ready");
      const backgroundTasks = page.locator("#queue-background-tasks");
      await expect(backgroundTasks).toHaveText("Background verification");
      await send("Follow up during verification");
      await expect(page.locator("#queue-prompts")).toContainText("Follow up during verification");
      await expect(row("Follow up during verification")).toHaveCount(0);
      await page.getByRole("button", { name: "Finish turn", exact: true }).click();
      await expect(page.locator("#queue-status")).toHaveText("ready");
      await expect(backgroundTasks).toHaveText("Background verification");
      check("Claude completes an ordinary follow-up while background verification remains active", true);

      await send("Stop this reply");
      await expect(page.locator("#queue-status")).toHaveText("streaming");
      await page.getByRole("button", { name: "Stop", exact: true }).click();
      await expect(page.locator("#queue-status")).toHaveText("ready");
      await expect(backgroundTasks).toHaveText("Background verification");
      check("Stopping a Claude reply keeps its running command until the engine removes it", true);

      await page.evaluate(() => window.__queueRequireProviderRestart());
      await send("Follow up with new settings");
      await expect(row("Follow up with new settings")).toBeVisible();
      await expect(page.locator("#queue-status")).toHaveText("ready");
      await expect(page.locator("#queue-prompts")).not.toContainText("Follow up with new settings");
      await page.getByRole("button", { name: "Finish background task", exact: true }).click();
      await expect(page.locator("#queue-prompts")).toContainText("Follow up with new settings");
      await expect(row("Follow up with new settings")).toHaveCount(0);
      check("Claude queues a restart-required follow-up and retries when verification finishes", true);
    }
  }
  // Synthetic cloud readiness state on the real queue/composer controls. The
  // actual cloud wake/FIFO lifecycle is covered by cloud-composer-wake.test.ts.
  await page.goto(`${base}/apps/desktop/src/renderer/harnesses/harness-subscription.html?queue=codex&cloud-wait`);
  const prompt = page.getByLabel("Message", { exact: true });
  for (const text of ["Running", "Waiting message", "Remove this message"]) {
    await prompt.fill(text); await page.getByRole("button", { name: "Send message", exact: true }).click();
  }
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await page.evaluate(() => window.__cloudQueueWait("waiting"));
  await expect(page.getByRole("button", { name: "Waiting for agent", exact: true }).first()).toBeVisible();
  const rows = page.locator("[data-queued-id]");
  // This reopens the same Codex chat. The confirmed follow-up must stay
  // delivered, and Stop keeps just the two messages behind the running turn.
  await expect(page.locator("#queue-prompts")).toHaveText('["Running"]');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Waiting message");
  await expect(rows.last()).toContainText("Remove this message");
  await rows.first().hover(); await rows.first().getByRole("button", { name: "Edit", exact: true }).click();
  await prompt.fill("Edited while waiting"); await page.getByRole("button", { name: "Save message", exact: true }).click();
  await expect(rows.first()).toContainText("Edited while waiting");
  await rows.last().hover(); await rows.last().getByRole("button", { name: "Delete", exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.screenshot({ path: ".context/cloud-waiting-for-agent.png" });
  await page.evaluate(() => window.__cloudQueueWait("failed", "The agent did not become ready within three minutes. Your messages are still queued. Try again."));
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Not sent", exact: true })).toBeVisible();
  await expect(rows.first().getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
  await expect(rows.first().getByRole("button", { name: "Remove", exact: true })).toBeEnabled();
  await expect(rows.first().getByRole("button", { name: "Edit", exact: true })).toBeEnabled();
  await expect(page.locator("[data-queued-id]")).not.toContainText("three minutes");
  await page.screenshot({ path: ".context/cloud-queue-not-sent.png" });
  check("Cloud readiness uses an editable/removable Waiting for agent card, then neutral Not sent rows with retry", true);
}

/** Production picker/composer with the Local agent registry. */
export async function runLocalAgentAccessSmoke({ page, check }) {
  const base = new URL(page.url()).origin;
  await page.goto(`${base}/apps/desktop/src/renderer/harnesses/harness-model-menu.html`);
  await page.getByRole("button", { name: /^Model:/ }).click();
  await page.getByPlaceholder("Search models").fill("Opus");
  await expect(page.getByRole("option").first()).toBeVisible();
  await page.evaluate(() => sessionStorage.removeItem("fixture:app-sidebar"));
  await page.goto(`${base}/apps/desktop/src/renderer/harnesses/harness-app-sidebar.html?conversation`);
  await page.locator('[data-workspace-id="ws-atlanta"]').getByRole("button", { name: /^Open workspace atlanta/ }).click();
  await page.locator(".zeros-agent-surface .composer-pm").first().fill("Local agent draft");
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  check("Local model choices and composer sends remain available", true);
}
