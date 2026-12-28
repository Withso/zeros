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
    const stack = await other.locator(".font-code").first().evaluate(el => getComputedStyle(el).fontFamily);
    // xterm replaces row spans during a redraw. Read the output and its
    // current face in one browser task so we never measure a detached span.
    await expect.poll(() => other.locator(".xterm-rows").first().evaluate(rows => {
      const glyph = rows.querySelector("span");
      return [rows.textContent?.trim(), glyph && getComputedStyle(glyph).fontFamily];
    })).toEqual(["\uE0B0 i => i === 1", `${stack}, "Symbols Nerd Font Mono"`]);
  };
  await checkStack();
  const trigger = page.getByRole("combobox", { name: "Code font" });
  await trigger.press("Enter");
  await page.getByRole("option", { name: "Source Code Pro" }).click();
  await expect.poll(async () => (await styles()).every(([name, features, synthesis]) =>
    name.startsWith('"Source Code Pro"') && features === "none" && synthesis === "none")).toBe(true);
  expect(await other.locator("kbd").evaluate(node => getComputedStyle(node).fontFamily)).not.toContain("Source Code Pro");
  await checkStack();
  const labels = await other.evaluate(() => {
    const field = document.createElement("textarea");
    field.className = "font-mono";
    document.body.append(field);
    return [field, document.querySelector("kbd")!].map(node => getComputedStyle(node).fontVariantLigatures);
  });
  expect(labels).toEqual(["none", "none"]);
  const linked = await other.locator(".zeros-agent-md code").evaluate(code => {
    const inlineSize = getComputedStyle(code).fontSize;
    const link = document.createElement("a");
    code.replaceWith(link);
    link.append(code);
    const style = getComputedStyle(code);
    return [style.fontFamily, style.fontVariantLigatures, style.color === getComputedStyle(link).color,
      inlineSize, style.fontSize];
  });
  expect(linked).toEqual([expect.stringContaining("Source Code Pro"), "none", true, "13px", "13px"]);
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
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(() => localStorage.setItem("zeros.appearance.codeFont", JSON.stringify({ v: 1, family: "Returning Mono" })));
  await page.goto(url);
  await page.getByText("Returning Mono isn't on this Mac. Geist Mono is used.").waitFor();
  const other = await context.newPage();
  await other.goto(url);
  const missing = other.getByText("Returning Mono isn't on this Mac. Geist Mono is used.");
  await missing.waitFor();
  const preview = other.locator(".zeros-agent-md code");
  const font = () => preview.evaluate(node => getComputedStyle(node).fontFamily);
  expect(await font()).toMatch(/^"Geist Mono Variable"/);
  await page.evaluate(() => {
    window.__ZEROS_NATIVE__!.invoke = async <T>() => ["Returning Mono"] as T;
  });
  await page.getByRole("combobox", { name: "Code font" }).click();
  await expect.poll(font).toMatch(/^"Returning Mono"/);
  expect(await missing.count()).toBe(0);
  await expect.poll(() => other.locator(".xterm-rows").first().evaluate(el => getComputedStyle(el).fontFamily))
    .toMatch(/^"Returning Mono"/);
  await page.keyboard.press("Escape");
  await context.close();
}, 60_000);

it("ellipsizes a long family and shows its full name on hover", async () => {
  const page = await browser.newPage();
  const family = "Absent Mono With A Very Long Family Name";
  await page.addInitScript(name => localStorage.setItem("zeros.appearance.codeFont", JSON.stringify({ v: 1, family: name })), family);
  await page.goto(url);
  const trigger = page.getByRole("combobox", { name: "Code font" });
  await trigger.hover();
  expect(await trigger.getAttribute("title")).toBe(family);
  expect(await trigger.evaluate(el => [...el.querySelectorAll("span")].some(span =>
    span.scrollWidth > span.clientWidth && getComputedStyle(span).textOverflow === "ellipsis"))).toBe(true);
  await page.close();
}, 60_000);
