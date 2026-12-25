import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): words marked in a text
// get a small card and the keys for bold, italic and underline, and nothing
// outside of them changes. DESIGN_WORDS_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";
const COPY = `A <b data-oid="copy-bold">decisive</b> launch surface for <em data-oid="copy-soft" id="soft" style="color: crimson">teams <strong data-oid="copy-strong">building</strong></em> products &amp; more.`;

export async function runDesignWordsCardSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]");
  const shown = page.locator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]');
  const layer = (id) => shown.contentFrame().locator(`[data-oid="${id}"]`);
  const field = page.locator("[data-design-inline-text-editor]");
  const card = page.locator('[data-design-card="words"]'), title = card.locator("[data-design-inspector-title]");
  const size = card.getByRole("textbox", { name: "Size", exact: true });
  const html = (id = "home-copy") => layer(id).evaluate((text) => text.innerHTML.replace(/ data-oid="o-[\w-]+"/g, "").trim());
  const writes = () => page.evaluate(() => window.__zerosHarnessDesignTransactions ?? 0);
  const marked = () => page.evaluate(() => getSelection().toString());
  const frame = () => new Promise((done) => setTimeout(done, 60));
  const press = async (keys, times = 1) => { for (let time = 0; time < times; time++) await page.keyboard.press(keys); };
  const shot = async (name) => {
    if (process.env.DESIGN_WORDS_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_WORDS_SHOTS}/${name}.png` });
  };
  const open = async (query = "&newDesignTab&panelClosed") => {
    await page.goto(`${origin}/${HARNESS}?styledWords${query}`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
    await page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, { zoom: 0.6, panX: 80, panY: 60 }), ID);
  };
  const select = async (nodeId) => {
    await page.evaluate(async ([workspaceId, target]) => {
      const { selectDesignTargets } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
      const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
      const { folder } = useDesignRuntimeStore.getState().byWorkspace[workspaceId];
      await selectDesignTargets({ workspaceId, folder, targets: [target] });
    }, [ID, { frame: "home.html", nodeId }]);
    await expect(page.locator(`[data-design-element-overlay="${nodeId}"]`)).toBeVisible();
    await canvas.focus();
  };
  const type = async (nodeId = "home-copy") => {
    await select(nodeId);
    await press("Enter");
    await expect(field).toBeFocused();
  };
  /** Marks words by keys. */
  const mark = async (from, letters) => {
    await press("ControlOrMeta+Home");
    await press("ArrowRight", from);
    await press("Shift+ArrowRight", letters);
  };
  const leave = async () => {
    await press("Escape");
    await expect(field).toHaveCount(0);
  };
  /** How the field paints some of its words. */
  const look = (text) => field.evaluate((root, wanted) => {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode(); node; node = walk.nextNode()) {
      if (!node.data.includes(wanted)) continue;
      const { fontWeight, fontStyle, fontSize, color } = getComputedStyle(node.parentElement);
      const lines = [];
      for (let at = node.parentElement; at !== root; at = at.parentElement) if (getComputedStyle(at).textDecorationLine !== "none") lines.push(getComputedStyle(at).textDecorationLine);
      return [fontWeight, fontStyle, fontSize, color, ...lines].join(" ");
    }
    return null;
  }, text);

  await open();
  await page.evaluate(() => {
    window.__heard = [];
    window.addEventListener("keydown", (event) => { if (!event.defaultPrevented) window.__heard.push(event.key); });
  });
  await type();
  check("typing in a text shows no card", await card.count() === 0);
  await mark(11, 6);
  await expect(card).not.toHaveAttribute("data-aside");
  await page.waitForTimeout(250);
  check("marked words bring a card with only what words can have",
    (await card.innerText()).replace(/\s+/g, " ") === "launch in the text Font Size Regular Color Link" && await size.inputValue() === "24", (await card.innerText()).replace(/\s+/g, " "));
  const [cardBox, frameBox, textBox] = [await card.boundingBox(), await page.locator('[data-design-frame="home.html"]').boundingBox(), await field.boundingBox()];
  check("at the right side of the frame, level with the text", Math.abs(cardBox.x - frameBox.x - frameBox.width - 12) < 2 && Math.abs(cardBox.y - textBox.y) < 2 && cardBox.width === 240,
    JSON.stringify([cardBox, frameBox, textBox]));
  await shot("1-marked");
  await press("ControlOrMeta+b");
  await frame();
  check("the bold key makes them bold and keeps them marked", (await look("launch")).startsWith("700 normal") && await marked() === "launch" && (await card.innerText()).includes("Bold"), await look("launch"));
  await press("ControlOrMeta+i");
  await press("ControlOrMeta+u");
  await frame();
  check("italic and underline go on top", (await look("launch")).startsWith("700 italic") && (await look("launch")).endsWith("underline"), await look("launch"));
  check("no other part of the window hears these keys", !(await page.evaluate(() => window.__heard)).some((key) => ["b", "i", "u"].includes(key)));
  await shot("2-bold");
  await press("ControlOrMeta+z", 3);
  await frame();
  check("each is one undo", (await look("launch")).startsWith("400 normal 24px") && await marked() === "launch", await look("launch"));

  await size.click();
  await size.fill("40");
  check("the words stay marked while a value is written", await page.evaluate(() => CSS.highlights.get("zeros-design-words")?.size === 1 && document.activeElement?.tagName === "INPUT"));
  await shot("3-size");
  await press("Enter");
  await expect(field).toBeFocused();
  check("a size is for these words, and typing goes on where it was", (await look("launch")).includes(" 40px ") && (await look("surface")).includes(" 24px ") && await marked() === "launch",
    `${await look("launch")}, ${await look("surface")}, ${await marked()}`);
  await expect.poll(async () => Math.abs((await field.boundingBox()).height - (await layer("home-copy").boundingBox()).height) < 1).toBe(true);
  check("the frame makes room for it", true);
  await page.waitForTimeout(250);
  await shot("4-large");

  // The number is pulled as in the style card.
  const digits = await size.boundingBox();
  await page.mouse.move(digits.x + 12, digits.y + digits.height / 2);
  await page.mouse.down();
  await page.mouse.move(digits.x + 24, digits.y + digits.height / 2, { steps: 4 });
  await frame();
  const held = await look("launch"), still = await card.boundingBox();
  await page.mouse.up();
  await expect(field).toBeFocused();
  check("pulling the number shows it on the words at once, and the card stands still", held.includes(" 52px ") && Math.abs(still.y - cardBox.y) < 1 && (await look("launch")).includes(" 52px "), held);
  await press("ControlOrMeta+z");
  await frame();
  check("one undo for the whole pull", (await look("launch")).includes(" 40px "), await look("launch"));

  await card.getByRole("button", { name: "Edit color" }).click();
  await expect(card.getByRole("textbox", { name: "Color value" })).toBeVisible();
  await page.waitForTimeout(250);
  await shot("5-color");
  const plane = await card.getByRole("slider", { name: "Color saturation and brightness" }).or(card.getByLabel("Color saturation and brightness")).first().boundingBox();
  await page.mouse.move(plane.x + 20, plane.y + 20);
  await page.mouse.down();
  await page.mouse.move(plane.x + plane.width / 2, plane.y + 40, { steps: 4 });
  await frame();
  const pulled = (await look("launch")).split("rgb")[1];
  await page.mouse.up();
  await page.waitForTimeout(150);
  check("a color pulled in the field is on the words at once, and the page stays open", pulled !== "(105, 105, 105)" && (await look("launch")).endsWith(pulled) &&
    await card.getByLabel("Color saturation and brightness").isVisible(), pulled);
  await card.getByRole("textbox", { name: "Color value" }).fill("4169e1");
  await press("Enter");
  await expect(field).toBeFocused();
  check("Enter takes the color and goes back to the text", (await look("launch")).endsWith("rgb(65, 105, 225)") && await marked() === "launch", await look("launch"));
  await shot("6-colored");
  await card.getByRole("button", { name: "Edit color" }).click();
  await card.getByText("Tokens", { exact: true }).click();
  await card.getByText("accent", { exact: true }).click();
  await frame();
  await shot("7-token");
  await card.getByRole("button", { name: "Back" }).click();
  await expect(field).toBeFocused();
  check("a token can be the color, and the way back leads to the text", await card.locator('[data-design-style-token="--accent"], [data-design-color-token="--accent"]').count() === 1 && await marked() === "launch");
  await card.getByRole("combobox", { name: "Weight" }).click();
  await page.getByRole("option", { name: "Medium" }).click();
  await expect(field).toBeFocused();
  check("a weight from the list too", (await look("launch")).startsWith("500 ") && await marked() === "launch", await look("launch"));
  await press("Tab");
  check("Tab goes into the card", await card.getByRole("textbox", { name: "Font", exact: true }).evaluate((input) => input === document.activeElement));
  await page.keyboard.type("Georgia");
  await press("Enter");
  await expect(field).toBeFocused();
  await press("ArrowRight");
  await expect(card).toHaveCount(0);
  check("the card leaves with the marks", true);
  await page.keyboard.type("ed");
  const written = await writes();
  await leave();
  const styled = `<span style="font-size: 40px; color: var(--accent); font-weight: 500; font-family: Georgia, system-ui, sans-serif">launched</span>`;
  await expect.poll(html).toContain("launched");
  check("the file gets one element for these words, and everything else stays as it was", await html() === COPY.replace("launch", styled) && await writes() === written + 1,
    `${await html()} (${await writes() - written} writes)`);
  await shot("8-saved");

  // A text without any style of its own.
  const heading = await html("home-heading");
  await type("home-heading");
  await press("ControlOrMeta+End");
  await page.keyboard.type("!");
  await leave();
  await expect.poll(() => html("home-heading")).toBe(`${heading}!`);
  check("a plain text stays plain", true);
  await type("home-heading");
  await mark(9, 4);
  await press("ControlOrMeta+b");
  check("in bold text the key makes words regular", (await look("next")).startsWith("400 "), await look("next"));
  const saved = await writes();
  await card.getByRole("combobox", { name: "Weight" }).focus();
  await press("ControlOrMeta+b");
  await page.waitForTimeout(300);
  check("also with the keyboard in the card, where it never means the whole layer", (await look("next")).startsWith("700 ") && await writes() === saved, `${await look("next")}, ${await writes() - saved} writes`);
  await press("ControlOrMeta+b");
  await field.focus();
  await press("ControlOrMeta+u");
  await leave();
  await expect.poll(() => html("home-heading")).toBe(`Make the <span style="font-weight: 400"><u>next</u></span> move unmistakable.!`);
  check("and its words can have styles", await layer("home-heading").evaluate((text) => !text.style.fontWeight), await layer("home-heading").getAttribute("style") ?? "");

  await type("home-services");
  await press("ControlOrMeta+a");
  await press("ControlOrMeta+i");
  const services = await writes();
  await leave();
  await expect.poll(() => layer("home-services").evaluate((text) => getComputedStyle(text).fontStyle)).toBe("italic");
  check("a style on the whole text belongs to its layer", await html("home-services") === "Strategy · Identity · Product" && await writes() === services + 1, await html("home-services"));

  await type("home-season");
  await press("ControlOrMeta+b");
  check("without marked words the key asks for no card", await card.count() === 0);
  await page.keyboard.type(" now");
  await press("ControlOrMeta+b");
  await page.keyboard.type(" on");
  check("the next letters are bold until the key is pressed again", (await look(" now")).startsWith("700 ") && (await look(" on")).startsWith("400 "), `${await look(" now")}, ${await look(" on")}`);
  await press("ControlOrMeta+i");
  const composing = await page.context().newCDPSession(page);
  await composing.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
  await composing.send("Input.imeSetComposition", { text: "にほん", selectionStart: 3, selectionEnd: 3 });
  await composing.send("Input.insertText", { text: "日本" });
  check("also a word that is composed", (await look("日本")).includes(" italic ") && await field.innerText() === "Summer 2026 now on日本", `${await look("日本")}, ${await field.innerText()}`);
  await press("ControlOrMeta+z");
  check("which goes with one undo", await field.innerText() === "Summer 2026 now on", await field.innerText());

  // With the pointer, and out of the text by a press somewhere else.
  const text = await field.boundingBox();
  await page.mouse.move(text.x + 1, text.y + 6);
  await page.mouse.down();
  await page.mouse.move(text.x + text.width / 2, text.y + 6, { steps: 5 });
  await page.waitForTimeout(400);
  const early = await card.count();
  await page.mouse.up();
  await expect(card).not.toHaveAttribute("data-aside");
  check("the card waits until the hand lets go", early === 0);
  await size.click();
  const before = await writes();
  await page.mouse.click(300, 700);
  await expect(field).toHaveCount(0);
  await expect.poll(() => html("home-season")).toBe("Summer 2026<strong> now</strong> on");
  check("a press outside saves once", await writes() === before + 1 && await card.count() === 0, String(await writes() - before));

  // Links.
  const link = card.getByRole("textbox", { name: "Link", exact: true });
  const NORTH = "https://north.one/launch";
  await open();
  await type();
  await mark(11, 6);
  await expect(card).not.toHaveAttribute("data-aside");
  check("words that lead nowhere show an empty field for an address", await link.inputValue() === "" && await link.getAttribute("placeholder") === "Address");
  const color = (await look("surface")).split("rgb")[1];
  await link.click();
  await page.keyboard.type("north.one/launch");
  await shot("9-address");
  await press("Enter");
  await expect(field).toBeFocused();
  await frame();
  check("Enter makes the words a link and goes back to them", (await look("launch")).endsWith(`rgb${color} underline`) && await marked() === "launch" && await link.inputValue() === "north.one/launch", `${await look("launch")}, ${await link.inputValue()}`);
  await shot("10-link");
  await press("ControlOrMeta+z");
  await frame();
  check("which is one undo", !(await look("launch")).includes("underline") && await link.inputValue() === "", await look("launch"));
  await press("ControlOrMeta+Shift+z");
  await link.click();
  await page.keyboard.type("north");
  await press("Enter");
  await expect(field).toBeFocused();
  check("what is no address is refused, and says so", await link.inputValue() === "north.one/launch" && await card.getByText("Link takes a web address here. Kept north.one/launch.").count() + await page.getByText("Link takes a web address here. Kept north.one/launch.").count() > 0);
  await page.waitForTimeout(250);
  await shot("11-refused");
  await link.click();
  await page.keyboard.type("example.com");
  await press("Escape");
  await expect(field).toBeFocused();
  check("Escape leaves the address as it was, and the text open", await link.inputValue() === "north.one/launch" && await field.count() === 1);
  await card.getByRole("button", { name: "Edit color" }).click();
  await card.getByRole("textbox", { name: "Color value" }).fill("4169e1");
  await press("Enter");
  await expect(field).toBeFocused();
  await press("ArrowRight");
  await page.keyboard.type("es, new");
  check("letters typed at its end belong to the link, a comma ends it", (await look("launches")).endsWith("underline") && !(await look(", new")).includes("underline"), `${await look("launches")} / ${await look(", new")}`);
  const links = await writes();
  await leave();
  await expect.poll(html).toContain("launches");
  check("the file gets one link that has its color itself", await html() === COPY.replace("launch", `<a href="${NORTH}" style="color: #4169E1">launches</a>, new`) && await writes() === links + 1, await html());
  await type();
  await mark(11, 8);
  await expect(card).not.toHaveAttribute("data-aside");
  await page.waitForTimeout(250);
  check("the next time the field shows where it leads", await link.inputValue() === "north.one/launch", await link.inputValue());
  /** Puts words where the place in the text is, or for the marked ones. */
  const paste = (text) => page.evaluate((text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, text);
  await press("ArrowRight");
  await paste(" today");
  check("what is pasted after a link is no part of it", (await look("launches")).endsWith("underline") && !(await look(" today")).includes("underline"), `${await look("launches")} / ${await look(" today")}`);
  await press("Shift+ArrowLeft", 6);
  await page.keyboard.type("s");
  await paste("oon");
  check("nor what stands in place of words after it", (await look("launches")).endsWith("underline") && !(await look("soon")).includes("underline"), `${await look("launches")} / ${await look("soon")}`);
  await press("ControlOrMeta+z", 3);
  await mark(11, 8);
  await press("Shift+ArrowRight", 3);
  await expect(link).toHaveAttribute("placeholder", "Mixed");
  check("words with and without a link are mixed", await link.inputValue() === "");
  await press("Shift+ArrowLeft", 3);
  await expect(link).toHaveValue("north.one/launch");
  await link.click();
  await link.fill("");
  const ends = await writes();
  await page.mouse.click(300, 700);
  await expect(field).toHaveCount(0);
  await expect.poll(html).not.toContain("<a ");
  check("an emptied field ends the link, also with a press outside", await html() === COPY.replace("launch", `<span style="color: #4169E1">launches</span>, new`) && await writes() === ends + 1, await html());
  const colors = await page.evaluate(async () => {
    const { designLinkLook } = await import("/apps/desktop/src/renderer/features/design-workspace/design-words-link.tsx");
    const of = (css) => designLinkLook(`<!doctype html><html><head><style>${css}</style></head><body><nav><p data-oid="t">One</p></nav></body></html>`, "t");
    return [of("p { color: red }"), of("a { color: tomato }"), of("nav a:link { color: var(--accent) } footer a { color: red }"), of("@media (min-width: 1px) { a { color: inherit } }"), of("a:hover { color: red }"), of("a { color: inherit; text-decoration: none }")];
  });
  check("a design's own look for its links is found", JSON.stringify(colors) === JSON.stringify([{}, { color: "tomato" }, { color: "var(--accent)" }, { color: "inherit" }, {}, { color: "inherit", line: "none" }]), JSON.stringify(colors));

  // A value that is typed but not taken with Enter, and where the keyboard goes next.
  const onCanvas = () => canvas.evaluate((element) => element === document.activeElement);
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName);
  await open();
  await type();
  await mark(11, 6);
  await size.click();
  await size.fill("44");
  const words = await field.boundingBox();
  await page.mouse.click(words.x + 4, words.y + 8);
  await expect(field).toBeFocused();
  check("a press into the text takes a typed value, for the words that were marked", (await look("launch")).includes(" 44px ") && (await look("decisive")).includes(" 24px ") && await marked() === "",
    `${await look("launch")}, ${await look("decisive")}`);
  await mark(11, 6);
  await card.getByRole("button", { name: "Edit color" }).click();
  await card.getByRole("textbox", { name: "Color value" }).fill("2e8b57");
  await page.mouse.click(words.x + 4, words.y + 8);
  await expect(field).toBeFocused();
  check("and a color", (await look("launch")).endsWith("rgb(46, 139, 87)"), await look("launch"));
  await mark(11, 6);
  await size.click();
  await size.fill("36");
  await press("Tab");
  await page.waitForTimeout(150);
  check("Tab takes a typed value and goes on to the next one", (await look("launch")).includes(" 36px ") && await focused() === "Edit color", `${await look("launch")}, ${await focused()}`);
  for (let stop = 0; stop < 4 && !await field.evaluate((element) => element === document.activeElement); stop++) await press("Tab");
  check("after the last value Tab goes back to the marked words", await field.evaluate((element) => element === document.activeElement) && await marked() === "launch", await focused());
  await press("Tab");
  await press("Shift+Tab");
  check("and Shift+Tab from the first one too", await field.evaluate((element) => element === document.activeElement) && await marked() === "launch", await focused());
  await card.getByRole("combobox", { name: "Weight" }).click();
  await expect(page.getByRole("option", { name: "Medium" })).toBeVisible();
  await page.mouse.click(300, 700);
  await expect(page.getByRole("option", { name: "Medium" })).toHaveCount(0);
  await page.waitForTimeout(150);
  check("a press that closes a list closes only the list", await field.evaluate((element) => element === document.activeElement) && await marked() === "launch", await focused());
  await press("ControlOrMeta+a");
  await press("ControlOrMeta+u");
  await mark(11, 6);
  await press("ControlOrMeta+u");
  await frame();
  check("one word loses the line that the whole text has", !(await look("launch")).endsWith("underline") && (await look("surface")).endsWith("underline"), `${await look("launch")}, ${await look("surface")}`);
  await size.click();
  await size.fill("33");
  const typed = await writes();
  await page.mouse.click(300, 700);
  await expect(field).toHaveCount(0);
  await expect.poll(html).toContain("font-size: 33px");
  check("a press outside takes the typed value, saves it and leaves the text", await writes() === typed + 1 && await onCanvas(), `${await writes() - typed} writes, ${await focused()}, ${await html()}`);

  // With the full panel open the words have its place: a card or the panel, never both.
  await open();
  await page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().setPanels(id, { propertiesOpen: true }), ID);
  await type();
  await mark(11, 6);
  await expect(card).not.toHaveAttribute("data-aside");
  const panelBox = await page.locator("[data-design-floating-panel]").boundingBox();
  check("with the full panel open the marked words take its place", JSON.stringify(await card.boundingBox()) === JSON.stringify(panelBox) && panelBox.width > 240, JSON.stringify([await card.boundingBox(), panelBox]));
  await size.click();
  await size.fill("30");
  await press("Enter");
  await expect(field).toBeFocused();
  await press("ArrowRight");
  await expect(card).toHaveCount(0);
  check("and give it back with the marks", (await look("launch")).includes(" 30px ") && await page.locator("[data-design-floating-panel]").isVisible());
  await leave();

  await open("");
  await type("home-season");
  await press("ControlOrMeta+a");
  await page.waitForTimeout(150);
  check("without the switch there is no card", await card.count() === 0 && await field.getAttribute("data-design-word-styles") === null);
}
