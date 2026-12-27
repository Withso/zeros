import { expect } from "@playwright/test";

/** Contrast of a row's first and last words on the fill that is really behind them, once transitions have ended. */
const readRowText = row => row.evaluate(async button => {
  await Promise.all(button.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {})));
  const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  // Painting every fill from the page down blends the translucent ones too.
  const paint = color => { context.fillStyle = color; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3); };
  const fills = [];
  for (let element = button; element; element = element.parentElement) fills.unshift(getComputedStyle(element).backgroundColor);
  paint("white");
  const under = fills.map(paint).at(-1);
  const luminance = color => color.map(value => value / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  const words = [...button.querySelectorAll("span")].filter(span => !span.querySelector("span") && !span.closest("[aria-hidden=true]") && span.textContent.trim());
  const [name, hint] = [words[0], words.at(-1)].map(span => {
    const color = paint(getComputedStyle(span).color);
    paint(`rgb(${under})`);
    const [light, dark] = [luminance(color), luminance(under)].sort((a, b) => b - a);
    return { color: String(color), contrast: Math.round((light + 0.05) / (dark + 0.05) * 100) / 100 };
  });
  return { fill: String(under), name, hint };
});

/** A row's small text lifts with the row's hover fill, so it stays readable there, and only there. */
export async function measureLinkRowHint(page, row) {
  const read = () => readRowText(row);
  await page.mouse.move(1, 1);
  const rest = await read();
  await row.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(row).toBeFocused();
  const focus = await read();
  await row.hover();
  const both = await read();
  await row.blur();
  const hover = await read();
  await page.mouse.move(1, 1);
  const left = await read();
  return { rest, focus, hover, both, left };
}

export async function expectLinkRowHintReadable(page, row) {
  for (const theme of ["dark", "light"]) {
    const before = await page.evaluate(value => {
      const root = document.documentElement, old = root.dataset.theme;
      root.dataset.theme = value;
      return old;
    }, theme);
    const { rest, focus, hover, both, left } = await measureLinkRowHint(page, row);
    expect(hover.fill).not.toBe(rest.fill);
    for (const state of [rest, focus, hover, both, left]) expect(state.hint.contrast, `${theme} ${JSON.stringify({ rest, hover })}`).toBeGreaterThanOrEqual(4.5);
    expect(both).toEqual(hover);
    // Without the pointer the hint keeps its quieter color, also with keyboard focus.
    expect([focus, left]).toEqual([rest, rest]);
    expect(hover.name.color).toBe(rest.name.color);
    await page.evaluate(old => { if (old) document.documentElement.dataset.theme = old; else delete document.documentElement.dataset.theme; }, before);
  }
}

/** A list row that opens its details beside it: all its words stay readable on the hover fill and on the fill of an
 * open row, and look as before at rest. `open` opens it and returns when its details show; without it, it is open already. */
export async function expectListRowTextReadable(page, row, { open, dim = false, opens = true } = {}) {
  const pairs = [];
  for (const theme of ["dark", "light"]) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    const readable = (state, what) => { for (const word of [state.name, state.hint]) expect(word.contrast, `${theme} ${what}`).toBeGreaterThanOrEqual(4.5); };
    let rest;
    if (open || !opens) {
      const states = await measureLinkRowHint(page, row);
      rest = states.rest;
      for (const what of ["rest", "focus", "hover", "both", "left"]) readable(states[what], what);
      expect(states.hover.fill).not.toBe(rest.fill);
      expect([states.focus, states.left]).toEqual([rest, rest]);
      expect(states.hover.name.color === rest.name.color).toBe(!dim);
      pairs.push([theme, "hover", states.hover.hint.contrast]);
    }
    if (!opens) continue;
    await open?.();
    await page.mouse.move(1, 1);
    const selected = await readRowText(row);
    await row.hover({ position: { x: 40, y: 12 } });
    const both = await readRowText(row);
    readable(selected, "open");
    expect(both).toEqual(selected);
    if (rest) expect(selected.fill).not.toBe(rest.fill);
    pairs.push([theme, "open", selected.hint.contrast]);
    if (open) {
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
    }
  }
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  return pairs;
}
