import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
let browser: Browser;
let url: string;

beforeAll(async () => {
  server = await createServer({
    mode: "ui-smoke", cacheDir: "node_modules/.vite-code-font-test", logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0] + "apps/desktop/src/renderer/harnesses/harness-appearance.html";
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

it("updates code in both windows, including the shadow diff and terminal, while preserving labels", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url, { timeout: 120_000 });
  await page.getByText("Code theme", { exact: true }).waitFor();
  const other = await context.newPage();
  await other.goto(url);
  const surfaces = [".font-code", "pre code", ".zeros-agent-md code", ".cm-line", "[data-line]", ".xterm-rows span"];
  const styles = () => Promise.all(surfaces.map(selector => other.locator(selector).first().evaluate(node => {
    const css = getComputedStyle(node);
    return [css.fontFamily, css.fontVariantLigatures, css.fontSynthesis];
  })));
  await expect.poll(async () => (await styles()).every(([name, features, synthesis]) =>
    name.startsWith('"Geist Mono Variable"') && features === "none" && synthesis !== "none")).toBe(true);
  const editorWidth = () => other.evaluate(() => (window as unknown as { editorWidth(): number }).editorWidth());
  await other.locator(".cm-line").first().scrollIntoViewIfNeeded();
  const checkStack = async () => {
    const stacks = await styles();
    expect(stacks.at(-1)![0]).toBe(`${stacks[0][0]}, "Symbols Nerd Font Mono"`);
  };
  await checkStack();
  const trigger = page.getByRole("combobox", { name: "Code font" });
  await trigger.press("Enter");
  await page.getByRole("option", { name: "Source Code Pro" }).click();
  await expect.poll(async () => (await styles()).every(([name, features, synthesis]) =>
    name.startsWith('"Source Code Pro"') && features === "none" && synthesis === "none")).toBe(true);
  expect(await other.locator("kbd").evaluate(node => getComputedStyle(node).fontFamily)).not.toContain("Source Code Pro");
  await checkStack();
  await other.evaluate(() => document.fonts.ready);
  const measured = await editorWidth();
  await other.reload();
  await expect.poll(async () => (await styles())[0][0]).toContain("Source Code Pro");
  await other.locator(".cm-line").first().scrollIntoViewIfNeeded();
  await expect.poll(editorWidth).toBeCloseTo(measured);
  await trigger.click();
  await page.getByRole("option", { name: "Geist Mono" }).click();
  await expect.poll(async () => (await styles()).every(([name,, synthesis]) =>
    !name.includes("Source Code Pro") && synthesis !== "none")).toBe(true);
  await context.close();
}, 180_000);

it("retries a failed lookup and retains a missing choice", async () => {
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem("zeros.appearance.codeFont", JSON.stringify({ v: 1, family: "Absent Mono" })));
  await page.goto(url + "?failed");
  await page.getByText("Couldn't load the fonts on this Mac.").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByText("Absent Mono isn't on this Mac. Geist Mono is used.").waitFor();
  const trigger = page.getByRole("combobox", { name: "Code font" });
  expect(await trigger.textContent()).toContain("Absent Mono");
  await trigger.click();
  expect(await page.getByRole("option").first().textContent()).toContain("Geist Mono");
  await page.keyboard.press("Escape");
  await page.close();
}, 60_000);

it("rechecks a missing family on open without clearing the saved choice", async () => {
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem("zeros.appearance.codeFont", JSON.stringify({ v: 1, family: "Returning Mono" })));
  await page.goto(url);
  await page.getByText("Returning Mono isn't on this Mac. Geist Mono is used.").waitFor();
  const preview = page.locator(".zeros-agent-md code");
  const font = () => preview.evaluate(node => getComputedStyle(node).fontFamily);
  expect(await font()).toMatch(/^"Geist Mono Variable"/);
  await page.evaluate(() => {
    window.__ZEROS_NATIVE__!.invoke = async <T>() => ["Returning Mono"] as T;
  });
  await page.getByRole("combobox", { name: "Code font" }).click();
  await expect.poll(font).toMatch(/^"Returning Mono"/);
  await page.keyboard.press("Escape");
  await page.close();
}, 60_000);
