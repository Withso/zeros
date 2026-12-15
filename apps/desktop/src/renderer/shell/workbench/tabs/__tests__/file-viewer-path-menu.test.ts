// @vitest-environment jsdom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { PathBreadcrumbs } from "../file-viewer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom lacks the visibility check the menu's anchor uses.
Element.prototype.checkVisibility ??= () => true;

let root: Root | null = null;
let host: HTMLElement | null = null;

async function render(props: { path: string; cwd?: string }) {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(PathBreadcrumbs, props)));
}

async function rightClickName() {
  const name = [...host!.querySelectorAll("span")].find((span) => span.textContent === "app.ts")!;
  await act(async () => {
    name.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 4, clientY: 4 }));
  });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe("viewer header file name", () => {
  it("opens the file menu on right-click", async () => {
    await render({ path: "src/app.ts", cwd: "/Users/me/zeros/feature" });
    await rightClickName();
    const menu = document.querySelector('[aria-label="File actions"]');
    expect(menu?.textContent).toContain("Copy path");
    expect(menu?.textContent).toContain("Copy relative path");
  });

  it("stays display-only without a workspace folder", async () => {
    await render({ path: "src/app.ts" });
    await rightClickName();
    expect(document.querySelector('[aria-label="File actions"]')).toBeNull();
  });
});
