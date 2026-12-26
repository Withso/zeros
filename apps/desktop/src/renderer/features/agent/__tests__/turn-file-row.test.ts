// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";

import { TooltipProvider } from "@/renderer/shared/ui/primitives";
import { TurnFileRow } from "../turn-footer";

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

const show = (path: string) =>
  act(() =>
    root.render(
      createElement(TooltipProvider, null,
        createElement(TurnFileRow, {
          file: { path, additions: 2, deletions: 1 },
          workspaceId: null, turnId: "turn", chatId: "chat",
        } as unknown as Parameters<typeof TurnFileRow>[0])),
    ),
  );
const folder = () => host.querySelector("[data-slot=truncate-start]");

it("shows the folder behind the name, so two files with one name differ", () => {
  show("apps/shop/src/payment/index.ts");
  expect(folder()?.textContent).toBe("apps/shop/src/payment");
  const name = folder()!.previousElementSibling!;
  expect(name.textContent).toBe("index.ts");
  expect(name.className).toContain("shrink-0");
});

it("shows only the name of a file without a folder", () => {
  show("README.md");
  expect(host.textContent).toContain("README.md");
  expect(folder()).toBeNull();
});
