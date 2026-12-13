import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

const stored = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => void stored.set(key, String(value)),
  removeItem: (key: string) => void stored.delete(key),
  clear: () => stored.clear(),
};

import {
  clearFirstTerminalLanding,
  firstPanelKindOf,
  firstPanelOwner,
  hasFirstTerminalLanding,
  LOCAL_FIRST_PANEL_OWNER,
  observeFirstPanelChoice,
  peekFirstWorkbenchPanel,
  recordFirstWorkbenchPanel,
  requestFirstTerminalLanding,
  resetFirstPanelForTests,
  resolveFirstTerminalLanding,
} from "../first-panel";
import { PERSONAL_ORGANIZATION_ID } from "../../../features/team/personal-organization";

const STORAGE_KEY = "zeros:workbench-first-panel:v1";

beforeEach(() => {
  localStorage.clear();
  resetFirstPanelForTests();
});

describe("firstPanelOwner", () => {
  it("keys Personal Local workspaces as Local", () => {
    expect(firstPanelOwner({ organizationId: null, path: "/repo/ws" })).toBe(
      LOCAL_FIRST_PANEL_OWNER,
    );
    expect(firstPanelOwner({ path: "/repo/ws" })).toBe(LOCAL_FIRST_PANEL_OWNER);
    expect(
      firstPanelOwner({ organizationId: PERSONAL_ORGANIZATION_ID, placement: "local" }),
    ).toBe(LOCAL_FIRST_PANEL_OWNER);
    expect(firstPanelOwner(null)).toBe(LOCAL_FIRST_PANEL_OWNER);
  });

  it("keys organization Local and Cloud workspaces by organization", () => {
    expect(
      firstPanelOwner({ organizationId: "org_a", placement: "local", path: "/repo/ws" }),
    ).toBe("org_a");
    expect(
      firstPanelOwner({ organizationId: "org_b", placement: "cloud", path: "cloud://org_b/ws_1" }),
    ).toBe("org_b");
    expect(firstPanelOwner({ organizationId: "org_b", path: "cloud://org_b/ws_1" })).toBe(
      "org_b",
    );
  });
});

describe("first panel preference", () => {
  it("defaults to Files and remembers each owner separately", () => {
    expect(peekFirstWorkbenchPanel("local")).toBe("files");
    recordFirstWorkbenchPanel("org_a", "terminal");
    expect(peekFirstWorkbenchPanel("org_a")).toBe("terminal");
    expect(peekFirstWorkbenchPanel("local")).toBe("files");
    expect(peekFirstWorkbenchPanel("org_b")).toBe("files");

    recordFirstWorkbenchPanel("org_a", "files");
    expect(peekFirstWorkbenchPanel("org_a")).toBe("files");
  });

  it("survives a reload and ignores malformed storage", () => {
    recordFirstWorkbenchPanel("local", "terminal");
    resetFirstPanelForTests();
    expect(peekFirstWorkbenchPanel("local")).toBe("terminal");

    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ local: "browser", org_a: "terminal", org_b: 3 }),
    );
    resetFirstPanelForTests();
    expect(peekFirstWorkbenchPanel("local")).toBe("files");
    expect(peekFirstWorkbenchPanel("org_a")).toBe("terminal");
    expect(peekFirstWorkbenchPanel("org_b")).toBe("files");

    localStorage.setItem(STORAGE_KEY, "{not json");
    resetFirstPanelForTests();
    expect(peekFirstWorkbenchPanel("org_a")).toBe("files");
  });

  it("keeps the most recently used owners within the bound", () => {
    for (let index = 0; index < 40; index += 1)
      recordFirstWorkbenchPanel(`org_${index}`, "terminal");
    const owners = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as Record<string, string>;
    expect(Object.keys(owners)).toHaveLength(32);
    expect(owners.org_0).toBeUndefined();
    expect(owners.org_39).toBe("terminal");
  });

  it("counts Files and main-strip terminals only", () => {
    expect(firstPanelKindOf({ type: "files" })).toBe("files");
    expect(firstPanelKindOf({ type: "terminal", terminalPlacement: "tab" })).toBe(
      "terminal",
    );
    expect(firstPanelKindOf({ type: "terminal", terminalPlacement: "panel" })).toBeNull();
    expect(firstPanelKindOf({ type: "changes" })).toBeNull();
    expect(firstPanelKindOf({ type: "browser" })).toBeNull();
    expect(firstPanelKindOf(null)).toBeNull();
  });
});

describe("observeFirstPanelChoice", () => {
  const terminal = { type: "terminal", terminalPlacement: "tab" } as const;

  it("records a tab change within one workspace", () => {
    expect(
      observeFirstPanelChoice({ scope: "/repo/ws", id: "files-1" }, { scope: "/repo/ws", id: "terminal-1" }, terminal),
    ).toBe("terminal");
    expect(
      observeFirstPanelChoice(
        { scope: "cloud://org_b/ws_1", id: "terminal-1" },
        { scope: "cloud://org_b/ws_1", id: "files-1" },
        { type: "files" },
      ),
    ).toBe("files");
  });

  it("ignores first sight, workspace switches and unchanged selections", () => {
    expect(observeFirstPanelChoice(null, { scope: "/repo/ws", id: "terminal-1" }, terminal)).toBeNull();
    expect(
      observeFirstPanelChoice({ scope: "/repo/a", id: "files-1" }, { scope: "cloud://org_b/ws_1", id: "terminal-1" }, terminal),
    ).toBeNull();
    expect(
      observeFirstPanelChoice({ scope: "/repo/ws", id: "terminal-1" }, { scope: "/repo/ws", id: "terminal-1" }, terminal),
    ).toBeNull();
    expect(
      observeFirstPanelChoice({ scope: "/repo/ws", id: "files-1" }, { scope: "/repo/ws", id: "changes-1" }, { type: "changes" }),
    ).toBeNull();
  });

  it("is wired into new-workspace defaults and the terminal panel", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    const pane = read("../workbench-pane.tsx");
    expect(pane).toContain("peekFirstWorkbenchPanel(firstPanelOwner(activeWorkspace))");
    expect(pane).toContain('dispatch({ type: "RESET_WORKBENCH_TABS", firstPanel });');
    expect(pane).toContain("recordFirstWorkbenchPanel(firstPanelOwnerKey, kind)");
    const terminalPanel = read("../tabs/terminal-tab.tsx");
    expect(terminalPanel).toContain("hasFirstTerminalLanding(scope)");
    expect(terminalPanel).toContain("setupStates: [activeWs?.setupState, setupStatus]");
  });
});

describe("first terminal landing", () => {
  const plain = { id: "pty-1", title: "Terminal" };

  it("expires a request that no terminal panel picked up", () => {
    requestFirstTerminalLanding("/repo/ws", 1_000);
    expect(hasFirstTerminalLanding("/repo/ws", 20_000)).toBe(true);
    expect(hasFirstTerminalLanding("/repo/other", 20_000)).toBe(false);
    expect(hasFirstTerminalLanding("/repo/ws", 40_000)).toBe(false);

    requestFirstTerminalLanding("cloud://org_b/ws_1", 1_000);
    clearFirstTerminalLanding("cloud://org_b/ws_1");
    expect(hasFirstTerminalLanding("cloud://org_b/ws_1", 1_000)).toBe(false);
  });

  it("waits for the seeded shell, then opens it", () => {
    expect(
      resolveFirstTerminalLanding({
        plainTerminal: undefined,
        activeTerminalId: "setup",
        setupStates: [null, null],
      }),
    ).toBe("wait");
    expect(
      resolveFirstTerminalLanding({
        plainTerminal: plain,
        activeTerminalId: "setup",
        setupStates: [null, "passed"],
      }),
    ).toEqual({ terminalId: "pty-1", title: "Terminal" });
  });

  it("keeps Setup in front while setup runs or after it failed", () => {
    for (const state of ["running", "failed"])
      expect(
        resolveFirstTerminalLanding({
          plainTerminal: plain,
          activeTerminalId: "setup",
          setupStates: [null, state],
        }),
      ).toBe("stay");
    expect(
      resolveFirstTerminalLanding({
        plainTerminal: plain,
        activeTerminalId: "setup",
        setupStates: ["running", undefined],
      }),
    ).toBe("stay");
  });

  it("keeps a choice the person made after landing", () => {
    expect(
      resolveFirstTerminalLanding({
        plainTerminal: plain,
        activeTerminalId: undefined,
        setupStates: [null, null],
      }),
    ).toBe("stay");
    expect(
      resolveFirstTerminalLanding({
        plainTerminal: plain,
        activeTerminalId: "pty-run-abc",
        setupStates: [null, null],
      }),
    ).toBe("stay");
  });
});
