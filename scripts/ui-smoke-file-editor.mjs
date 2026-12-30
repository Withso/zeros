import { expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";

/** Exercises the installed Pierre editor and the ordinary file-write route,
 * including full-document saves, retained drafts and transport races. */
export async function runFileEditorSmoke({ page, check = () => {} }) {
  const fixture = await page
    .context()
    .browser()
    .newPage({ viewport: { width: 1180, height: 850 } });
  await fixture.addInitScript(() => {
    const params = new URL(location.href).searchParams;
    if (!params.has("reset")) return;
    localStorage.clear();
    if (params.get("owner") === "cloud") {
      localStorage.setItem("zeros-account-presentation-owner:v1", "existing-account");
      localStorage.setItem("zeros-cloud-file-lists:v1", "existing-file-list");
    }
  });
  const errors = [];
  fixture.on("pageerror", (error) => errors.push(error.message));
  const url = `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-file-editor.html`;
  const options = () =>
    fixture.getByRole("button", { name: "File options", exact: true });
  const menu = () => fixture.getByRole("dialog", { name: "File options" });
  const source = () =>
    fixture.locator(".cm-content[contenteditable=true]:visible");
  const diff = () =>
    fixture.locator("[data-editable-diff] [contenteditable=true]:visible");
  const dirty = () => fixture.getByLabel("Unsaved changes", { exact: true });
  const disk = () => fixture.evaluate(() => window.__fileEditor.disk());
  const prepend = async (editor, text) => {
    await editor.click();
    await editor.press("ControlOrMeta+Home");
    await fixture.keyboard.insertText(text);
  };
  const toggle = async (name) => {
    await options().click();
    await menu().getByRole("switch", { name }).click();
    await fixture.keyboard.press("Escape");
  };
  const keybindings = async (name) => {
    await options().click();
    await menu().getByRole("combobox", { name: "Keybindings" }).click();
    await fixture.getByRole("option", { name, exact: true }).click();
    await fixture.keyboard.press("Escape");
  };
  const act = async (name) => {
    await options().click();
    await menu()
      .getByRole("button", {
        name: name === "Save file" ? /^Save file/ : name,
        exact: true,
      })
      .click();
  };
  await mkdir(".context/files-editor", { recursive: true });
  try {
    await fixture.goto(`${url}?owner=unexpected&reset`);
    await expect(source()).toBeVisible();
    expect(
      await fixture.evaluate(() =>
        window.__fileEditor
          .requests()
          .find((request) => request.op === "file.read")?.params?.workspaceId,
      ),
    ).toBe("/personal/project");
    check("An unknown fixture owner uses the fixed Personal workspace", true);
    for (const owner of ["personal", "organization", "cloud"]) {
      await fixture.goto(`${url}?owner=${owner}&reset`);
      await expect(source()).toBeVisible();
      const original = await disk();
      await options().click();
      await expect(
        menu().getByRole("switch", { name: "Auto save" }),
      ).toBeChecked();
      await expect(
        menu().getByRole("switch", { name: "Diff view" }),
      ).not.toBeChecked();
      await fixture.keyboard.press("Escape");
      await prepend(source(), "// automatic\n");
      await expect.poll(disk).toBe("// automatic\n" + original);
      await expect(dirty()).toHaveCount(0);
      await expect(
        fixture.getByRole("button", { name: "Save", exact: true }),
      ).toHaveCount(0);

      // View options act on the source editor and reach the owner's own runtime.
      await toggle("Line numbers");
      await expect(fixture.locator(".cm-lineNumbers:visible")).toHaveCount(0);
      await expect(fixture.locator(".cm-foldGutter:visible")).toHaveCount(1);
      await toggle("Line numbers");
      await expect(fixture.locator(".cm-lineNumbers:visible")).toHaveCount(1);
      const wrapped = fixture.locator(".cm-content.cm-lineWrapping:visible");
      await expect(wrapped).toHaveCount(1);
      await toggle("Word wrap");
      await expect(wrapped).toHaveCount(0);
      await toggle("Word wrap");
      await expect(wrapped).toHaveCount(1);
      const blameLabels = fixture.locator(".cm-gitBlame-author:visible");
      await expect(fixture.locator(".cm-gitBlame")).toHaveCount(0);
      await toggle("Git blame");
      await expect(blameLabels.first()).toHaveText("Ada Lovelace");
      // The line autosave just added is labelled as not committed yet;
      // Ada's run starts beside the second line.
      expect(
        await fixture.evaluate(() => {
          const lines = [...document.querySelectorAll(".cm-line")].filter((line) => line.offsetParent);
          return [...document.querySelectorAll(".cm-gitBlame .cm-gutterElement")]
            .filter((row) => row.offsetParent && row.textContent)
            .slice(0, 2)
            .map((row) => [
              row.textContent,
              lines.findIndex(
                (line) => Math.abs(line.getBoundingClientRect().top - row.getBoundingClientRect().top) < 1,
              ),
            ]);
        }),
      ).toEqual([
        ["Uncommitted", 0],
        ["Ada LovelaceJan 5, 2026", 1],
      ]);
      expect(
        await fixture.evaluate(() => {
          const sent = window.__fileEditor.requests();
          const read = sent.find((request) => request.op === "file.read");
          const blame = sent.filter((request) => request.op === "git.blame");
          return blame.length > 0 && blame.every(
            (request) =>
              request.params.workspaceId === read.params.workspaceId &&
              request.params.filePath === "sample.ts",
          );
        }),
      ).toBe(true);
      if (owner === "personal") {
        // Each header action is 24px around a 14px glyph, a pixel from the
        // next, and the open column's toggle brightens without a fill.
        const boxes = [];
        for (const name of ["File options", "Search files", "Hide file tree"]) {
          const button = fixture.getByRole("button", { name, exact: true });
          const box = await button.boundingBox();
          const glyph = await button.locator("svg").boundingBox();
          expect([box.width, box.height, glyph.width, glyph.height]).toEqual([24, 24, 14, 14]);
          boxes.push(box);
        }
        expect(boxes[1].x - (boxes[0].x + boxes[0].width)).toBeCloseTo(1, 1);
        expect(boxes[2].x - (boxes[1].x + boxes[1].width)).toBeCloseTo(1, 1);
        const tree = fixture.getByRole("button", { name: "Hide file tree", exact: true });
        await expect(tree).toHaveAttribute("aria-pressed", "true");
        await source().hover();
        await expect(tree).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await options().click();
        for (const name of [/^Save file/, /^Discard changes$/])
          await expect(menu().getByRole("button", { name }).locator("> svg")).toHaveCount(0);
        await fixture.screenshot({ path: ".context/files-editor/blame-dark.png" });
        await fixture.keyboard.press("Escape");
        check("Files header actions are 24px with 14px glyphs a pixel apart; menu rows carry no icons", true);
        // Vim keys edit the same draft and saves; the default keys come back.
        await keybindings("Vim");
        await expect(fixture.locator(".cm-vimMode")).toHaveCount(1);
        await source().click();
        for (const key of ["g", "g", "d", "d"]) await fixture.keyboard.press(key);
        await expect.poll(disk).toBe(original);
        await fixture.keyboard.press("u");
        await expect.poll(disk).toBe("// automatic\n" + original);
        await keybindings("Default");
        await expect(fixture.locator(".cm-vimMode")).toHaveCount(0);
        check("Vim keybindings edit and undo the source draft through the ordinary save", true);
      }
      // Discard brings back the saved file, and with it each line's commit.
      await toggle("Auto save");
      // The hover title names a line's commit even when it does not open a run.
      const commitBeside = (index) =>
        fixture.evaluate((index) => {
          const line = [...document.querySelectorAll(".cm-line")].filter((row) => row.offsetParent)[index];
          const row = [...document.querySelectorAll(".cm-gitBlame .cm-gutterElement")].find(
            (row) => row.offsetParent && Math.abs(row.getBoundingClientRect().top - line.getBoundingClientRect().top) < 1,
          );
          return row?.querySelector(".cm-gitBlame-line")?.title ?? "";
        }, index);
      await expect.poll(() => commitBeside(1)).toContain("Ada Lovelace");
      await source().click();
      await source().press("ControlOrMeta+Home");
      await source().press("ArrowDown");
      await source().press("End");
      await fixture.keyboard.insertText(" // edited");
      await expect.poll(() => commitBeside(1)).toBe("");
      await act("Discard changes");
      await expect(dirty()).toHaveCount(0);
      await expect.poll(() => commitBeside(1)).toContain("Ada Lovelace");
      await toggle("Auto save");
      await toggle("Git blame");
      await expect(fixture.locator(".cm-gitBlame")).toHaveCount(0);

      await toggle("Auto save");
      await prepend(source(), "// draft\n");
      await expect(dirty()).toHaveCount(1);
      await fixture.waitForTimeout(650); // beyond the autosave debounce, which is disabled
      expect(await disk()).toBe("// automatic\n" + original);
      await act("Discard changes");
      await expect(dirty()).toHaveCount(0);
      await expect(source()).not.toContainText("// draft");
      await toggle("Git blame");
      await expect(blameLabels.first()).toBeVisible();
      await toggle("Diff view");
      await expect(diff()).toBeVisible();
      // Diff view has no blame: the row leaves the menu and the choice is kept.
      await options().click();
      await expect(menu().getByRole("switch", { name: "Git blame" })).toHaveCount(0);
      await expect(menu().getByRole("switch", { name: "Line numbers" })).toBeChecked();
      // Keybindings stay listed, disabled: Diff view has only its own keys.
      await expect(menu().getByRole("combobox", { name: "Keybindings" })).toBeDisabled();
      await expect(menu()).toContainText("Source view only");
      await fixture.keyboard.press("Escape");
      await expect(fixture.locator(".cm-gitBlame:visible")).toHaveCount(0);
      const diffNumbers = fixture.locator("[data-editable-diff] [data-disable-line-numbers]");
      await expect(diffNumbers).toHaveCount(0);
      await toggle("Line numbers");
      await expect(diffNumbers).not.toHaveCount(0);
      await toggle("Line numbers");
      await expect(diffNumbers).toHaveCount(0);
      const diffRows = (overflow) => fixture.locator(`[data-editable-diff] pre[data-overflow="${overflow}"]`);
      await expect(diffRows("wrap")).not.toHaveCount(0);
      await toggle("Word wrap");
      await expect(diffRows("scroll")).not.toHaveCount(0);
      await expect(diffRows("wrap")).toHaveCount(0);
      await toggle("Word wrap");
      await expect(diffRows("wrap")).not.toHaveCount(0);
      await toggle("Diff view");
      await expect(blameLabels.first()).toBeVisible();
      await toggle("Git blame");
      await toggle("Diff view");
      await expect(diff()).toBeVisible();
      // Diff view follows the shared unified/split choice; split edits the
      // new side only.
      const splitRows = fixture.locator("[data-editable-diff] [data-diff-type=split]:visible");
      await expect(splitRows).toHaveCount(0);
      await fixture.getByRole("tab", { name: "Split view", exact: true }).click();
      await expect(splitRows).not.toHaveCount(0);
      await expect(
        fixture.locator("[data-editable-diff] [data-deletions] [contenteditable=true]"),
      ).toHaveCount(0);
      await expect(diff()).toBeVisible();
      await fixture.getByRole("tab", { name: "Unified view", exact: true }).click();
      await expect(splitRows).toHaveCount(0);
      await prepend(diff(), "// diff draft\n");
      await expect(dirty()).toHaveCount(1);
      await diff().press("ControlOrMeta+z");
      await expect(dirty()).toHaveCount(0);
      await diff().press("ControlOrMeta+Shift+z");
      await expect(dirty()).toHaveCount(1);
      await diff().press("ControlOrMeta+s");
      const saved = "// diff draft\n// automatic\n" + original;
      await expect.poll(disk).toBe(saved);
      await expect(dirty()).toHaveCount(0);
      expect(
        await fixture.evaluate(() =>
          window.__fileEditor
            .requests()
            .some(
              (request) =>
                request.op === "git.diff" &&
                request.params?.fullContext === true,
            ),
        ),
      ).toBe(true);

      await prepend(diff(), "// retained\n");
      await toggle("Diff view");
      await expect(source()).toContainText("// retained");
      await toggle("Diff view");
      await expect(diff()).toContainText("// retained");
      await act("Save file");
      await expect.poll(disk).toBe("// retained\n" + saved);

      // A held write plus further typing must result in two ordered saves.
      await fixture.evaluate(() => window.__fileEditor.hold());
      await toggle("Auto save");
      await prepend(diff(), "// first save\n");
      await expect
        .poll(() => fixture.evaluate(() => window.__fileEditor.pending()))
        .toBe(1);
      await prepend(diff(), "// typed while saving\n");
      await fixture.evaluate(() => window.__fileEditor.release());
      await expect
        .poll(disk)
        .toBe("// typed while saving\n// first save\n// retained\n" + saved);
      await expect(dirty()).toHaveCount(0);

      await fixture.evaluate(() => window.__fileEditor.fail());
      await prepend(diff(), "// retry me\n");
      await expect(
        fixture.getByText("Fixture write failed", { exact: true }),
      ).toBeVisible();
      await expect(dirty()).toHaveCount(1);
      const attempts = await fixture.evaluate(
        () => window.__fileEditor.writes().length,
      );
      await fixture.waitForTimeout(650);
      expect(
        await fixture.evaluate(() => window.__fileEditor.writes().length),
      ).toBe(attempts);
      await act("Save file");
      await expect.poll(disk).toContain("// retry me\n");
      await expect(dirty()).toHaveCount(0);

      await toggle("Auto save");
      const row = fixture.locator('[data-item-path="sample.ts"]');
      await expect(row.locator('[data-item-section="decoration"]')).toHaveText(
        "M",
      );
      if (owner === "cloud") {
        expect(
          await fixture.evaluate(() => [
            localStorage.getItem("zeros-account-presentation-owner:v1"),
            localStorage.getItem("zeros-cloud-file-lists:v1"),
          ]),
        ).toEqual(["existing-account", "existing-file-list"]);
        check("The cloud fixture preserves the existing account cache", true);
      }
      // sample.ts sits in the fixed Files home, which reads Files whatever it
      // shows: no file name, glyph, status letter or close button. The tree
      // row keeps the M.
      const home = fixture.getByRole("tab", { name: "Files", exact: true });
      await expect(home).toHaveText("Files");
      await expect(home.getByTitle("Modified")).toHaveCount(0);
      await expect(home.locator("svg, img")).toHaveCount(0);
      await expect(
        fixture.getByRole("button", { name: "Close sample.ts", exact: true }),
      ).toHaveCount(0);
      await expect(
        fixture.getByRole("tab", { name: "sample.ts", exact: true }),
      ).toHaveCount(0);
      for (const theme of ["dark", "light"]) {
        await fixture.evaluate(
          (value) => window.__fileEditor.theme(value),
          theme,
        );
        const colors = await row.evaluate((element) => {
          const content = element.querySelector(
            '[data-item-section="content"]',
          );
          const letter = element.querySelector(
            '[data-item-section="decoration"] span',
          );
          return {
            row: getComputedStyle(element).color,
            content: getComputedStyle(content).color,
            letter: getComputedStyle(letter).color,
          };
        });
        expect(colors.content).toBe(colors.row);
        expect(colors.letter).not.toBe(colors.content);
        if (owner === "personal") {
          await options().click();
          await expect(menu()).toHaveCSS("opacity", "1");
          await fixture.screenshot({
            path: `.context/files-editor/options-${theme}.png`,
          });
          await fixture.keyboard.press("Escape");
        }
      }
      // Persisted off remains off after remount; Diff view remains selected.
      await fixture.goto(`${url}?owner=${owner}`);
      await expect(diff()).toBeVisible();
      await options().click();
      await expect(
        menu().getByRole("switch", { name: "Auto save" }),
      ).not.toBeChecked();
      await expect(
        menu().getByRole("switch", { name: "Diff view" }),
      ).toBeChecked();
      await fixture.keyboard.press("Escape");
      await fixture.evaluate(() => window.__fileEditor.open("empty.txt"));
      await expect(diff()).toBeVisible();
      await prepend(diff(), "first line");
      await diff().press("ControlOrMeta+s");
      await expect
        .poll(() =>
          fixture.evaluate(() => window.__fileEditor.disk("empty.txt")),
        )
        .toBe("first line");
      await fixture.evaluate(() => window.__fileEditor.open("crlf.ts"));
      await expect(diff()).toBeVisible();
      await diff().click();
      await diff().press("ControlOrMeta+End");
      await fixture.keyboard.insertText(" last");
      await diff().press("ControlOrMeta+s");
      await expect
        .poll(() => fixture.evaluate(() => window.__fileEditor.disk("crlf.ts")))
        .toBe("first\r\nsecond\r\nthird last");
      // A staged re-add may already match the All comparison's base. Its
      // porcelain label must not invent an all-additions diff.
      await fixture.evaluate(() => window.__fileEditor.open("restored.ts"));
      await expect(diff()).toBeVisible();
      await expect(
        fixture.locator(
          '[data-editable-diff] [data-line-type="change-addition"]:visible',
        ),
      ).toHaveCount(0);
      // A clean tracked file still has editable rows, and clearing the entire
      // writable side saves an empty file without deleting its Git baseline.
      await fixture.evaluate(() => window.__fileEditor.open("clean.ts"));
      await expect(diff()).toBeVisible();
      await diff().click();
      await diff().press("ControlOrMeta+a");
      await diff().press("Backspace");
      await diff().press("ControlOrMeta+s");
      await expect
        .poll(() =>
          fixture.evaluate(() => window.__fileEditor.disk("clean.ts")),
        )
        .toBe("");
      await prepend(diff(), "replacement\n");
      await diff().press("ControlOrMeta+s");
      await expect
        .poll(() =>
          fixture.evaluate(() => window.__fileEditor.disk("clean.ts")),
        )
        .toBe("replacement\n");
      await fixture.evaluate(() => window.__fileEditor.open("notes.md"));
      // Preview and source are one button showing the other view's glyph,
      // never a pressed fill.
      const showCode = fixture.getByRole("button", { name: "Show code", exact: true });
      const showPreview = fixture.getByRole("button", { name: "Show preview", exact: true });
      await expect(fixture.getByRole("tab", { name: /^(Edit|Preview)$/ })).toHaveCount(0);
      await expect(showCode.locator("svg.lucide-code")).toHaveCount(1);
      await showCode.click();
      await expect(diff()).toBeVisible();
      await expect(showCode).toHaveCount(0);
      await expect(showPreview.locator("svg.lucide-eye")).toHaveCount(1);
      expect(await showPreview.getAttribute("aria-pressed")).toBeNull();
      await diff().hover();
      await expect(showPreview).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await prepend(diff(), "Draft notes\n");
      await showPreview.click();
      await expect(diff()).toHaveCount(0);
      await showCode.click();
      await expect(diff()).toContainText("Draft notes");
      await toggle("Diff view");
      await expect(source()).toContainText("Draft notes");
      await toggle("Diff view");
      await expect(diff()).toContainText("Draft notes");
      // An extra File tab keeps its name and file glyph (its ✕ is a button).
      await expect(
        fixture
          .getByRole("tab", { name: "notes.md", exact: true })
          .locator("svg:not(button svg)"),
      ).toHaveCount(1);
      await fixture.getByRole("tab", { name: "Files", exact: true }).click();
      await expect(diff()).not.toContainText("Draft notes");
      await expect(dirty()).toHaveCount(1);
      await fixture.getByRole("tab", { name: "notes.md", exact: true }).click();
      await expect(diff()).toContainText("Draft notes");
      await act("Discard changes");
      await expect(dirty()).toHaveCount(0);
      // Undo in Files never modifies the immutable old side, and a genuine
      // external update replaces only this exact file's editor session.
      await fixture.evaluate(() =>
        window.__fileEditor.external("notes.md", "# External update\n"),
      );
      await expect(diff()).toContainText("External update");
      await expect(diff()).not.toContainText("Draft notes");
      await fixture.evaluate(() => window.__fileEditor.switchOwner());
      await expect(diff()).not.toContainText("External update");
      await expect(
        fixture.getByRole("tab", { name: "Files", exact: true }),
      ).toHaveAttribute("aria-selected", "true");
      await fixture.evaluate(() => window.__fileEditor.switchOwner());
      await expect(diff()).toContainText("External update");
      // A write may finish after its File tab is explicitly closed. Its result
      // must never recreate a dirty tab or modify the newly selected editor.
      await fixture.evaluate(() => window.__fileEditor.hold());
      await prepend(diff(), "Held save\n");
      await diff().press("ControlOrMeta+s");
      await expect
        .poll(() => fixture.evaluate(() => window.__fileEditor.pending()))
        .toBe(1);
      await fixture
        .getByRole("button", { name: "Close notes.md", exact: true })
        .click({ force: true });
      await fixture.evaluate(() => window.__fileEditor.release());
      await expect
        .poll(() =>
          fixture.evaluate(() => window.__fileEditor.disk("notes.md")),
        )
        .toBe("Held save\n# External update\n");
      await expect(dirty()).toHaveCount(0);
      await expect(
        fixture.getByRole("tab", { name: "notes.md", exact: true }),
      ).toHaveCount(0);
      check(
        `${owner}: Preview/source/diff and tab switches retain unsaved drafts; external writes and owner switches stay isolated`,
        true,
      );
      check(
        `${owner}: native editable diff, autosave/manual save, undo, full-context and CRLF writes, status letters and preferences`,
        true,
      );
      check(
        `${owner}: Line numbers and Word wrap apply to source and Diff view; Git blame annotates source through the owner's runtime and leaves the menu in Diff view`,
        true,
      );
      expect(errors).toEqual([]);
    }
    // A cloud workspace on a runtime from before git.blame: one notice, an
    // empty column, and the editor keeps working.
    await fixture.goto(`${url}?owner=cloud&blame=unsupported&reset`);
    await expect(source()).toBeVisible();
    await toggle("Git blame");
    await expect(fixture.getByText("Couldn't load Git blame", { exact: true })).toHaveCount(1);
    await expect(fixture.locator(".cm-gitBlame")).toHaveCount(1);
    await expect(fixture.locator(".cm-gitBlame-author, .cm-gitBlame-uncommitted")).toHaveCount(0);
    const beforeRefusal = await disk();
    await prepend(source(), "// after refusal\n");
    await expect.poll(disk).toBe("// after refusal\n" + beforeRefusal);
    await toggle("Git blame");
    check("A runtime that refuses git.blame leaves an empty column, one notice and a working editor", true);
    expect(errors).toEqual([]);
    // A file in an older encoding keeps it. A letter the encoding doesn't have
    // holds the save until the letter is gone or the file becomes UTF-8.
    for (const owner of ["personal", "cloud"]) {
      await fixture.goto(`${url}?owner=${owner}&reset`);
      await expect(source()).toBeVisible();
      const path = "locales/fr.properties";
      const bytes = () => fixture.evaluate((name) => window.__fileEditor.bytes(name), path);
      const original = await bytes();
      const name = fixture.getByText("Windows-1252", { exact: true });
      await fixture.evaluate((name) => window.__fileEditor.open(name), path);
      await expect(name).toBeVisible();
      await prepend(source(), "é");
      await expect.poll(bytes).toEqual([0xe9, ...original]);
      const bar = fixture.getByRole("alert").filter({ hasText: "Windows-1252 can’t save “→”." });
      await fixture.keyboard.insertText("→");
      await expect(bar).toBeVisible();
      expect(await bytes()).toEqual([0xe9, ...original]);
      await fixture.keyboard.press("Backspace");
      await expect(bar).toHaveCount(0);
      await expect(dirty()).toHaveCount(0);
      await fixture.keyboard.insertText("→");
      await bar.getByRole("button", { name: "Save as UTF-8", exact: true }).click();
      await expect(name).toHaveCount(0);
      await expect(bar).toHaveCount(0);
      const text = Buffer.from(await bytes()).toString("utf8");
      expect(text.startsWith("é→# Messages de l’application\n")).toBe(true);
      expect(text).not.toContain("\ufffd");
      // In a narrow pane the file's name shortens, and the letter stays readable.
      const viewport = fixture.viewportSize();
      await fixture.setViewportSize({ width: 310, height: 480 });
      await fixture.evaluate(() => window.__fileEditor.open("locales/messages-de-connexion.fr.properties"));
      await expect(name).toBeVisible();
      await prepend(source(), "→");
      await expect(bar).toBeVisible();
      const row = [name, fixture.getByTestId("file-path-actions").filter({ visible: true }).getByRole("button", { name: "Copy" })];
      row.unshift(fixture.getByText("messages-de-connexion.fr.properties", { exact: true }).filter({ visible: true }).last());
      const letter = bar.getByText("“→”.").last(), utf8 = bar.getByRole("button", { name: "Save as UTF-8", exact: true });
      for (const items of [row, [letter, utf8]]) {
        const boxes = await Promise.all(items.map((item) => item.boundingBox()));
        boxes.forEach((box, at) => {
          expect(box.width).toBeGreaterThan(8);
          expect(box.x + box.width).toBeLessThanOrEqual(boxes[at + 1]?.x ?? 310);
        });
      }
      await fixture.keyboard.press("Backspace");
      await expect(bar).toHaveCount(0);
      await fixture.setViewportSize(viewport);
      await fixture.evaluate(() => window.__fileEditor.open("data/export.csv"));
      await fixture.getByRole("button", { name: "Show code" }).filter({ visible: true }).click();
      await expect(fixture.getByText("Read only. Zeros can’t save this file’s encoding.", { exact: true })).toBeVisible();
      await expect(source()).toHaveCount(0);
      await expect(options()).toHaveCount(0);
      check(`${owner}: a file in an older encoding is saved in it, or as UTF-8 when asked; an unknown encoding opens read only`, true);
      expect(errors).toEqual([]);
    }
    await fixture.goto(`${url}?owner=plain`);
    await expect(source()).toBeVisible();
    await expect(diff()).toHaveCount(0);
    await options().click();
    await expect(
      menu().getByRole("switch", { name: "Diff view" }),
    ).toBeDisabled();
    await expect(
      menu().getByRole("switch", { name: "Git blame" }),
    ).toBeDisabled();
    await expect(
      menu().getByRole("switch", { name: "Line numbers" }),
    ).toBeEnabled();
    await fixture.keyboard.press("Escape");
    await prepend(source(), "// plain folder\n");
    await source().press("ControlOrMeta+s");
    await expect.poll(disk).toContain("// plain folder\n");
    check(
      "Plain folders retain source editing when the saved Diff view preference is on",
      true,
    );
    expect(errors).toEqual([]);
  } finally {
    await fixture.close();
  }
}
