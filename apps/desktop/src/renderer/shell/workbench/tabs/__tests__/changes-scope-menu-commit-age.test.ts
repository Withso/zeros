// @vitest-environment jsdom
// Commit rows in the Changes filter show each commit's age, with the hash,
// full date and message in the tooltip. Local and cloud both send authorDate
// in epoch ms.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { Commit } from "@/renderer/platform/git";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/renderer/shared/ui/primitives";
import {
  HistoryItems,
  commitDateLabel,
  commitHistoryRows,
} from "../changes-scope-menu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.useRealTimers();
});

const NOW = Date.UTC(2026, 11, 15, 18, 0);
const commit = (sha: string, message: string, authorDate: number): Commit => ({
  sha,
  abbreviatedSha: sha.slice(0, 7),
  message,
  authorName: "A",
  authorEmail: "a@example.invalid",
  authorDate,
  parents: [],
});

describe("Changes filter commit rows", () => {
  it("shows a muted age and puts the full date in the tooltip", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const commits = [
      commit("aaaaaaaaaa", "Fix the list\n\nBody", NOW - 3 * 3_600_000),
      commit("bbbbbbbbbb", "Older", NOW - 2 * 86_400_000),
      commit("cccccccccc", "Undated", 0),
    ];
    const rows = commitHistoryRows(commits);
    expect(rows[0].detail).toBe(
      `aaaaaaa · ${commitDateLabel(commits[0].authorDate)}\nFix the list\n\nBody`,
    );
    expect(rows[2].detail).toBe("ccccccc · Undated");

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(createElement(
      DropdownMenu, { open: true },
      createElement(DropdownMenuTrigger, null, "Commits"),
      createElement(DropdownMenuContent, null,
        createElement(HistoryItems, {
          rows,
          allLabel: "All Commits",
          allSelected: false,
          bounds: null,
          onAll: () => undefined,
          onRange: () => undefined,
        })),
    )));
    const items = [...document.querySelectorAll('[role="menuitemcheckbox"]')].slice(1);
    expect(items.map((item) => item.textContent)).toEqual([
      "Fix the list3h ago",
      "Older2d ago",
      "Undated",
    ]);
    expect(items[0].getAttribute("title")).toBe(rows[0].detail);
    expect(items[0].querySelector(".text-fg3")?.textContent).toBe("3h ago");
  });
});
