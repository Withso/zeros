import { describe, expect, it, vi } from "vitest";
import {
  connectSettingsHistory,
  recordSettingsPage,
  replaceSettingsPage,
  showSettingsPage,
  startSettingsHistory,
  stepSettingsHistory,
  useSettingsHistory,
  type SettingsHistory,
} from "../settings-navigation-history";

describe("recordSettingsPage", () => {
  it("pushes a new page and drops the pages ahead", () => {
    const start = { entries: ["general", "appearance", "models"], index: 1 };
    expect(recordSettingsPage(start, "git")).toEqual({
      entries: ["general", "appearance", "git"],
      index: 2,
    });
  });

  it("keeps the history when the page is already shown", () => {
    const start = { entries: ["general"], index: 0 };
    expect(recordSettingsPage(start, "general")).toBe(start);
  });

  it("keeps the last 50 pages", () => {
    let history: SettingsHistory = { entries: [], index: -1 };
    for (let n = 0; n < 60; n += 1) history = recordSettingsPage(history, `page-${n}`);
    expect(history.entries).toHaveLength(50);
    expect(history.entries[0]).toBe("page-10");
    expect(history.index).toBe(49);
  });
});

describe("stepSettingsHistory", () => {
  it("steps through the pages and leaves Settings from the first one", () => {
    const open = vi.fn((page: string) => showSettingsPage(page));
    const leave = vi.fn();
    const disconnect = connectSettingsHistory({ open, leave });
    startSettingsHistory("general");
    showSettingsPage("appearance");
    showSettingsPage("models");

    expect(stepSettingsHistory(-1)).toBe(true);
    expect(open).toHaveBeenLastCalledWith("appearance");
    expect(stepSettingsHistory(1)).toBe(true);
    expect(open).toHaveBeenLastCalledWith("models");
    expect(stepSettingsHistory(1)).toBe(false);

    stepSettingsHistory(-1);
    stepSettingsHistory(-1);
    expect(leave).not.toHaveBeenCalled();
    expect(stepSettingsHistory(-1)).toBe(true);
    expect(leave).toHaveBeenCalledTimes(1);
    disconnect();
    expect(stepSettingsHistory(-1)).toBe(false);
  });

  it("exports a hook", () => {
    expect(typeof useSettingsHistory).toBe("function");
  });
});

describe("replaceSettingsPage", () => {
  const visit = (...pages: string[]) => { startSettingsHistory(pages[0]!); for (const page of pages.slice(1)) showSettingsPage(page); };
  const step = (direction: -1 | 1) => { const open = vi.fn(), disconnect = connectSettingsHistory({ open, leave: () => open("left") }); stepSettingsHistory(direction); disconnect(); return open.mock.calls[0]?.[0]; };
  const back = () => step(-1), forward = () => step(1);

  it("takes a page that is gone out of the way back", () => {
    visit("general", "gone", "models", "gone");
    replaceSettingsPage("gone", "agents");
    expect(back()).toBe("models");
    expect(back()).toBe("general");
  });

  it("doesn't list the page shown instead twice, and leaves from it when nothing came before", () => {
    visit("agents", "gone");
    replaceSettingsPage("gone", "agents");
    expect(back()).toBe("left");
    visit("gone");
    replaceSettingsPage("gone", "agents");
    expect(back()).toBe("left");
  });

  it("changes nothing for a page that was not visited", () => {
    visit("general", "models");
    replaceSettingsPage("gone", "agents");
    expect(back()).toBe("general");
  });

  it("keeps the pages ahead when Back reaches a page that is gone", () => {
    visit("general", "gone", "appearance", "models");
    back(); back();
    replaceSettingsPage("gone", "agents");
    showSettingsPage("agents");
    expect([forward(), forward(), forward()]).toEqual(["appearance", "models", undefined]);
    expect([back(), back(), back(), back()]).toEqual(["appearance", "agents", "general", "left"]);
  });

  it("takes the page that is gone out of the way forward too, without the same page twice in a row", () => {
    visit("agents", "gone", "agents", "appearance", "gone", "appearance", "gone");
    for (let n = 0; n < 5; n += 1) back();
    replaceSettingsPage("gone", "agents");
    expect([forward(), forward()]).toEqual(["appearance", undefined]);
    expect([back(), back()]).toEqual(["agents", "left"]);
  });

  it("still drops the pages ahead when another page is chosen after it", () => {
    visit("general", "gone", "appearance");
    back();
    replaceSettingsPage("gone", "agents");
    showSettingsPage("models");
    expect(forward()).toBeUndefined();
    expect([back(), back()]).toEqual(["agents", "general"]);
  });
});
