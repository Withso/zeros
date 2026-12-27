/* global window, document */
import { expect } from "@playwright/test";

/** ⇧⌘F with the real shell around it: where the keyboard goes, and what a line opens. */
export async function runFileSearchSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const popup = page.getByRole("dialog", { name: "Search text in files", exact: true });
  const field = popup.getByRole("combobox", { name: "Search text in files" });
  const palette = page.getByRole("combobox", { name: "Search commands" });
  const selected = popup.locator('[aria-selected="true"]');
  const composer = page.locator(".composer-pm:visible").last();
  const editor = page.locator(".cm-content:visible");
  const searches = () => page.evaluate(() => window.appSidebarRequests.filter(({ op }) => op === "file.search").map(({ params }) => params.query));
  const open = async () => {
    await page.keyboard.press("Meta+Shift+f");
    await expect(field).toBeFocused();
  };

  for (const theme of ["dark", "light"]) {
    await page.goto(`${harnessBase}/harness-app-sidebar.html?hover-cards&conversation&shortcuts&palette`, { waitUntil: "networkidle" });
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await page.evaluate(() => window.appSidebarOpenWorkspace("ws-boston"));
    await composer.click();
    await page.keyboard.type("half a message");

    await open();
    await page.keyboard.type("cookie");
    await expect(popup.getByRole("status")).toHaveText("8 matches in 3 files");
    await expect(popup.locator("mark")).toHaveText(["cookie", "cookie", "cookie", "cookie", "Cookie", "cookie", "COOKIE", "COOKIE"]);
    check(`${theme}: typing lists every line, and one search was made for the word`, (await searches()).join() === "cookie", await searches());

    // Closing gives the keyboard back, also when ⌘K took its place in between.
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
    await expect(composer).toBeFocused();
    await open();
    await page.keyboard.press("Meta+k");
    await expect(palette).toBeFocused();
    await open();
    await page.keyboard.press("Escape");
    await expect(composer).toBeFocused();
    await expect(composer).toHaveText("half a message");

    // A line far down opens there, and the popup comes back as it was left.
    await open();
    check(`${theme}: it opens with its words selected`, await field.evaluate((node) => node.value === "cookie" && node.selectionStart === 0 && node.selectionEnd === 6));
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(selected).toHaveAttribute("data-row", "src/auth/session.ts:121");
    await page.keyboard.press("Enter");
    await expect(popup).toBeHidden();
    await expect(editor.getByText("return COOKIE_NAME;")).toBeInViewport();
    await open();
    await expect(selected).toHaveAttribute("data-row", "src/auth/session.ts:121");
    await page.keyboard.press("Escape");

    // The words that are selected are looked for instead.
    await editor.getByText("serializeSession").dblclick();
    await open();
    await expect(field).toHaveValue("serializeSession");
    await expect(popup.getByRole("status")).toHaveText("2 matches in 2 files");

    // A click on a line opens it.
    await popup.getByText("const cookie = serializeSession(session);").click();
    await expect(popup).toBeHidden();
    await expect(editor.getByText("Safari drops a cookie")).toBeInViewport();

    // ⌘P finds names. It passes a word that is in none of them on.
    await page.keyboard.press("Meta+p");
    await expect(palette).toBeFocused();
    await page.keyboard.type("thirty");
    await expect(page.getByText("No file has this name")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(field).toHaveValue("thirty");
    await expect(selected).toHaveAttribute("data-row", "docs/sign-in.md:4");
    await page.keyboard.press("Escape");

    // So does the search of the Files tab.
    await page.getByRole("button", { name: "Search files", exact: true }).click();
    await page.keyboard.type("safari");
    await expect(page.getByRole("button", { name: /^Search text in files for “safari”/ })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(field).toHaveValue("safari");
    await expect(selected).toHaveAttribute("data-row", "src/auth/callback.ts:1");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("textbox", { name: "Search workspace files" })).toBeFocused();
  }
  check("no page errors", errors.length === 0, errors);
}
