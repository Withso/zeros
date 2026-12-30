// Annotate on an HTML file in Files and on an HTML artifact in its card's large view, as a person uses it. The scenario plays
// the main process: it puts the real picker into the frame and takes the pictures with the real script and by the real rule.
import { expect } from "@playwright/test";
import { htmlFrameMainScripts } from "./ui-smoke/html-frame-main.mjs";

const REPORT = "reports/bakery.html", TOGGLE = "Toggle Annotate Mode";

async function playMain(page) {
  const { PICKER_SCRIPT, HTML_FRAME_BACK_SCRIPT, htmlFrameAloneScript, withCaptureBudget } = await htmlFrameMainScripts();
  const asked = [];
  let taken = 0;
  await page.exposeFunction("asMain", async (command, args) => {
    asked.push(command);
    if (command === "html-frame:place-picker") {
      const frame = page.frames().find((each) => each.name() === args.frameName);
      if (!frame) return { ok: false };
      await frame.evaluate(PICKER_SCRIPT);
      return { ok: true };
    }
    if (command === "iframe-picker:capture-region") return withCaptureBudget(page, async () => {
      const clip = { x: args.x, y: args.y, width: args.width, height: args.height };
      if (!await page.evaluate(htmlFrameAloneScript(args.frameName, clip))) return { ok: false };
      const picture = await page.screenshot({ clip, animations: "allow" });
      await page.evaluate(HTML_FRAME_BACK_SCRIPT);
      taken += 1;
      return { ok: true, dataUrl: `data:image/png;base64,${picture.toString("base64")}` };
    });
    // The artifact stays in the frame's own document here; the app's address for it needs the app.
    if (command === "artifact_open") throw new Error("not in this fixture");
    return null;
  });
  await page.addInitScript(() => {
    const hears = new Map();
    window.__ZEROS_NATIVE__ = {
      invoke: async (command, args) => command === "read_file" ? window.htmlNotes.read(args) : window.asMain(command, args ?? {}),
      on: (event, hear) => { hears.set(event, (hears.get(event) ?? new Set()).add(hear)); return () => hears.get(event).delete(hear); },
      emit: (event, payload) => hears.get(event)?.forEach((hear) => hear(payload)),
    };
  });
  return { asked, taken: () => taken, says: (event, payload) => page.evaluate(([name, what]) => window.__ZEROS_NATIVE__.emit(name, what), [event, payload]) };
}

/** The parts of the page that both scenarios use. */
async function start(page, harnessBase) {
  const main = await playMain(page);
  const open = async (query = "") => {
    await page.goto(`${harnessBase}/harness-html-notes.html${query}`);
    await expect(filePage.locator("h1")).toBeVisible();
    await expect(page.locator("[data-chat] iframe")).toBeVisible();
  };
  const files = page.locator("[data-workbench-frame]"), filePage = page.frameLocator('[data-testid="html-preview"] iframe');
  const dialog = page.locator('[role="dialog"][data-slot="dialog-content"]'), largePage = page.frameLocator('[role="dialog"] iframe');
  const bar = page.locator("[data-annotate-toolbar]"), note = page.locator("[data-annotate-note]:visible"), save = note.getByRole("button", { name: "Save note" });
  const sent = () => page.evaluate(() => window.htmlNotes.sent);
  /** One click, as a person does it, once the picker is on. A second one would leave the keyboard in the page, and a note saved
   * before its picture was taken goes without it. */
  const pick = async (target, text, options) => {
    await expect(target.locator("xpath=ancestor::body")).toHaveCSS("cursor", "crosshair");
    await target.click(options);
    await expect(note.getByRole("textbox", { name: "Note" })).toBeFocused();
    const part = await note.locator("[data-annotate-pill]").last().getAttribute("data-annotate-pill");
    await expect.poll(() => page.evaluate((item) => window.htmlNotes.pictured(item), part)).toBe(true);
    if (text) await page.keyboard.type(text);
  };
  await open();
  return { main, open, files, filePage, dialog, largePage, bar, note, save, sent, pick };
}

export async function runHtmlNotesSmoke({ page, check, harnessBase }) {
  const { main, files, filePage, bar, note, save, sent, pick } = await start(page, harnessBase);
  const toggle = files.getByRole("button", { name: TOGGLE });
  const before = await page.locator('[data-testid="html-preview"] iframe').boundingBox();
  await filePage.locator("button").click();
  await toggle.click();
  await expect(bar).toBeVisible();
  const during = await page.locator('[data-testid="html-preview"] iframe').boundingBox();
  check("the blue bar takes the row of the file, and the page stays where it was", await files.getByText("bakery.html", { exact: true }).count() === 0 && JSON.stringify(before) === JSON.stringify(during), JSON.stringify([before, during]));
  await pick(filePage.locator("h1"), "Say which week this is");
  await note.getByRole("switch", { name: "Multi-edit" }).click();
  await save.click();
  await pick(filePage.locator("td").first(), "Sort by change");
  await save.click();
  await expect(bar.getByRole("button", { name: /Send/ })).toContainText("2");
  await pick(filePage.locator("button"));
  check("a click on the page's button makes a note and runs nothing of the page", await filePage.locator("html").evaluate(() => document.title) === "");
  await page.keyboard.type("Half a note");
  const pictures = main.taken();

  // The agent changes the file meanwhile: the note stays, and every note finds its place again, or says that it can't.
  await page.evaluate(([path, html]) => window.htmlNotes.write(path, html), [REPORT, await page.evaluate(() => window.htmlNotes.page.replace("Bakery sales", "Bakery sales, week 12").replace(/<table>.*<\/table>/s, ""))]);
  await expect(filePage.locator("h1")).toHaveText("Bakery sales, week 12");
  await expect.poll(main.taken).toBeGreaterThan(pictures);
  await page.keyboard.type(" and the rest");
  check("the note a person is writing stays open with the keyboard in it, and its part has a new picture", (await note.innerText()).includes("Half a note and the rest"), await note.innerText());
  await bar.getByRole("button", { name: "Notes" }).click();
  const list = page.getByRole("menu");
  const lost = list.getByRole("menuitem").filter({ has: page.getByRole("img", { name: "Not found on this page" }) });
  await expect(lost).toHaveCount(1);
  check("after a change of the file Annotate goes on, and a note whose place is gone says so", (await lost.innerText()).includes("Sort by change"));
  await page.keyboard.press("Escape");

  // Code and back: Annotate ends, and the words are still there.
  await bar.getByRole("button", { name: "Leave Annotate mode" }).first().click();
  await expect(bar).toHaveCount(0);
  await files.getByRole("button", { name: "Show code" }).click();
  await expect(toggle).toHaveCount(0);
  await files.getByRole("button", { name: "Show preview" }).click();
  await toggle.click();
  await expect(note).toContainText("Half a note");
  check("words that were not saved wait as the draft of that file", true);
  await page.keyboard.press("Escape");
  await expect(note).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(bar).toBeVisible();
  await bar.getByRole("button", { name: "More page actions" }).click();
  const rows = (await page.getByRole("menuitem").allInnerTexts()).map((text) => text.split("\n")[0]);
  check("the menu has Reload and Leave Annotate mode, and nothing else", rows.join() === "Reload,Leave Annotate mode", rows.join());
  await page.keyboard.press("Escape");
  await bar.getByRole("button", { name: /Send/ }).click();
  await expect.poll(async () => (await sent()).length).toBe(1);
  const [files1] = await sent(), text = files1.files.find((file) => file.text)?.text ?? "";
  check("Send gives the notes with their pictures to the chat in front", files1.chat === "chat-in-front" && files1.files.length === 3 && text.startsWith("2 notes from HTML pages\n\nNote 1 · reports/bakery.html\n"), JSON.stringify(files1).slice(0, 200));
  check("the agent reads the file and the words of the element", text.includes(`\n  file: ${REPORT}\n  text: Bakery sales\n`) && !/\n {2}url:/.test(text), text.slice(0, 300));
}

/** In the large view of the card, over Files with the same file. */
export async function runHtmlNotesCardSmoke({ page, check, harnessBase }) {
  const { main, open, dialog, largePage, bar, note, sent, pick } = await start(page, harnessBase);
  check("the card itself has no Annotate button", await page.locator("[data-chat]").getByRole("button", { name: TOGGLE }).count() === 0);
  const large = async () => { await page.locator("[data-chat]").getByRole("button", { name: "Open" }).click(); await expect(largePage.locator("h1")).toBeVisible(); };
  await large();
  await page.keyboard.press("Control+Shift+D");
  await expect(bar).toHaveCount(1);
  check("the shortcut starts Annotate in the large view, and not in Files behind it", await dialog.locator("[data-annotate-toolbar]").count() === 1);
  await pick(largePage.locator("h1"), "Say which week this is");
  const pictures = main.asked.filter((command) => command === "iframe-picker:capture-region").length;
  check("a click takes one picture", pictures === 1, `${pictures}`);
  const stands = async () => [await note.count(), await page.locator("[data-annotate-note]").count(), await bar.count(), await dialog.count()].join("");
  for (const step of ["0111", "0011", "0001", "0000"]) {
    await page.keyboard.press("Escape");
    await expect.poll(stands).toBe(step);
  }
  check("Esc leaves the note, then the picks, then Annotate, then the large view", true);
  await large();
  await dialog.getByRole("button", { name: TOGGLE }).click();
  await expect(note).toContainText("Say which week this is");
  await expect(note.getByRole("textbox", { name: "Note" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await sent()).length).toBe(1);
  const [fromCard] = await sent();
  check("a single note goes to the chat of the card at once with its picture, and the large view closes without a word", fromCard.chat === "chat-of-the-card"
    && fromCard.files.length === 2 && fromCard.files.some((file) => file.text?.includes("\n  artifact: Bakery sales\n  text: Bakery sales\n")) && await page.getByText(/^Added/).count() === 0, JSON.stringify(fromCard).slice(0, 200));
  await large();
  await dialog.getByRole("button", { name: TOGGLE }).click();
  await pick(largePage.locator("p").first(), "", { modifiers: ["Alt"] });
  check("⌥ click opens a note there, and nothing goes to the message box", (await sent()).length === 1);

  // A page that plays the picker, the person and the app.
  const forged = { selector: "h1", tag: "h1", rect: { x: 0, y: 0, width: 9, height: 9 }, click: { x: 1, y: 1 }, altKey: true, hasShadowRoot: false, href: "" };
  const claims = `setInterval(() => { for (const type of ["toggle-request", "ready", "activate"]) parent.postMessage({ type: "zeros:picker:" + type }, "*");
    if (!window.quiet) parent.postMessage({ type: "zeros:picker:single-selected", payload: ${JSON.stringify(forged)} }, "*");
    if (window.closes) parent.postMessage({ type: "zeros-visualization-close" }, "*"); }, 40);`;
  /** Until the app has heard the page say all of it a few times more. */
  const hearsOut = async () => {
    await page.evaluate(() => { let heard = 0; window.heard = () => heard; window.onmessage = () => { heard += 1; }; });
    await expect.poll(() => page.evaluate(() => window.heard())).toBeGreaterThan(24);
    await page.evaluate(() => { window.onmessage = null; });
  };
  await open(`?artifact=${encodeURIComponent(`<h1>Free bread</h1><script>${claims}</script>`)}`);
  await large();
  await hearsOut();
  check("the click it claims is one that the app would take", await page.evaluate((payload) => window.htmlNotes.takes(payload), forged));
  check("a page can't start Annotate, open a note or write to the message box", await bar.count() === 0 && await note.count() === 0 && (await sent()).length === 0);
  const frameOf = async () => (await dialog.locator("iframe").elementHandle()).contentFrame();
  await (await frameOf()).evaluate(() => { window.quiet = true; window.closes = false; });
  await main.says("html-frame-toggle-annotate", { frameName: await dialog.locator("iframe").getAttribute("name") });
  await expect(bar).toBeVisible();
  await (await frameOf()).evaluate(() => { window.closes = true; });
  await hearsOut();
  check("main's key press starts it, and the page can't close the large view under the notes", await bar.count() === 1 && await dialog.count() === 1);
  await (await frameOf()).evaluate(() => { window.closes = false; });
  await bar.getByRole("button", { name: "More page actions" }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  // A dialog that closes stays there for its movement.
  check("Esc closes an open menu and nothing else", await bar.count() === 1 && await dialog.getAttribute("data-state") === "open");
  await bar.getByRole("button", { name: "More page actions" }).click();
  const placed = () => main.asked.filter((command) => command === "html-frame:place-picker").length, first = placed();
  await page.getByRole("menuitem", { name: "Reload" }).click();
  await expect.poll(placed).toBe(first + 1);
  check("Reload starts the page again, and Annotate goes on in it", await bar.count() === 1);
  await page.evaluate(() => { window.loaded = false; document.querySelector('[role="dialog"] iframe').addEventListener("load", () => { window.loaded = true; }, { once: true }); });
  await (await frameOf()).evaluate(() => { location.href = `data:text/html,<h1>Another page</h1>`; });
  await expect(largePage.locator("h1")).toHaveText("Another page");
  await expect(bar).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.loaded)).toBe(true);
  const bare = await (await frameOf()).evaluate(() => !document.querySelector("style, [style]"));
  check("a page that leaves by itself ends Annotate, and the next one gets no picker", placed() === first + 1 && bare);
}
