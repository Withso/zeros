import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): a text whose words
// carry styles of their own is typed in as a whole, and no style gets lost.
// DESIGN_WORDS_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";
const START = "A |bold:decisive| launch surface for |soft:teams |soft+strong:building| products & more.";
const PLAIN = START.replace(/\|(?:[\w+]+:)?/g, "");

export async function runDesignStyledWordsSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]");
  const shown = page.locator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]');
  const layer = (id) => shown.contentFrame().locator(`[data-oid="${id}"]`);
  const field = page.locator("[data-design-inline-text-editor]");
  const html = () => layer("home-copy").evaluate((text) => text.innerHTML.replace(/ data-oid="o-[\w-]+"/g, "").trim());
  const writes = () => page.evaluate(() => window.__zerosHarnessDesignTransactions ?? 0);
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
  const selected = () => page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedNodeId, ID);
  /** The middle of a layer, on the page. */
  const middle = async (id) => {
    const box = await layer(id).boundingBox();
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  /** The field's words with the marks on them, as `mark+mark:words`. */
  const words = () => field.evaluate((root) => {
    const found = [];
    const visit = (parent, marks) => parent.childNodes.forEach((node) => {
      if (!(node instanceof Text)) return visit(node, [...marks, (node.dataset.designMark ?? "foreign").replace("copy-", "")]);
      const on = marks.length ? `${marks.join("+")}:` : "";
      if (found.at(-1)?.on === on) found.at(-1).text += node.data;
      else if (node.data) found.push({ on, text: node.data });
    });
    visit(root, []);
    return found.map(({ on, text }) => on + text).join("|");
  });
  const press = async (keys, times = 1) => { for (let time = 0; time < times; time++) await page.keyboard.press(keys); };
  /** Opens the text from the canvas, the caret at its end. */
  const type = async () => {
    await select("home-copy");
    const [x, y] = await middle("copy-soft");
    await page.mouse.dblclick(x, y);
    await expect(field).toBeFocused();
  };
  const near = (left, right, within) => left.every((value, index) => Math.abs(value - right[index]) < within);
  const place = (box) => [box.x, box.y, box.width, box.height];

  await open();
  const drawn = {};
  for (const id of ["copy-bold", "copy-soft", "copy-strong"]) drawn[id] = place(await layer(id).boundingBox());
  await type();
  check("a double-click on the text opens all of it, every word with its marks", await words() === START, await words());
  const off = [];
  for (const id of Object.keys(drawn)) {
    const word = field.locator(`[data-design-mark="${id}"]`);
    if (!near(place(await word.boundingBox()), drawn[id], 1)) off.push(id);
  }
  check("every word stands where the frame draws it", !off.length, off.join());
  check("in its own weight, slant and color", await field.evaluate((root) =>
    ["copy-bold", "copy-soft", "copy-strong"].map((id) => {
      const { fontWeight, fontStyle, color } = getComputedStyle(root.querySelector(`[data-design-mark="${id}"]`));
      return `${fontWeight} ${fontStyle} ${color}`;
    }).join()) === "700 normal rgb(105, 105, 105),400 italic rgb(220, 20, 60),700 italic rgb(220, 20, 60)");
  await expect.poll(() => layer("copy-bold").evaluate((word) => getComputedStyle(word).visibility)).toBe("hidden");
  check("the frame paints none of them a second time", await layer("home-copy").evaluate((text) => getComputedStyle(text).webkitTextFillColor) === "rgba(0, 0, 0, 0)");
  const outlined = () => page.evaluate(async (id) => {
    const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
    return useDesignRuntimeStore.getState().byWorkspace[id].hoveredNodeId;
  }, ID);
  await expect.poll(outlined).toBe(null);
  await page.mouse.move(...await middle("home-action"), { steps: 4 });
  await page.waitForTimeout(150);
  check("nothing is outlined while typing", await outlined() === null, String(await outlined()));
  await shot("1-open");

  const before = await layer("home-copy").boundingBox();
  await page.keyboard.type(" It goes on for so long that the words need one more line.");
  await expect.poll(async () => (await layer("home-copy").boundingBox()).height > before.height + 10).toBe(true);
  await expect.poll(async () => near(place(await field.boundingBox()), place(await layer("home-copy").boundingBox()), 1)).toBe(true);
  check("the frame makes room line by line, and the field stays on the text", true);
  await shot("2-longer");
  await press("ControlOrMeta+z");
  check("one undo takes back what was typed in one go", await words() === START, await words());
  await expect.poll(async () => Math.abs((await layer("home-copy").boundingBox()).height - before.height) < 1).toBe(true);
  await press("ControlOrMeta+Shift+z");
  check("and redo brings it again", (await words()).endsWith("one more line."), await words());
  await press("ControlOrMeta+z");
  await press("Enter");
  await page.keyboard.type("Next");
  check("Enter starts a new line", await words() === `${START}\nNext`, await words());
  await press("ControlOrMeta+z", 2);

  // From inside the bold word to inside the last styled one.
  await press("ControlOrMeta+Home");
  await press("ArrowRight", 5);
  await press("Shift+ArrowRight", 33);
  await press("Backspace");
  check("a cut across styles joins what is left, each with its own", await words() === "A |bold:dec|soft+strong:ilding| products & more.", await words());
  await page.keyboard.type("k");
  check("new letters look like those before them", (await words()).startsWith("A |bold:deck|"), await words());
  await press("ControlOrMeta+z", 2);
  check("undo brings every word and its style back, and marks the words again",
    await words() === START && await page.evaluate(() => getSelection().toString()) === "isive launch surface for teams bu", await words());
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/html", "<h1 onclick=\"alert(1)\" style=\"color:red\">loud</h1>");
    data.setData("text/plain", "<i>calm</i>\nwords");
    document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  check("pasted text is only text", await words() === "A |bold:dec<i>calm</i>\nwords|soft+strong:ilding| products & more.", await words());
  const written = await writes();
  await press("Escape");
  await expect(field).toHaveCount(0);
  await expect.poll(html).toBe(
    `A <b data-oid="copy-bold">dec&lt;i&gt;calm&lt;/i&gt;<br>words</b><em data-oid="copy-soft" id="soft" style="color: crimson"><strong data-oid="copy-strong">ilding</strong></em> products &amp; more.`,
  );
  check("Escape keeps it: one write, the file's own tags, nothing foreign", await writes() === written + 1, String(await writes() - written));
  check("and the text stays selected", await selected() === "home-copy", await selected());

  await open();
  await type();
  const composing = await page.context().newCDPSession(page);
  await composing.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
  await composing.send("Input.imeSetComposition", { text: "にほん", selectionStart: 3, selectionEnd: 3 });
  await composing.send("Input.insertText", { text: "日本" });
  check("a word that is composed arrives once", await words() === `${START}日本`, await words());
  await press("ControlOrMeta+z");
  check("and goes with one undo", await words() === START, await words());
  await page.keyboard.type(" and on");
  await press("ControlOrMeta+a");
  await page.keyboard.type("Other");
  await press("ControlOrMeta+z");
  check("what replaces marked words is a step of its own", await words() === `${START} and on`, await words());
  await press("ControlOrMeta+z");
  const quiet = await writes();
  await press("Escape");
  await expect(field).toHaveCount(0);
  await expect.poll(() => layer("copy-bold").evaluate((word) => getComputedStyle(word).visibility)).toBe("visible");
  check("a text left as it was is not written, and the frame paints it again", await writes() === quiet &&
    await layer("home-copy").evaluate((text) => getComputedStyle(text).webkitTextFillColor) === "rgb(105, 105, 105)");

  await select("home-copy");
  await press("Enter");
  await expect(field).toBeFocused();
  check("Enter on the text opens it too", await words() === START, await words());
  await press("Escape");
  await expect(field).toHaveCount(0);
  await press("Escape");
  await press("t");
  await expect(canvas).toHaveAttribute("data-design-active-tool", "text");
  await page.mouse.click(...await middle("copy-strong"));
  await expect(field).toBeFocused();
  check("the Text tool on a styled word opens the whole text", await words() === START, await words());
  await press("Escape");
  await expect(field).toHaveCount(0);

  // "building" and the letters of "teams" go, the space after them stays.
  await select("home-copy");
  await press("Enter");
  await expect(field).toBeFocused();
  await press("ControlOrMeta+Home");
  await press("ArrowRight", PLAIN.indexOf("teams"));
  await press("Delete", "teams".length);
  await press("ArrowRight");
  await press("Delete", "building".length);
  await press("Escape");
  await expect(field).toHaveCount(0);
  await expect.poll(html).not.toContain("<em");
  await press("Enter");
  await expect(field).toBeFocused();
  check("a style without a letter goes, and the text still opens as a whole", (await words()).startsWith("A |bold:decisive| launch"), await words());
  await press("Escape");
  await expect(field).toHaveCount(0);
  await open();

  // Who picks one word keeps to that word.
  await select("copy-bold");
  await press("Enter");
  await expect(field).toBeFocused();
  check("a selected word is typed in alone", await field.innerText() === "decisive", await field.innerText());
  await press("Escape");
  await expect(field).toHaveCount(0);

  await open("");
  await select("home-copy");
  await page.mouse.dblclick(...await middle("copy-bold"));
  await expect.poll(selected).toBe("copy-bold");
  check("without the switch a double-click still goes to the word", await field.count() === 0);

  // The words before are still being saved, and nobody waits for the field.
  await open("&newDesignTab&panelClosed&measureManipulation&engineDelayMs=200");
  await select("home-heading");
  await press("Enter");
  await expect(field).toBeFocused();
  await page.keyboard.type(" today");
  await press("Escape");
  await select("home-copy");
  await press("Enter");
  await page.keyboard.type(" More");
  await expect(field).toBeFocused();
  await expect(field).toHaveText(`${PLAIN} More`);
  await press("Escape");
  await press("Enter");
  await press("Delete");
  await page.keyboard.type(" yet");
  await expect(field).toBeFocused();
  await expect(field).toHaveText(`${PLAIN} More yet`);
  await page.evaluate(() => window.__zerosHarnessWriteHome((source) => source.replace(" today<", " tonight<")));
  await expect(layer("home-heading")).toContainText(" tonight");
  await expect(layer("home-copy")).toHaveCSS("-webkit-text-fill-color", "rgba(0, 0, 0, 0)");
  await press("Escape");
  await expect(field).toHaveCount(0);
  await expect(layer("home-copy")).toHaveText(`${PLAIN} More yet`);
  check("letters typed before the field of a text with styled words stands go into it", (await html()).includes("decisive</"), await html());
}
