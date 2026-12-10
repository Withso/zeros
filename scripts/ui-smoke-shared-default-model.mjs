import { expect } from "@playwright/test";

const states = [
  { id: "claude", agent: "Claude Code", model: "claude-opus-5-5[1m]", name: "Opus 5.5", effort: "Medium" },
  { id: "codex", agent: "Codex", model: "gpt-6.1-sol", name: "GPT-6.1 Sol", effort: "Max" },
  { id: "cursor", agent: "Cursor", model: "grok-4.7", name: "Grok 4.7", effort: "Extra High" },
  { id: "saved", agent: "Claude Code", model: "claude-sonnet-5-5[1m]", name: "Sonnet 5.5", effort: "High" },
  { id: "remembered", agent: "Claude Code", model: "claude-opus-5-5[1m]", name: "Opus 5.5", effort: "High" },
];

// Starter models (Opus 5.5, GPT-6.2 Sol, Grok 4.7) follow Claude → Codex →
// Cursor; a saved default moves only when its agent is not connected here.
// A cloud workspace's Settings keep this Mac's connections, all three here.
function settledDefault(placement, state) {
  const opus = { name: "Opus 5.5", model: "claude-opus-5-5[1m]" };
  const sol = { name: "GPT-6.2 Sol", model: "gpt-6.2-sol" };
  if (placement === "cloud") return state.id === "saved" ? { name: state.name, model: state.model } : opus;
  return { claude: opus, codex: sol, cursor: { name: "Grok 4.7", model: "grok-4.7" }, saved: sol, remembered: opus }[state.id];
}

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
    // The default seeds the Dock; a signed-out provider's model stays, dimmed.
    const dockButton = page.getByRole("group", { name: "Dock" }).getByRole("button", { name: new RegExp(`^${state.name.replace(".", "\\.")}`) });
    await expect(dockButton).toHaveCount(1);
    if (state.id === "saved") await expect(dockButton).toHaveAttribute("aria-disabled", "true");
    else await expect(dockButton).not.toHaveAttribute("aria-disabled", "true");
    const selection = await page.evaluate(() => globalThis.defaultPolicyFixture.selection());
    check(`${placement}/${theme}/${state.id} preserves explicit versus implicit preference`, state.id === "saved"
      ? selection?.model === state.model : selection === null);
    check(`${placement}/${theme}/${state.id} new-chat pill and the Dock agree`, true);

    // The app shell saves the default once agents are known: the first
    // connected agent's starter on this Mac, kept while its agent stays connected.
    await page.goto(`${harness}?${query}&settings`);
    const settings = page.locator("#default-model-settings");
    const favorites = settings.getByRole("list", { name: "Favorites" });
    const settled = settledDefault(placement, state);
    await expect(favorites.getByRole("button", { name: `${settled.name}, default`, exact: true })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(favorites.getByText("Default", { exact: true })).toHaveCount(1);
    await expect.poll(() => page.evaluate(() => globalThis.defaultPolicyFixture.selection()?.model ?? null)).toBe(settled.model);
    check(`${placement}/${theme}/${state.id} Settings saves the starter default of a connected agent`, true);
  }

  await runCursorCreditSmoke({ page, harness, check });

  await page.goto(`${harness}?defaults=claude&owner=organization&placement=local`);
  await expect(page.locator("[data-model-pill-label]")).toHaveText("Opus 5.5 Medium");
  await page.goto(`${harness}?defaults=claude&owner=organization&placement=local&settings`);
  await expect(page.getByRole("list", { name: "Favorites" }).getByRole("button", { name: "Opus 5.5, default", exact: true })).toBeVisible();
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
      const search = page.getByPlaceholder("Search all models");
      await search.fill("grok 4.7");
      const row = page.getByRole("option", { name: /Grok 4\.7/ });
      await expect(row).toHaveAttribute("aria-disabled", "true");
      await expect(row.getByText("Unavailable for this account.", { exact: true })).toHaveCount(0);
      await expect(row.locator("[data-model-row-details]")).toHaveAttribute("title", "Unavailable for this account.");
      await expect(availabilityFilter).toHaveCount(0);
      await search.fill("composer");
      const availableModel = page.getByRole("option", { name: /^Select Composer 2\.5/ });
      await expect(availableModel).not.toHaveAttribute("aria-disabled", "true");
      await availableModel.click({ position: { x: 12, y: 12 } });
      await expect(page.locator("[data-model-pill-name]")).toHaveText("Composer 2.5");
      await page.getByRole("button", { name: /^Model:/ }).click();
      await search.fill("grok");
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
    await page.getByPlaceholder("Search all models").fill("Daybreak");
    await expect(page.getByRole("option", { name: /Daybreak Red/ })).toHaveCount(owner === "organization" ? 1 : 0);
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

