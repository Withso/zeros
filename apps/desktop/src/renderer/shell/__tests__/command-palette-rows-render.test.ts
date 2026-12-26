// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandPalette, type CommandPaletteProps } from "../command-palette";
import {
  actionPaletteEntries,
  chatPaletteEntries,
  filePaletteEntries,
  messagePaletteEntries,
  paletteCapabilities,
  workspacePaletteEntries,
  type PaletteEntry,
} from "../command-palette-model";
import type { Workspace } from "../../platform/git";
import type { ChatThread } from "../../state/store";
import { SlashCommandPicker } from "../../features/agent/slash-command-picker";
import { TooltipProvider } from "../../shared/ui/primitives/tooltip";
import { labelMatchIndexes, nameMatchIndexes } from "../../shared/lib/name-match";

vi.mock("../../config/release-channel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/release-channel")>()),
  isFeatureEnabled: (feature: string) => feature !== "unified-workspaces",
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  return act(async () => root.render(createElement(TooltipProvider, null, element)));
}

function palette(entries: PaletteEntry[], props: Partial<CommandPaletteProps> = {}) {
  return mount(
    createElement(CommandPalette, {
      entries,
      query: "",
      onQueryChange: () => {},
      category: "all",
      onCategoryChange: () => {},
      workspaceFilter: "active",
      onWorkspaceFilterChange: () => {},
      onDismiss: () => {},
      onSelect: () => true,
      ...props,
    }),
  );
}

const bold = () => [...document.querySelectorAll("[data-match]")].map((node) => node.textContent);

function workspace(id: string, overrides: Partial<Workspace> = {}): Workspace {
  return {
    id,
    repoSlug: "example/repo",
    repoRoot: "/repo",
    branch: id,
    baseBranch: "main",
    path: `/repo/${id}`,
    status: "in-progress",
    createdAt: Date.now() - 3 * 3_600_000,
    archivedAt: null,
    stashRef: null,
    prNumber: null,
    prState: null,
    prUrl: null,
    agentId: null,
    lastActiveAt: null,
    ...overrides,
  };
}

describe("matched letters", () => {
  it("follows the palette's name tiers", () => {
    expect(nameMatchIndexes("chat", "new chat")).toEqual([4, 5, 6, 7]);
    expect(nameMatchIndexes("nc", "new chat")).toEqual([0, 4]);
    expect(nameMatchIndexes("zz", "new chat")).toBeNull();
    expect([...labelMatchIndexes("open set", "Open Settings")]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect([...labelMatchIndexes("set open", "Open Settings")].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 5, 6, 7]);
    expect(labelMatchIndexes("", "Open Settings").size).toBe(0);
  });

  it("bolds the matched letters of palette labels and file paths", async () => {
    const actions = actionPaletteEntries(
      paletteCapabilities({
        workspace: null,
        folder: null,
        onWorkspacePage: false,
        loading: false,
        localOwner: true,
        native: false,
        cloudCanEdit: false,
        createWorkspace: false,
        terminalAgents: false,
        activeFile: false,
        activeChat: false,
        feedback: false,
        chatSteps: false,
      }),
    );
    await palette(actions, { query: "settin" });
    expect(bold()).toContain("Settin");
    cleanup?.();
    const files = filePaletteEntries("/repo/w", ["src/chat-title.ts"], "chtit", []);
    await palette(files, { query: "chtit" });
    expect(bold().join("")).toBe("chtit");
  });

  it("bolds only whole words in a chat's name, and none it wasn't found by", async () => {
    const row = workspace("card-payments");
    const chat = (title: string) => ({ id: title, folder: row.path, title, agentName: "Claude", createdAt: 1, updatedAt: 1 }) as ChatThread;
    const bolded = async (title: string, query: string) => {
      cleanup?.();
      await palette(chatPaletteEntries([chat(title)], [row], [row], 2), { category: "chats", query });
      expect(document.querySelectorAll("[cmdk-item]")).toHaveLength(1);
      return bold();
    };
    expect(await bolded("Let’s talk", "lets talk")).toEqual(["Let’s talk"]);
    expect(await bolded("Lets talk", "let's")).toEqual(["Lets"]);
    expect(await bolded("Check labels and update dates", "claude")).toEqual([]);
    expect(await bolded("Check labels and update dates", "claude labels")).toEqual(["labels"]);
    cleanup?.();
    const found = chat("Check labels and update dates");
    const messages = messagePaletteEntries([{ chatId: found.id, msgId: "m", line: "Ask claude", createdAt: 1 }], [found], [row], [row]);
    await palette(messages, { category: "chats", query: "claude" });
    expect(document.querySelectorAll("[cmdk-item]")).toHaveLength(1);
    expect(bold()).toEqual([]);
  });

  it("shows plain text with no query", async () => {
    await palette(workspacePaletteEntries([workspace("alpha")], [], "active"));
    expect(bold()).toEqual([]);
  });

  it("bolds the matched run of / command names", async () => {
    await mount(
      createElement(SlashCommandPicker, {
        commands: [{ name: "review-pr", description: "Review" }],
        query: "pr",
        slashTab: "all",
        onTab: () => {},
        highlightIndex: 0,
        onHover: () => {},
        onPick: () => {},
      }),
    );
    expect(bold()).toEqual(["pr"]);
  });
});

describe("workspace rows", () => {
  it("draw the PR mark and the age", async () => {
    await palette(
      workspacePaletteEntries(
        [workspace("alpha", { prNumber: 12345, prState: "ready", prUrl: "https://x/12345" })],
        [],
        "active",
      ),
    );
    const row = document.querySelector("[cmdk-item]")!;
    expect(row.textContent).toContain(`#${12345}`);
    expect(row.querySelector("time")?.textContent).toBe("3h");
  });

  it("unarchive an archived row with ⌘Enter, named in the footer", async () => {
    const onSecondarySelect = vi.fn(() => true);
    const onSelect = vi.fn(() => true);
    const onDismiss = vi.fn();
    const entries = workspacePaletteEntries(
      [workspace("old", { archivedAt: Date.now() - 1000 })],
      [],
      "archived",
    );
    await palette(entries, { category: "workspaces", workspaceFilter: "archived", onSecondarySelect, onSelect, onDismiss });
    expect(document.body.textContent).toContain("Unarchive");
    const input = document.querySelector<HTMLInputElement>("[aria-label='Search commands']")!;
    const event = new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true });
    await act(async () => {
      input.dispatchEvent(event);
    });
    expect(onSecondarySelect).toHaveBeenCalledWith(entries[0]);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onDismiss).toHaveBeenCalled();
  });

  it("open an active row on ⌘Enter, with no Unarchive hint", async () => {
    const onSecondarySelect = vi.fn(() => true);
    const onSelect = vi.fn(() => true);
    const entries = workspacePaletteEntries([workspace("live")], [], "active");
    await palette(entries, { onSecondarySelect, onSelect });
    expect(document.body.textContent).not.toContain("Unarchive");
    const input = document.querySelector<HTMLInputElement>("[aria-label='Search commands']")!;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(onSecondarySelect).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledWith(entries[0]);
  });
});

it("says that some chats on other computers weren't searched, only when it is so", async () => {
  await palette([], { query: "orchid", chatsElsewhere: true });
  expect(document.querySelector("[role=status]")?.textContent).toBe("No results found. Some chats on other computers weren’t searched.");
  cleanup?.();
  await palette([], { query: "orchid" });
  expect(document.querySelector("[role=status]")?.textContent).toBe("No results found.");
});
