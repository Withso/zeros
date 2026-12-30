import { expect } from "@playwright/test";

/* global document, getComputedStyle, window */

// DESIGN_SYSTEM_SHOTS=<dir> saves a picture of each state for review.
const shot = (page, name) =>
  process.env.DESIGN_SYSTEM_SHOTS ? page.screenshot({ path: `${process.env.DESIGN_SYSTEM_SHOTS}/${name}.png` }) : null;

/** The Design system view: missing folder, the folder's sections, a component
 * preview that runs no script, and the way back to the canvas. */
export async function runDesignSystemSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const harness = `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?palette`;
  const trigger = page.locator("[data-design-system-trigger]");
  const view = page.locator("[data-design-system-view]");
  const openSystem = async () => {
    await page.getByRole("button", { name: "Commands", exact: true }).click();
    const commands = page.getByRole("dialog");
    await expect(commands).toBeVisible();
    await page.keyboard.type("Design system");
    await commands.getByRole("option").filter({ hasText: "Design system" }).click();
    await expect(commands).toHaveCount(0);
  };

  await page.goto(harness, { waitUntil: "networkidle" });
  await openSystem();
  await expect(view).toHaveAttribute("data-design-system-status", "missing");
  check(
    "a directory with no design-system folder offers Set up from this repo",
    await view.getByRole("button", { name: "Set up from this repo" }).isVisible(),
  );
  check(
    "with no system yet the list stays, every section empty, and the foot says Not set up",
    (await view.locator("[data-design-system-section]").count()) === 13 &&
      (await view.locator("[data-design-system-section-empty]").count()) === 11 &&
      (await view.locator("[data-design-system-foot]").innerText()) === "Not set up",
    `${await view.locator("[data-design-system-section]").count()} ${await view.locator("[data-design-system-foot]").innerText()}`,
  );
  const start = view.locator('[data-design-system-setup="start"]');
  check(
    "the start screen offers Start blank and says what the agent reads and writes",
    (await start.getByRole("button", { name: "Start blank" }).isVisible()) &&
      (await start.getByRole("region", { name: "The agent reads" }).locator("li").count()) === 4 &&
      (await start.getByText("North One - Design/design-system/").isVisible()),
  );
  await shot(page, "missing");
  await view.press("Escape");
  await expect(view).toHaveCount(0);
  check("Escape returns to the canvas", await page.locator("[data-design-canvas-viewport]").isVisible());

  // Setting up: each section shows what the agent has written so far.
  await page.goto(`${harness}&designSystemEmpty`, { waitUntil: "networkidle" });
  await openSystem();
  await expect(view).toHaveAttribute("data-design-system-status", "missing");
  const setupKey = "/Users/demo/zeros/design workspaces/north-one/launch-system\0North One - Design";
  const setupModule = "/apps/desktop/src/renderer/features/design-workspace/design-system-setup.tsx";
  await page.evaluate(async ([key, module]) => {
    const { designSystemSetupRuns } = await import(module);
    const run = designSystemSetupRuns.start(key);
    designSystemSetupRuns.sent(key, run, "chat_setup_harness");
  }, [setupKey, setupModule]);
  const progress = view.locator('[data-design-system-setup="progress"]');
  await expect(progress).toBeVisible();
  const steps = () => progress.locator("[data-design-system-setup-step]").evaluateAll((rows) =>
    rows.map((row) => `${row.getAttribute("data-design-system-setup-step")}:${row.getAttribute("data-state")}`).join(" "));
  check(
    "setting up lists five sections, the first one being written",
    (await steps()) === "colors:working scales:waiting components:waiting usage:waiting overview:waiting" &&
      (await view.locator("[data-design-system-foot]").innerText()) === "Setting up, 0 of 5",
    await steps(),
  );
  await page.evaluate(async () => {
    window.__zerosHarnessDesignSystemFiles.touch("North One - Design/design-system/tokens.json", JSON.stringify({
      name: "North One",
      color: { themes: [{ id: "dark", name: "Dark" }, { id: "light", name: "Light" }], tokens: [{ name: "bg1", value: { dark: "black", light: "white" } }] },
    }));
    const { designWorkspaceSnapshotCache } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    const snapshot = designWorkspaceSnapshotCache.peekSnapshot("ws_design_harness").data;
    designWorkspaceSnapshotCache.setData("ws_design_harness", { ...snapshot });
  });
  await expect(progress.locator('[data-design-system-setup-step="colors"]')).toHaveAttribute("data-state", "done");
  check(
    "a written section turns done with what it found, and the next one is being written",
    (await steps()) === "colors:done scales:working components:waiting usage:waiting overview:waiting" &&
      (await progress.locator('[data-design-system-setup-step="colors"]').innerText()).replace(/\s+/g, " ").trim() === "Colors 1 token, Dark and Light" &&
      (await view.locator("[data-design-system-foot]").innerText()) === "Setting up, 1 of 5",
    await steps(),
  );
  await shot(page, "setting-up");
  await progress.getByRole("button", { name: "Stop" }).click();
  await expect(progress).toHaveCount(0);
  check(
    "Stop ends the setup and keeps what it wrote",
    (await view.getAttribute("data-design-system-status")) === "ready" &&
      (await view.locator("[data-design-system-overview] h2").first().innerText()) === "North One",
  );

  // Start blank writes an empty tokens.json named after the directory.
  await page.goto(`${harness}&designSystemEmpty`, { waitUntil: "networkidle" });
  await openSystem();
  await expect(view).toHaveAttribute("data-design-system-status", "missing");
  await view.getByRole("button", { name: "Start blank" }).click();
  await expect(view).toHaveAttribute("data-design-system-status", "ready");
  const blank = await page.evaluate(() => window.__zerosHarnessDesignSystemFiles.read("North One - Design/design-system/tokens.json"));
  check(
    "Start blank writes tokens.json named after the directory, and every section offers Add",
    JSON.parse(blank).name === "North One" &&
      (await view.locator("[data-design-system-overview] h2").first().innerText()) === "North One" &&
      (await view.locator("[data-design-system-section-empty]").count()) === 11,
    blank,
  );
  await view.press("Escape");

  // Read states (DS-07): the first read, a read that fails, a file that is
  // not a design system, and a narrow column.
  const tokensPath = "North One - Design/design-system/tokens.json";
  const foot = view.locator("[data-design-system-foot]");
  await page.goto(`${harness}&designSystem`, { waitUntil: "networkidle" });
  await page.evaluate(() => window.__zerosHarnessDesignSystemFiles.hold());
  await openSystem();
  await expect(view).toHaveAttribute("data-design-system-status", "loading");
  check(
    "the first read shows a table card in the shape of its rows, the list names every section, and the foot says Reading…",
    (await view.locator("[data-design-system-loading] [data-slot=skeleton]").count()) >= 20 &&
      (await view.locator("[data-design-system-section]").count()) === 13 &&
      (await view.locator("[data-design-system-section-empty]").count()) === 0 &&
      (await foot.innerText()) === "Reading…" &&
      (await foot.getByRole("button", { name: "Update from this repo" }).isDisabled()),
    await foot.innerText(),
  );
  await shot(page, "loading");
  // A first read that fails (a later failure keeps the system it confirmed).
  await page.evaluate((rel) => {
    window.__zerosHarnessDesignSystemFiles.fail(rel, "EACCES: permission denied");
    window.__zerosHarnessDesignSystemFiles.release();
  }, tokensPath);
  await expect(view).toHaveAttribute("data-design-system-status", "error");
  const failure = view.locator("[data-design-system-read-failure]");
  check(
    "a read that fails names the reason and the file, offers Try again, keeps the list, and the foot says Not read",
    (await failure.getByText("EACCES: permission denied").isVisible()) &&
      (await failure.locator("code").innerText()) === tokensPath &&
      (await failure.getByRole("button", { name: "Try again" }).isVisible()) &&
      (await view.locator("[data-design-system-section]").count()) === 13 &&
      (await foot.innerText()) === "Not read",
    await failure.innerText(),
  );
  await shot(page, "read-error");
  await view.locator('[data-design-system-section="files"]').click();
  await expect(view.locator("[data-design-system-files]")).toBeVisible();
  check("Files stays in reach while the read fails", (await failure.count()) === 0);
  await view.locator('[data-design-system-section="overview"]').click();

  await page.evaluate((rel) => {
    window.__zerosHarnessDesignSystemFiles.fail(rel, null);
    window.__zerosHarnessDesignSystemFiles.touch(rel, "{ \"color\": ");
  }, tokensPath);
  await failure.getByRole("button", { name: "Try again" }).click();
  await expect(view).toHaveAttribute("data-design-system-status", "invalid");
  check(
    "a tokens.json that is not a design system offers Ask agent to fix and Open file",
    (await failure.getByText("tokens.json isn’t a design system file.").isVisible()) &&
      (await failure.getByRole("button", { name: "Ask agent to fix" }).isVisible()) &&
      (await failure.getByRole("button", { name: "Open file" }).isVisible()),
    await failure.innerText(),
  );
  await shot(page, "invalid");

  const wide = page.viewportSize();
  await page.goto(`${harness}&designSystem`, { waitUntil: "networkidle" });
  await openSystem();
  await expect(view).toHaveAttribute("data-design-system-status", "ready");
  const viewWidth = async () => (await view.boundingBox())?.width ?? 0;
  const wideWidth = await viewWidth();
  // The view fills the canvas pane: narrow the window until the view is under 560px.
  await page.setViewportSize({ width: Math.max(420, Math.round(wide.width - (wideWidth - 500))), height: wide.height });
  const nav = view.getByRole("navigation", { name: "Design system sections" });
  await expect(nav).toHaveAttribute("data-design-system-compact", "");
  const colors = view.locator('[data-design-system-section="color"]');
  check(
    "a narrow view folds the section list to icons, each named for its tooltip, and keeps the foot's refresh",
    (await viewWidth()) < 560 &&
      (await nav.evaluate((node) => node.getBoundingClientRect().width)) <= 48 &&
      (await colors.getAttribute("aria-label")) === "Colors" &&
      (await colors.innerText()).trim() === "" &&
      (await foot.getByRole("button", { name: "Update from this repo" }).isVisible()),
    `${await viewWidth()}`,
  );
  await colors.click();
  await shot(page, "narrow");
  const scroller = view.locator('[data-design-system-table] [role="table"]').first();
  const columns = await scroller.evaluate((node) => ({
    scrolls: node.scrollWidth > node.clientWidth,
    rows: [...node.querySelectorAll('[role="row"]')].map((row) => Math.round(row.getBoundingClientRect().width)),
    width: node.scrollWidth,
    dark: node.querySelector('[role="columnheader"]:nth-child(2)')?.getBoundingClientRect().right ?? Infinity,
    add: node.querySelector('[data-design-system-group] [role="cell"]')?.getBoundingClientRect().right ?? Infinity,
    right: node.getBoundingClientRect().right,
  }));
  check(
    "a narrow table keeps Name, Dark and each group's Add in view and scrolls sideways; every row, group rows too, runs its full width",
    columns.scrolls && columns.dark <= columns.right && columns.add <= columns.right && columns.rows.length > 0 && columns.rows.every((width) => Math.abs(width - columns.width) <= 1),
    JSON.stringify(columns),
  );
  const scrolledNames = await scroller.evaluate((node) => {
    node.scrollLeft = node.scrollWidth;
    const left = node.getBoundingClientRect().left;
    const name = node.querySelector('[data-design-system-token] [role="rowheader"]');
    const group = node.querySelector('[data-design-system-group] [role="rowheader"]');
    const box = (cell) => cell ? Math.round(cell.getBoundingClientRect().left - left) : null;
    const covered = name ? document.elementFromPoint(name.getBoundingClientRect().left + 20, name.getBoundingClientRect().top + 20) : null;
    const result = { scrollLeft: node.scrollLeft, name: box(name), group: box(group), top: Boolean(covered && name?.contains(covered)) };
    node.scrollLeft = 0;
    return result;
  });
  check(
    "scrolled sideways, token and group names stay at the left edge, above the values",
    scrolledNames.scrollLeft > 0 && scrolledNames.name === 0 && scrolledNames.group !== null && scrolledNames.group >= 0 && scrolledNames.group <= 16 && scrolledNames.top,
    JSON.stringify(scrolledNames),
  );
  await view.getByRole("button", { name: "Search the design system" }).click();
  const narrowSearch = view.locator("[data-design-system-search]");
  await expect(narrowSearch).toBeFocused();
  check("Search opens the list at full width", (await nav.getAttribute("data-design-system-compact")) === null);
  await view.locator('[data-design-system-section="spacing"]').click();
  await expect(nav).toHaveAttribute("data-design-system-compact", "");
  check(
    "picking a section from the opened list selects it, folds the list and keeps focus on that row",
    (await view.locator('[data-design-system-section="spacing"]').getAttribute("aria-current")) === "page" &&
      (await view.locator('[data-design-system-section="spacing"]').evaluate((node) => node === document.activeElement)),
  );
  await view.getByRole("button", { name: "Search the design system" }).click();
  await expect(narrowSearch).toBeFocused();
  await narrowSearch.press("Escape");
  await expect(nav).toHaveAttribute("data-design-system-compact", "");
  check(
    "Escape in an empty search folds the list and leaves the view open",
    (await view.count()) === 1 && (await view.evaluate((node) => node.contains(document.activeElement))),
  );
  await page.setViewportSize(wide);
  await view.press("Escape");

  await page.goto(`${harness}&designSystem`, { waitUntil: "networkidle" });
  await openSystem();
  await expect(view).toHaveAttribute("data-design-system-status", "ready");
  check("the trigger shows the view is open", (await trigger.getAttribute("aria-pressed")) === "true");
  check(
    "the overview card shows the system's name, its line and its README",
    (await view.locator("[data-design-system-overview] h2").first().innerText()) === "North One" &&
      (await view.locator("[data-design-system-summary]").innerText()) === "A quiet, neutral-first system, read from this repo." &&
      (await view.getByRole("heading", { name: "Principles" }).isVisible()),
  );
  const sections = await view.locator("[data-design-system-section]").evaluateAll((rows) =>
    rows.map((row) => `${row.getAttribute("data-design-system-section")}${row.hasAttribute("data-design-system-section-empty") ? ":0" : ""}`),
  );
  check(
    "the list shows every section in order; ones with nothing yet show 0",
    JSON.stringify(sections) === JSON.stringify([
      "overview", "color", "typography", "spacing", "radius", "shadow:0", "fontWeight:0", "controlSize:0", "zIndex:0", "duration:0",
      "components", "assets", "files",
    ]),
    JSON.stringify(sections),
  );
  const header = page.locator("[data-design-directory-header]");
  check(
    "the top bar says Design system and hides the zoom",
    (await header.locator("[data-design-system-crumb]").innerText()) === "Design system" &&
      (await header.getByRole("button", { name: /zoom/i }).count()) === 0,
  );
  check("the list's foot says when the folder was read", /^Read (just now|\dm ago)$/.test(await view.locator("[data-design-system-foot]").innerText()),
    await view.locator("[data-design-system-foot]").innerText());
  check("Ask agent floats over the section", await view.locator("[data-design-system-change]").isVisible());
  const search = view.getByRole("textbox", { name: "Search the design system" });
  await search.fill("space");
  const found = await view.locator("[data-design-system-section]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-design-system-section")));
  check("search keeps the sections whose name or tokens match", JSON.stringify(found) === JSON.stringify(["spacing"]), JSON.stringify(found));
  await search.press("Escape");
  check("Escape in the search clears it and keeps the view", (await search.inputValue()) === "" && (await view.count()) === 1);
  await view.locator('[data-design-system-section="shadow"]').click();
  check("an empty section offers to ask the agent for it", await view.getByRole("button", { name: "Ask agent to add" }).isVisible());
  await view.locator('[data-design-system-section="overview"]').click();
  check("the properties panel stays hidden behind the view", (await page.locator("[data-design-workspace-surface]").getAttribute("data-design-panel")) === "closed");

  await shot(page, "overview");
  await view.locator('[data-design-system-section="color"]').click();
  await shot(page, "colors");
  const pressed = await view.locator('[data-design-system-section][aria-pressed="true"]').evaluateAll((rows) =>
    rows.map((row) => `${row.getAttribute("data-design-system-section")}:${getComputedStyle(row).backgroundColor}`),
  );
  check("only the open section's row is selected", pressed.length === 1 && pressed[0].startsWith("color:"), JSON.stringify(pressed));
  const tokensFile = "North One - Design/design-system/tokens.json";
  const readTokens = () => page.evaluate((rel) => JSON.parse(window.__zerosHarnessDesignSystemFiles.read(rel)), tokensFile);
  const colorsCard = view.locator('[data-design-system-table="color"]');
  check(
    "colours are one card with its title, Add and the file's groups",
    (await colorsCard.locator("[data-design-system-title]").innerText()) === "Colors" &&
      (await colorsCard.locator("[data-design-system-add]").isVisible()) &&
      JSON.stringify(await colorsCard.locator("[data-design-system-group]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-design-system-group")))) ===
        JSON.stringify(["Surfaces and text", "Accent"]),
  );
  const accentLight = view.getByRole("textbox", { name: "accent, Light" });
  check(
    "a theme with no value of its own inherits the first theme's",
    (await accentLight.inputValue()) === "" && (await accentLight.getAttribute("placeholder")) === "Inherits Dark",
  );
  const swatch = await view
    .locator('[data-design-system-token="bg1"] [data-design-system-value="bg1, Dark"] [aria-hidden="true"]')
    .first()
    .evaluate((node) => getComputedStyle(node.firstElementChild ?? node).backgroundColor);
  check("colour tokens draw their value as a swatch", swatch === "rgb(0, 0, 0)", swatch);
  const rowHeight = (await view.locator('[data-design-system-token="bg1"]').boundingBox())?.height ?? 0;
  check("token rows are 40px", Math.round(rowHeight) === 40, String(rowHeight));

  // In-place edits write tokens.json.
  const bg1Light = view.getByRole("textbox", { name: "bg1, Light" });
  await bg1Light.fill("tomato");
  await bg1Light.press("Escape");
  check("Escape puts the written value back", (await bg1Light.inputValue()) === "white" && (await view.count()) === 1);
  await bg1Light.fill("ivory");
  await bg1Light.press("Enter");
  await expect.poll(async () => (await readTokens()).color.tokens[0].value.light).toBe("ivory");
  check("a value typed in place is written to tokens.json", (await bg1Light.inputValue()) === "ivory");
  await accentLight.fill("skyblue");
  await accentLight.press("Enter");
  await expect.poll(async () => (await readTokens()).color.tokens[1].value).toEqual({ dark: "royalblue", light: "skyblue" });
  check("an inherited theme gets its own value", true);

  await view.getByRole("button", { name: "Usage note for bg1" }).click();
  const note = page.locator("[data-design-system-note-popover]");
  await expect(note).toBeVisible();
  await shot(page, "note");
  await note.getByRole("textbox").fill("Thrown away.");
  await page.keyboard.press("Escape");
  await expect(note).toHaveCount(0);
  check("Escape closes a usage note without saving it", (await readTokens()).color.tokens[0].usage === "App backdrop and every pane." && (await view.count()) === 1);
  await view.getByRole("button", { name: "Usage note for bg1" }).click();
  await note.getByRole("textbox").fill("Every pane's backdrop.");
  await note.getByRole("button", { name: "Close" }).click();
  await expect.poll(async () => (await readTokens()).color.tokens[0].usage).toBe("Every pane's backdrop.");
  check("a usage note is saved when its popover closes", true);

  // Every colour is in a group: the card's Add still opens a row, at the end.
  await colorsCard.locator("[data-design-system-add]").click();
  check("the card's Add opens a new row when every token is grouped",
    (await colorsCard.locator("[data-design-system-new]").count()) === 1);
  await view.getByRole("textbox", { name: "New token name" }).press("Escape");
  await colorsCard.getByRole("button", { name: "Add to Accent" }).click();
  const newName = view.getByRole("textbox", { name: "New token name" });
  await newName.fill("bad name");
  await newName.press("Enter");
  check("a new token's name is checked before it is written", /letters, digits/.test(await view.locator("[data-design-system-new]").innerText()));
  await newName.fill("accent-hover");
  await newName.press("Enter");
  await expect(view.locator('[data-design-system-token="accent-hover"]')).toBeVisible();
  const added = (await readTokens()).color.tokens.at(-1);
  check("Add writes the token into its group with the last value to start from",
    added.name === "accent-hover" && added.group === "Accent", JSON.stringify(added));

  await view.locator('[data-design-system-token="accent-hover"]').hover();
  await view.getByRole("button", { name: "Delete accent-hover" }).click();
  await expect(view.locator('[data-design-system-token="accent-hover"]')).toHaveCount(0);
  await shot(page, "deleted");
  check("Undo takes the focus the deleted row had",
    await view.locator("[data-design-system-undo]").getByRole("button", { name: "Undo" }).evaluate((node) => node === document.activeElement));
  await view.locator("[data-design-system-undo]").getByRole("button", { name: "Undo" }).click();
  await expect(view.locator('[data-design-system-token="accent-hover"]')).toBeVisible();
  check("Undo puts a deleted token back", (await readTokens()).color.tokens.at(-1).name === "accent-hover");

  // Someone else saves the file: the edit is refused and the view reads it again.
  await page.evaluate((rel) => {
    const files = window.__zerosHarnessDesignSystemFiles;
    const json = JSON.parse(files.read(rel));
    json.color.tokens[0].value.dark = "dimgray";
    files.touch(rel, `${JSON.stringify(json, null, 2)}\n`);
  }, tokensFile);
  await bg1Light.fill("linen");
  await bg1Light.press("Enter");
  await expect(view.locator("[data-design-system-edit-error]")).toBeVisible();
  check("an edit over a file changed elsewhere is refused, not written",
    (await readTokens()).color.tokens[0].value.light === "ivory");
  await expect(view.getByRole("textbox", { name: "bg1, Dark" })).toHaveValue("dimgray");
  check("the view reads the changed file again", true);
  await view.locator("[data-design-system-edit-error]").getByRole("button", { name: "Dismiss" }).click();

  await view.locator('[data-design-system-section="radius"]').click();
  const radius = view.getByRole("textbox", { name: "radius-md" });
  check("a px value edits as a number with its unit", (await radius.inputValue()) === "6" &&
    (await view.locator('[data-design-system-value="radius-md"]').innerText()).includes("px"));
  await radius.fill("8");
  await radius.press("Enter");
  await expect.poll(async () => (await readTokens()).radius.tokens[0].value).toBe("8px");
  check("a number keeps the value's unit when written", true);
  await shot(page, "radius");

  await view.locator('[data-design-system-section="components"]').click();
  const button = view.locator('[data-design-system-component="Button"]');
  await expect(button.locator("[data-design-system-card-preview]")).toBeVisible();
  await shot(page, "components");
  check(
    "Components lists a card per component with its count, kind, source, preview and README opening",
    (await view.locator("[data-design-system-count]").innerText()) === "2" &&
      (await button.locator("[data-design-system-component-kind]").innerText()) === "Actions" &&
      (await button.innerText()).includes("src/ui/button.tsx") &&
      (await button.innerText()).includes("The one button for every text action.") &&
      !(await button.innerText()).includes("Standard 28"),
  );
  await expect(view.locator('[data-design-system-component="Badge"]')).toContainText("No README or preview yet.");
  check("a component with no README or preview says so, and has no README to open",
    await view.getByRole("button", { name: "Open the README of Badge" }).isDisabled());
  check("a card's preview is a picture, out of the tab order",
    (await button.locator("[data-design-system-card-preview]").getAttribute("inert")) === "");
  await button.locator("[data-design-system-component-open]").click();
  const preview = view.locator("[data-design-system-preview]");
  await expect(preview).toBeVisible();
  await shot(page, "component");
  check("a preview runs no script", (await preview.getAttribute("sandbox")) === "");
  const height = (await preview.boundingBox())?.height ?? 0;
  check("a preview takes its card height hint", Math.abs(height - 120) < 1, String(height));
  const padding = await page
    .frameLocator("[data-design-system-preview]")
    .locator("button")
    .evaluate((node) => getComputedStyle(node).paddingLeft);
  check("a preview gets the folder's shared preview.css", padding === "8px", padding);
  check("the full card shows the whole README", (await view.locator("[data-design-system-component-detail]").innerText()).includes("Standard 28"));
  await view.press("Escape");
  check("Escape leaves a component before it leaves the view", await view.locator('[data-design-system-component="Button"]').isVisible());

  await view.locator('[data-design-system-section="files"]').click();
  const filesView = view.locator("[data-design-system-files]");
  await expect(filesView).toBeVisible();
  await expect(view.locator('[data-design-system-section="files"]')).toHaveText(/Files\s*8$/);
  check("Files counts the folder's files as the repo lists them", true);
  const groupNames = await filesView.locator('[role="group"]').evaluateAll((groups) => groups.map((group) => group.getAttribute("aria-label")));
  check("Files groups folders, documents, data and styles", JSON.stringify(groupNames) === JSON.stringify(["Folders", "Documents", "Data", "Styles"]), JSON.stringify(groupNames));
  const readmeRow = filesView.locator('[data-design-system-file="North One - Design/design-system/README.md"]');
  check("a file says what it is and where the view shows it", (await readmeRow.innerText()).includes("Document · Shown in Overview"));
  await filesView.locator('[data-design-system-folder="North One - Design/design-system/components"]').click();
  await filesView.locator('[data-design-system-folder="North One - Design/design-system/components/Button"]').click();
  await filesView.locator('[data-design-system-file="North One - Design/design-system/components/Button/README.md"]').click();
  const filePreview = view.locator("[data-design-system-file-preview]");
  await expect(filePreview.locator("pre")).toContainText("The one button for every text action.");
  await shot(page, "files");
  check("a folder opens to its files and the preview shows the picked file",
    (await filePreview.getAttribute("data-design-system-file-preview")) === "North One - Design/design-system/components/Button/README.md");
  await filePreview.locator("[data-design-system-go-to]").click();
  check("Go to opens the section that shows the file", (await view.locator('[data-design-system-section][aria-pressed="true"]').getAttribute("data-design-system-section")) === "components");

  // Assets (DS-08, A): every file in assets/ as a tile; a picked tile opens large.
  await view.locator('[data-design-system-section="assets"]').click();
  const assetsView = view.locator("[data-design-system-assets]");
  await expect(assetsView.locator("[data-design-system-asset]")).toHaveCount(3);
  await expect(assetsView.locator('[data-design-system-asset$="logo.svg"] [data-design-system-asset-meta]')).toHaveText(/^SVG · \d+ B · 64 × 64$/);
  await expect(assetsView.locator('[data-design-system-asset$="app-icon.png"] [data-design-system-asset-meta]')).toHaveText(/^PNG · \d+ B · 64 × 64$/);
  await expect(assetsView.locator('[data-design-system-asset$="Inter-Variable.woff2"] [data-design-system-asset-meta]')).toHaveText("Font · 312 KB");
  check(
    "Assets shows each file as a tile with its kind, size and pixel size, in name order, and counts them",
    JSON.stringify(await assetsView.locator("[data-design-system-asset]").evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute("aria-label")))) ===
      JSON.stringify(["app-icon.png", "Inter-Variable.woff2", "logo.svg"]) &&
      (await assetsView.locator('[data-design-system-asset$="Inter-Variable.woff2"]').innerText()).includes("Aa") &&
      (await assetsView.locator('[data-design-system-asset$="logo.svg"] img').getAttribute("src")).startsWith("data:image/svg+xml") &&
      (await assetsView.locator("[data-design-system-count]").innerText()) === "3",
  );
  await assetsView.locator('[data-design-system-asset$="logo.svg"]').click();
  const assetPane = view.locator("[data-design-system-asset-preview]");
  await expect(assetPane).toBeVisible();
  await shot(page, "assets");
  check(
    "a picked tile opens a pane with the asset large, its path, Open in Files and Copy path; picking it again closes it",
    (await assetsView.locator('[data-design-system-asset$="logo.svg"]').getAttribute("aria-pressed")) === "true" &&
      (await assetPane.innerText()).includes("design-system/assets/logo.svg") &&
      (await assetPane.getByRole("button", { name: "Open in Files" }).isVisible()) &&
      (await assetPane.getByRole("button", { name: "Copy path" }).isVisible()),
  );
  await assetsView.locator('[data-design-system-asset$="logo.svg"]').click();
  await expect(assetPane).toHaveCount(0);
  await assetsView.locator('[data-design-system-asset$="app-icon.png"]').click();
  await expect(assetPane).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(assetPane).toHaveCount(0);
  await assetsView.locator('[data-design-system-asset$="app-icon.png"]').click();
  await view.locator('[data-design-system-section="assets"]').click();
  await page.keyboard.press("Escape");
  await expect(assetPane).toHaveCount(0);
  check("Escape closes the picked asset first, from a tile or the section list, and keeps the design system open", (await view.count()) === 1);

  await page.getByRole("button", { name: "Toggle properties panel" }).click();
  await expect(view).toHaveCount(0);
  check(
    "Properties closes the view and opens the panel",
    (await page.locator("[data-design-workspace-surface]").getAttribute("data-design-panel")) === "open",
  );

  // A system with no assets yet: the row is quiet and the section says how to add them.
  await page.goto(`${harness}&designSystem&noAssets`, { waitUntil: "networkidle" });
  await openSystem();
  await expect(view).toHaveAttribute("data-design-system-status", "ready");
  const assetsRow = view.locator('[data-design-system-section="assets"]');
  // The row is marked once the folder listing lands, after the token read.
  await expect(assetsRow).toHaveAttribute("data-design-system-section-empty", "");
  check("with nothing in assets/ the Assets row is marked empty", true);
  await assetsRow.click();
  const noAssets = view.locator("[data-design-system-assets]");
  await expect(noAssets.getByText("No assets yet")).toBeVisible();
  check(
    "an empty Assets section keeps its header and Add, says what shows there, and offers to ask the agent",
    (await noAssets.locator("[data-design-system-count]").innerText()) === "0" &&
      (await noAssets.getByRole("button", { name: "Add", exact: true }).isVisible()) &&
      (await noAssets.getByText("No assets yet").isVisible()) &&
      (await noAssets.getByRole("button", { name: "Ask agent to add the logo and icons" }).isVisible()),
  );
  await shot(page, "assets-empty");
}
