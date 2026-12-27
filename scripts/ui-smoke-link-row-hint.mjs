import { expect } from "@playwright/test";

/** A Settings row's small text lifts with the row's hover fill, so it stays readable there, and only there. */
export async function measureLinkRowHint(page, row) {
  const read = () => row.evaluate(async button => {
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
    const words = [...button.querySelectorAll("span")].filter(span => !span.querySelector("span") && span.textContent.trim());
    const [name, hint] = [words[0], words.at(-1)].map(span => {
      const color = paint(getComputedStyle(span).color);
      paint(`rgb(${under})`);
      const [light, dark] = [luminance(color), luminance(under)].sort((a, b) => b - a);
      return { color: String(color), contrast: Math.round((light + 0.05) / (dark + 0.05) * 100) / 100 };
    });
    return { fill: String(under), name, hint };
  });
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
