import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { CustomizeIcon } from "../../shared/ui/customize-icon";

const source = (path: string) => readFileSync(resolve(process.cwd(), "apps/desktop/src/renderer", path), "utf8");

it("draws Customize's glyph filled with the current colour", () => {
  const svg = renderToStaticMarkup(createElement(CustomizeIcon, { className: "size-4", strokeWidth: 1.5 }));
  expect(svg).toContain('viewBox="0 0 16 16"');
  expect(svg).toContain('fill="currentColor"');
  expect(svg).toContain('aria-hidden="true"');
  expect(svg).toContain('class="size-4"');
  expect(svg).not.toContain("stroke");
  expect(svg.match(/<path /g)).toHaveLength(4);
  expect(svg).toContain('fill-rule="evenodd"');
});

// Arun, 17 Dec: Customize and the composer's Tools trigger share one glyph.
it.each([
  ["shell/shell-rail.tsx", "<CustomizeIcon />"],
  ["shell/shell-tab-strip.tsx", 'customize: { label: "Customize", icon: CustomizeIcon }'],
  ["shell/command-palette.tsx", "customize: CustomizeIcon,"],
  ["features/agent/composer-tools.tsx", "<CustomizeIcon />"],
])("%s shows Customize with the shared glyph", (path, use) => {
  const text = source(path);
  expect(text).toMatch(/from "(\.\.\/)+shared\/ui\/customize-icon"/);
  expect(text).toContain(use);
  expect(text).not.toMatch(/\b(Blocks|SlidersHorizontal|Wrench)\b/);
});
