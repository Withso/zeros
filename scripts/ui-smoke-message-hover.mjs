import { expect } from "@playwright/test";

const intersects = (a, b) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** Every message's hover popup sits above its own message and covers no text:
 * not its own, nor a neighbour's (the prompt bubble above an answer). */
export async function runMessageHoverSmoke({ page, check, harnessBase }) {
  await page.goto(`${harnessBase}/harness-message-hover.html`);
  const transcript = page.locator("#message-hover-transcript");
  await expect(transcript.locator("[data-agent-message]")).toHaveCount(4);
  const owners = [
    ...(await transcript.locator(".zeros-agent-turn-prompt").all()).map((owner) => ({ owner, kind: "prompt" })),
    ...(await transcript.locator("[data-agent-message]").all()).map((owner) => ({ owner, kind: "agent" })),
  ];
  for (const [index, { owner, kind }] of owners.entries()) {
    await owner.locator(kind === "prompt" ? "[data-user-bubble]" : "p, li").first().hover();
    const toolbar = owner.locator('[data-message-hover-actions] [role="toolbar"]');
    await expect(toolbar).toBeVisible();
    await expect(owner.locator("[data-message-hover-actions]")).toHaveCSS("opacity", "1");
    const geometry = await owner.evaluate((element) => {
      const popup = element.querySelector("[data-message-hover-actions] [role='toolbar']");
      const rect = (r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
      const text = [], own = [];
      const walker = document.createTreeWalker(document.getElementById("message-hover-transcript"), NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent.trim() || node.parentElement.closest("[data-message-hover-actions]")) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) {
          text.push({ ...rect(r), text: node.textContent.slice(0, 40) });
          if (element.contains(node)) own.push(r.top);
        }
      }
      return { popup: rect(popup.getBoundingClientRect()), ownTop: Math.min(...own), text };
    });
    if (process.env.MESSAGE_HOVER_SHOTS) await page.screenshot({ path: `${process.env.MESSAGE_HOVER_SHOTS}/hover-${index}.png` });
    const covered = geometry.text.filter((line) => intersects(geometry.popup, line)).map((line) => line.text);
    expect(covered, `${kind} ${index} popup covers text`).toEqual([]);
    expect(geometry.popup.bottom, `${kind} ${index} popup sits above its message`).toBeLessThanOrEqual(geometry.ownTop + 0.5);
    await page.mouse.move(0, 0);
  }
  check("message hover popups sit above their message and cover no transcript text", true);
  await checkTableCopy({ page, check, harnessBase });
}

/** A table's copy button covers no words, stays put while the table scrolls sideways, and works from the keyboard. */
async function checkTableCopy({ page, check, harnessBase }) {
  await page.goto(`${harnessBase}/harness-message-hover.html?tables`);
  await page.evaluate(() => {
    window.copied = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { window.copied.push(text); } } });
  });
  const tables = page.locator(".zeros-md-table");
  await expect(tables).toHaveCount(4);
  for (const [index, table] of (await tables.all()).entries()) {
    const toolbar = table.getByRole("toolbar", { name: "Table actions" });
    await expect(toolbar).toHaveCSS("opacity", "0");
    await table.locator("td").first().hover();
    await expect(toolbar).toHaveCSS("opacity", "1");
    const { button, scrolled, view, covered } = await table.evaluate((element) => {
      const rect = (target) => { const { left, right, top, bottom } = target.getBoundingClientRect(); return { left, right, top, bottom }; };
      const bar = element.querySelector("[role='toolbar']");
      const scroller = element.querySelector(".zeros-md-table-wrap");
      const message = element.closest("[data-agent-message]");
      const others = [{ text: "the message's bar", ...rect(message.querySelector("[data-message-hover-actions] [role='toolbar']")) }];
      const button = rect(bar);
      const readText = () => {
        const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const box of range.getClientRects()) others.push({ text: node.textContent, left: box.left, right: box.right, top: box.top, bottom: box.bottom });
        }
      };
      readText();
      scroller.scrollLeft = scroller.scrollWidth;
      readText();
      const scrolled = { by: scroller.scrollLeft, ...rect(bar) };
      const hit = document.elementFromPoint((button.left + button.right) / 2, button.top + 1);
      return { button, scrolled, view: rect(scroller), covered: others.filter((other) =>
        other.left < button.right && button.left < other.right && other.top < button.bottom && button.top < other.bottom)
        .map((other) => other.text).concat(bar.contains(hit) ? [] : "clipped") };
    });
    expect(covered, `table ${index}'s copy button covers words, another tool, or is cut off`).toEqual([]);
    expect(scrolled.by > 0, `table ${index} scrolls sideways`).toBe(index === 0);
    expect(scrolled.left).toBe(button.left);
    expect(button.right).toBeLessThanOrEqual(view.right);
    await page.mouse.move(0, 0);
    await expect(toolbar).toHaveCSS("opacity", "0");
    await toolbar.getByRole("button", { name: "Copy table" }).focus();
    await expect(toolbar).toHaveCSS("opacity", "1");
    await page.keyboard.press("Enter");
    await expect(toolbar.getByRole("button", { name: "Copied" })).toBeVisible();
    await toolbar.getByRole("button").blur();
  }
  const copied = await page.evaluate(() => window.copied);
  expect(copied.map((text) => text.split("\n")[0].split(" | ").length)).toEqual([9, 2, 2, 2]);
  expect(copied[2]).toBe("| Case | Result |\n| --- | --- |\n| Row value 1 | Row value 2 |");
  check("a table's copy button covers no words, stays in view and copies the table's Markdown", true);
}
