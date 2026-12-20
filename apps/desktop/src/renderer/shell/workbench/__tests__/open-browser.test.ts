import { describe, expect, it } from "vitest";

import { planBrowserOpen } from "../use-open-browser";
import { createBrowserTab, type WorkbenchTab } from "../tab-model";

it("keeps same-port previews separate across agent listeners and human applications", () => {
  const firstSource = { chatId: "chat-a", port: 5173, executionId: "execution-a", portId: "A".repeat(32) };
  const first = createBrowserTab({ url: "http://localhost:5173/", previewSource: firstSource });
  const second = planBrowserOpen([first], first.id, { url: first.url, previewSource: { ...firstSource, executionId: "execution-b", portId: "B".repeat(32) } });
  expect(second?.type).toBe("ADD_WORKBENCH_TAB");
  expect(planBrowserOpen([first], first.id, { url: first.url })?.type).toBe("ADD_WORKBENCH_TAB");
  expect(planBrowserOpen([first], first.id, { url: first.url, previewSource: firstSource })?.type).toBe("ACTIVATE_WORKBENCH_TAB");
});

const filesTab = (): WorkbenchTab => ({
  id: "files-home",
  type: "files",
  title: "Open file",
  fixed: true,
});

describe("planBrowserOpen", () => {
  it("focuses an exact existing page instead of creating a duplicate", () => {
    const browser = createBrowserTab({
      url: "https://example.com/docs",
      title: "Docs",
    });
    expect(
      planBrowserOpen([filesTab(), browser], "files-home", {
        url: "https://example.com/docs",
      }),
    ).toEqual({ type: "ACTIVATE_WORKBENCH_TAB", id: browser.id });
  });

  it("creates a canonical Browser tab for a new safe page", () => {
    expect(
      planBrowserOpen([filesTab()], "files-home", {
        url: "https://example.com",
        title: "Example",
      }),
    ).toMatchObject({
      type: "ADD_WORKBENCH_TAB",
      tab: {
        type: "browser",
        title: "Example",
        url: "https://example.com/",
      },
    });
  });

  it("reveals the active or most-recent Browser for a shortcut open", () => {
    const first = createBrowserTab({ url: "https://one.example" });
    const latest = createBrowserTab({ url: "https://two.example" });
    const tabs = [filesTab(), first, latest];

    expect(planBrowserOpen(tabs, first.id)).toEqual({
      type: "ACTIVATE_WORKBENCH_TAB",
      id: first.id,
    });
    expect(planBrowserOpen(tabs, "files-home")).toEqual({
      type: "ACTIVATE_WORKBENCH_TAB",
      id: latest.id,
    });
  });

  it("rejects non-web, credentialed, and oversized URLs", () => {
    expect(
      planBrowserOpen([], null, { url: "javascript:alert(1)" }),
    ).toBeNull();
    expect(
      planBrowserOpen([], null, {
        url: "https://user:secret@example.com/private",
      }),
    ).toBeNull();
    expect(
      planBrowserOpen([], null, {
        url: `https://example.com/${"x".repeat(8192)}`,
      }),
    ).toBeNull();
  });
});

describe("planBrowserOpen in a cloud workspace", () => {
  const cloudScope =
    "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

  it("neither creates nor brings forward a Browser tab (⇧⌘B, palette, links)", () => {
    expect(planBrowserOpen([filesTab()], "files-home", undefined, cloudScope)).toBeNull();
    const saved = createBrowserTab({ url: "https://example.com/" });
    expect(planBrowserOpen([filesTab(), saved], "files-home", undefined, cloudScope)).toBeNull();
    expect(
      planBrowserOpen([filesTab()], "files-home", { url: "http://localhost:3000/" }, cloudScope),
    ).toBeNull();
  });

  it("keeps Local workspaces opening a Browser tab", () => {
    expect(planBrowserOpen([filesTab()], "files-home", undefined, "/Users/me/app")?.type).toBe(
      "ADD_WORKBENCH_TAB",
    );
    expect(planBrowserOpen([filesTab()], "files-home", undefined, "__ambient__")?.type).toBe(
      "ADD_WORKBENCH_TAB",
    );
  });
});
