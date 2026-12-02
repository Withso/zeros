// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const { open, reveal, workspaces } = vi.hoisted(() => ({
  open: vi.fn(), reveal: vi.fn(async () => {}),
  workspaces: [{ id: "ws-docs", path: "/Users/dev/zeros/workspaces/okit/docs-site" }],
}));
vi.mock("../../../state/use-projects", () => ({ useLiveWorkspaces: () => ({ workspaces }) }));
vi.mock("../../../state/use-open-workspace", () => ({ useOpenWorkspace: () => open }));
vi.mock("../../../platform/app", () => ({ revealInFinder: reveal }));

import { AddedDirectories } from "../added-directories";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement | null = null;
afterEach(() => { host?.remove(); host = null; open.mockClear(); reveal.mockClear(); });

async function render(dirs: string[]) {
  host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(TooltipProvider, null, createElement(AddedDirectories, { dirs, onRemove: () => {} }))));
  return host;
}

describe("linked workspace chips", () => {
  it("open the linked workspace when it is a known workspace", async () => {
    const el = await render(["/Users/dev/zeros/workspaces/okit/docs-site"]);
    const name = el.querySelector<HTMLButtonElement>("button[aria-label^='Open docs-site']")!;
    await act(async () => name.click());
    expect(open).toHaveBeenCalledWith(workspaces[0]);
  });

  it("reveal any other Local folder in Finder", async () => {
    const el = await render(["/Users/dev/notes"]);
    await act(async () => el.querySelector<HTMLButtonElement>("button[aria-label^='Open notes']")!.click());
    expect(reveal).toHaveBeenCalledWith("/Users/dev/notes", { open: true });
  });

  it("stay plain text for an unknown cloud folder", async () => {
    const el = await render(["cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/docs"]);
    expect(el.querySelector("button[aria-label^='Open docs']")).toBeNull();
  });
});
