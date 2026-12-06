import { expect } from "@playwright/test";

const states = [
  { id: "claude", agent: "Claude Code", model: "claude-opus-5-5[1m]", name: "Opus 5.5", effort: "Medium" },
  { id: "codex", agent: "Codex", model: "gpt-6.1-sol", name: "GPT-6.1 Sol", effort: "Max" },
  { id: "cursor", agent: "Cursor", model: "grok-4.7", name: "Grok 4.7", effort: "Extra High" },
  { id: "saved", agent: "Claude Code", model: "claude-sonnet-5-5[1m]", name: "Sonnet 5.5", effort: "High" },
  { id: "remembered", agent: "Claude Code", model: "claude-opus-5-5[1m]", name: "Opus 5.5", effort: "High" },
];

export async function runSharedDefaultModelSmoke({ page, harnessBase, check }) {
  const harness = `${harnessBase}/harness-model-menu.html`;
  await runModelSpeedSmoke(page, harness);
  await runModelContextSmoke({ page, harness, check });
  await runUnavailableModelSmoke({ page, harnessBase, check });
  for (const placement of ["local", "cloud"]) for (const theme of ["dark", "light"]) for (const state of states) {
    const query = `defaults=${state.id}&placement=${placement}&theme=${theme}`;
    await page.goto(`${harness}?${query}`);
    const fixture = page.locator(`[data-default-model-scenario="${state.id}"]`);
    const pill = fixture.getByRole("button", { name: /^Model:/ });
    await expect(pill.locator("[data-model-pill-label]")).toHaveText(`${state.name} ${state.effort}`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const born = await page.evaluate(() => globalThis.defaultPolicyFixture.born);
    check(`${placement}/${theme}/${state.id} starts with Fast off`, born.fast === false);
    const authenticated = await page.evaluate(() => globalThis.defaultPolicyFixture.authenticated());
    if (placement === "cloud" && state.id === "codex") {
      check("Cloud provider priority uses actor grants instead of the device's three connections", authenticated.filter(agent => agent.authenticated).map(agent => agent.id).join() === "codex");
    }
    await pill.click();
    if (state.id === "saved") await expect(page.getByRole("slider", { name: /Fast mode/ })).toHaveCount(0);
    else await expect(page.getByRole("slider", { name: /Fast mode/ })).toHaveAttribute("aria-valuetext", "Off");
    await page.getByTestId("selected-model-browser").hover();
    const catalog = page.getByTestId("model-catalog-sidecar");
    const defaultRow = catalog.locator(`[data-model-catalog-item][data-model-value="${state.model}"]`);
    await expect(defaultRow.locator("[data-default-model-indicator]")).toHaveCount(1);
    await expect(catalog.locator("[data-default-model-indicator]")).toHaveCount(1);
    if (state.id === "saved") {
      await expect(defaultRow).toHaveAttribute("aria-disabled", "true");
      await expect(defaultRow.getByRole("button")).toBeDisabled();
      await expect(catalog.getByRole("group", { name: "Claude Code", exact: true }).locator("[data-model-catalog-item]")).toHaveCount(1);
    }
    const selection = await page.evaluate(() => globalThis.defaultPolicyFixture.selection());
    check(`${placement}/${theme}/${state.id} preserves explicit versus implicit preference`, state.id === "saved"
      ? selection?.model === state.model : selection === null);
    check(`${placement}/${theme}/${state.id} new-chat pill and single catalog star agree`, true);

    await page.goto(`${harness}?${query}&settings`);
    const settings = page.locator("#default-model-settings");
    const dock = settings.getByRole("list", { name: "Dock" });
    await expect(dock.getByRole("button", { name: `${state.name}, default`, exact: true })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(dock.getByText("Default", { exact: true })).toHaveCount(1);
    check(`${placement}/${theme}/${state.id} Settings uses the same effective default`, true);
  }

  await runCursorCreditSmoke({ page, harness, check });

  await page.goto(`${harness}?defaults=claude&owner=organization&placement=local`);
  await expect(page.locator("[data-model-pill-label]")).toHaveText("Opus 5.5 Medium");
  await page.goto(`${harness}?defaults=claude&owner=organization&placement=local&settings`);
  await expect(page.getByRole("list", { name: "Dock" }).getByRole("button", { name: "Opus 5.5, default", exact: true })).toBeVisible();
  check("An organization-owned Local workspace follows the same birth policy", true);
}

export async function runUnavailableModelSmoke({ page, harnessBase, check }) {
  const harness = `${harnessBase}/harness-model-menu.html`;
  for (const scope of ["placement=local", "owner=organization&placement=local", "placement=cloud"]) {
    for (const theme of ["dark", "light"]) {
      await page.goto(`${harness}?defaults=cursor&unavailableModel&${scope}&theme=${theme}`);
      await page.getByRole("button", { name: /^Model:/ }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(page.getByRole("radio")).toHaveCount(0);
      const availabilityFilter = page.getByRole("button", { name: "Show available models", exact: true });
      await expect(availabilityFilter).toHaveCount(0);
      await page.getByTestId("selected-model-browser").hover();
      const catalog = page.getByTestId("model-catalog-sidecar");
      const row = catalog.locator('[data-model-catalog-item][data-model-value="grok-4.7"]');
      await expect(row).toHaveAttribute("aria-disabled", "true");
      await expect(row.getByRole("button", { name: /^Select/ })).toBeDisabled();
      await expect(row.getByText("Unavailable for this account.", { exact: true })).toHaveCount(0);
      await expect(row.locator("[data-model-row-details]")).toHaveAttribute("title", "Unavailable for this account.");
      await expect(availabilityFilter).toHaveCount(0);
      const availableModel = catalog.locator('[data-model-catalog-item][data-model-value="composer-2.5"]').getByRole("button", { name: /^Select/ });
      await expect(availableModel).toBeEnabled();
      await availableModel.click({ position: { x: 12, y: 12 } });
      await expect(page.locator("[data-model-pill-name]")).toHaveText("Composer 2.5");
      await page.getByRole("button", { name: /^Model:/ }).click();
      await page.getByTestId("selected-model-browser").hover();
      await expect(row.getByRole("button", { name: /^Select/ })).toBeDisabled();
      await expect(availabilityFilter).toHaveCount(0);
      await page.getByPlaceholder("Search models…").fill("grok");
      await expect(page.getByRole("option", { name: /Grok 4\.7/ })).toHaveAttribute("aria-disabled", "true");
      await expect(availabilityFilter).toHaveCount(0);
      check(`${scope}/${theme} unavailable models stay explained and eligible models are selectable without a filter`, true);
    }
  }
}

async function runModelSpeedSmoke(page, harness) {
  for (const owner of ["organization", "personal"]) {
    await page.goto(`${harness}?speed&owner=${owner}`);
    const pill = page.getByRole("button", { name: /^Model:/ });
    await pill.click();
    const slider = page.getByRole("slider", { name: "Fast mode for gpt-6.2-sol" });
    await expect(slider).toHaveAttribute("aria-valuetext", "Off");
    await page.locator('label[for]').filter({ hasText: /^Fast$/ }).click();
    await expect(slider).toHaveAttribute("aria-valuetext", "Fast");
    await slider.press("End");
    await expect(slider).toHaveAttribute("aria-valuetext", "Ultrafast");
    await expect(pill.locator("[data-model-pill-metadata] svg")).toHaveCount(2);
    await slider.click();
    await expect(slider).toHaveAttribute("aria-valuetext", "Off");
    const box = await slider.boundingBox();
    await page.mouse.move(box.x + 4, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect(slider).toHaveAttribute("aria-valuetext", "Ultrafast");
    for (const [key, expected] of [["ArrowDown", "Fast"], ["ArrowUp", "Ultrafast"], ["PageDown", "Off"], ["PageUp", "Ultrafast"]]) {
      await slider.press(key);
      await expect(slider).toHaveAttribute("aria-valuetext", expected);
    }
    // Lose capture without a click, then activate using the keyboard.
    for (const key of ["Enter", "Space"]) {
      await slider.evaluate(button => button.addEventListener("click", event => event.stopImmediatePropagation(), { capture: true, once: true }));
      await page.mouse.move(box.x + 4, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2, { steps: 3 });
      await page.mouse.up();
      await slider.press(key);
      await expect(slider).toHaveAttribute("aria-valuetext", "Off");
      await slider.press("End");
    }
    await slider.press("ArrowLeft");
    await expect(slider).toHaveAttribute("aria-valuetext", "Fast");
    await slider.press("ArrowRight");
    await expect(slider).toHaveAttribute("aria-valuetext", "Ultrafast");
    await slider.press("Home");
    await expect(slider).toHaveAttribute("aria-valuetext", "Off");
    await page.getByTestId("selected-model-browser").hover();
    const catalog = page.getByTestId("model-catalog-sidecar");
    await expect(catalog.getByText("Cyber", { exact: true })).toHaveCount(owner === "organization" ? 1 : 0);
    await expect(catalog.getByText("Daybreak Red", { exact: true })).toHaveCount(owner === "organization" ? 1 : 0);
  }
}

async function runModelContextSmoke({ page, harness, check }) {
  for (const theme of ["dark", "light"]) {
    await page.goto(`${harness}?context&theme=${theme}`);
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.getByRole("button", { name: /^Model:/ }).click();
    const trigger = page.getByRole("button", { name: "Context size for grok-4.7" });
    await expect(trigger).toHaveText(/Context\s*1M/);
    check(`${theme} Context shows the model's default size before any choice`, await page.evaluate(() => globalThis.contextFixture.env()) === null);
    await trigger.click();
    const sizes = page.getByRole("group", { name: "Context size" });
    await expect(sizes.getByRole("menuitemradio")).toHaveCount(2);
    await expect(sizes.getByRole("menuitemradio", { name: "1M" })).toHaveAttribute("aria-checked", "true");
    await sizes.getByRole("menuitemradio", { name: "200K" }).click();
    await expect(sizes).toHaveCount(0);
    await expect(trigger).toHaveText(/Context\s*200K/);
    check(`${theme} choosing a Context size is remembered and sent`, await page.evaluate(() => globalThis.contextFixture.env()) === "medium");
  }
}

async function runCursorCreditSmoke({ page, harness, check }) {
  for (const theme of ["dark", "light"]) {
    await page.goto(`${harness}?defaults=claude&placement=local&settings&cursorCredit&theme=${theme}`);
    await page.evaluate(() => localStorage.removeItem("zeros-cursor:commit-credit"));
    const tabs = page.getByRole("tablist", { name: "Provider settings" });
    await tabs.getByRole("tab", { name: "Cursor" }).click();
    const credit = page.getByRole("switch", { name: "Credit Cursor in commits and pull requests" });
    await expect(credit).toBeChecked();
    await expect(credit).toBeEnabled();
    await credit.click();
    await expect(credit).not.toBeChecked();
    const fixture = await page.evaluate(() => ({ ...globalThis.cursorCreditFixture, remembered: localStorage.getItem("zeros-cursor:commit-credit") }));
    check(`${theme} Cursor tab writes this Mac's credit choice and remembers it for cloud`, fixture.writes === 1 && fixture.enabled === false && fixture.remembered === "false");
  }
}

