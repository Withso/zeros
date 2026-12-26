// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";

import { FilePathLabel } from "../review-shared-components";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const folders = () => [...host.querySelectorAll("[data-slot=truncate-start]")].map((node) => node.textContent);
const names = () => [...host.querySelectorAll("[data-file-name]")];

it("shortens the folder from its start and never the name before it", () => {
  act(() => root.render(createElement(FilePathLabel, { path: "apps/shop/src/payment/index.ts" })));
  expect(host.textContent).toBe("apps/shop/src/payment/index.ts");
  expect(folders()).toEqual(["apps/shop/src/payment/"]);
  expect(names().map((node) => node.textContent)).toEqual(["index.ts"]);
  expect(names()[0]!.className).toContain("shrink-0");
});

it("keeps both names of a renamed file", () => {
  act(() => root.render(createElement(FilePathLabel, { path: "src/session/Dialog.tsx", oldPath: "src/legacy/Modal.tsx" })));
  expect(host.textContent).toBe("src/legacy/Modal.tsx→src/session/Dialog.tsx");
  expect(names().map((node) => node.textContent)).toEqual(["Modal.tsx", "Dialog.tsx"]);
});

it("names a file once when only its folder changed", () => {
  act(() => root.render(createElement(FilePathLabel, { path: "src/session/Dialog.tsx", oldPath: "src/legacy/Dialog.tsx" })));
  expect(folders()).toEqual(["src/legacy/", "src/session/"]);
  expect(names().map((node) => node.textContent)).toEqual(["Dialog.tsx"]);
});

it("shows an edited file's path once, though its patch names it twice", () => {
  act(() => root.render(createElement(FilePathLabel, { path: "docs/README.md", oldPath: "docs/README.md" })));
  expect(host.textContent).toBe("docs/README.md");
});

it("shortens a very long name without a folder at its end", () => {
  act(() => root.render(createElement(FilePathLabel, { path: "a-very-long-name.spec.ts" })));
  expect(folders()).toEqual([]);
  expect(names()[0]!.className).toContain("max-w-full");
  expect(names()[0]!.className).toContain("truncate");
});
