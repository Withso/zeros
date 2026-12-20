import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MAX_RECENT_BROWSERS,
  blankFixedFilesTab,
  createBrowserTab,
  createChangesTab,
  createEmptyFilesTab,
  createFilesTab,
  createReviewTab,
  createSimulatorTab,
  createTerminalWorkbenchTab,
  defaultScopeFor,
  defaultTabs,
  findBlankFilesTab,
  isFixedWorkbenchTab,
  MAX_PERSISTED_WORKBENCH_SCOPES,
  loadScopes,
  migrateScopes,
  normalizeRecentBrowsers,
  normalizeWorkbenchTabs,
  orderWorkbenchTabs,
  planWorkbenchFileOpen,
  recordRecentBrowser,
  saveScopes,
  workbenchTabIconPath,
  workbenchTabStripLabel,
  shouldMountWorkbenchTab,
  type WorkbenchScopeMap,
  type WorkbenchScopeState,
  type WorkbenchTab,
} from "../tab-model";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("tab factories", () => {
  it("keeps library sources separate from repository file destinations and the permanent Files home", () => {
    const skillSource = { agentId: "claude" as const, path: "/home/.claude/skills/review/SKILL.md", name: "review" };
    const source = { ...createFilesTab(skillSource.path), skillSource };
    const blank = createEmptyFilesTab();
    expect(planWorkbenchFileOpen([source, blank], source.id, "src/app.ts"))
      .toEqual({ kind: "replace", id: blank.id });
    expect(planWorkbenchFileOpen([source], null, source.filePath!)).toEqual({ kind: "new" });
    const restored = normalizeWorkbenchTabs([source]);
    expect(restored.find(tab => tab.id === source.id)?.fixed).not.toBe(true);
    expect(restored.find(tab => tab.fixed)?.skillSource).toBeUndefined();
    expect(blankFixedFilesTab(source).skillSource).toBeUndefined();
  });
  it("restores a File tab's own Diff view request only as true on a file", () => {
    const tab = createFilesTab("src/file.ts", { diffView: true });
    const restore = (value: unknown) => normalizeWorkbenchTabs(
      JSON.parse(JSON.stringify([{ ...tab, diffView: value }])),
    ).find((item) => item.id === tab.id)?.diffView;
    expect(restore(true)).toBe(true);
    expect(restore("yes")).toBeUndefined();
    expect(restore(false)).toBeUndefined();
    expect(blankFixedFilesTab(tab).diffView).toBeUndefined();
  });
  it("never restores or blanks into a one-shot line reveal", () => {
    const tab = { ...createFilesTab("src/app.ts"), fileReveal: { path: "src/app.ts", line: 4, nonce: 1 } };
    expect(normalizeWorkbenchTabs(JSON.parse(JSON.stringify([tab]))).find(item => item.id === tab.id)?.fileReveal)
      .toBeUndefined();
    expect(blankFixedFilesTab(tab).fileReveal).toBeUndefined();
  });
  it("retains and validates a historical comparison when a file tab is restored", () => {
    const diffHistory = {
      kind: "turn-range" as const,
      from: { chatId: "chat-a", turnId: "first" },
      to: { chatId: "chat-b", turnId: "last" },
    };
    const tab = createFilesTab("src/file.ts", {
      diff: true,
      diffScope: "history",
      diffHistory,
    });
    const restored = normalizeWorkbenchTabs(
      JSON.parse(JSON.stringify([tab])),
    ).find((item) => item.id === tab.id);
    expect(restored).toMatchObject({
      diff: true,
      diffScope: "history",
      diffHistory,
    });
    expect(blankFixedFilesTab(tab).diffHistory).toBeUndefined();
    const malformed = {
      ...tab,
      diffHistory: { kind: "turn-range", from: {} },
    } as WorkbenchTab;
    expect(
      normalizeWorkbenchTabs([malformed]).find((item) => item.id === tab.id)
        ?.diffHistory,
    ).toBeUndefined();
  });
  it("creates path-backed and blank File tabs with the right labels", () => {
    expect(() => createFilesTab("  ")).toThrow(/non-empty file path/);
    expect(createFilesTab("src/app/index.html", { diff: true })).toMatchObject({
      type: "files",
      title: "index.html",
      filePath: "src/app/index.html",
      diff: true,
      fileTreeVisible: false,
    });
    expect(createEmptyFilesTab()).toMatchObject({
      type: "files",
      title: "Open file",
      fileTreeVisible: true,
    });
  });

  it("reverts the fixed home to the exact fresh blank state", () => {
    const home: WorkbenchTab = {
      ...createFilesTab("src/deep/openapi.yaml", {
        diff: true,
        diffScope: "commit",
        diffSha: "abc123",
        discardable: true,
        isNewFile: true,
      }),
      fixed: true,
      viewerMode: "edit",
      contentRevision: 3,
    };
    expect(blankFixedFilesTab(home)).toEqual({
      id: home.id,
      type: "files",
      fixed: true,
      title: "Open file",
      filePath: undefined,
      fileTreeVisible: true,
      diff: false,
      diffScope: undefined,
      diffSha: undefined,
      turnChatId: undefined,
      turnId: undefined,
      discardable: false,
      isNewFile: false,
      viewerMode: undefined,
      contentRevision: undefined,
    });
  });

  it("creates independently closable Browser tabs with a stable blank title", () => {
    const blank = createBrowserTab();
    const docs = createBrowserTab({
      url: "https://example.com/docs",
      title: "Docs",
      browserConversationId: "conversation-a",
    });
    expect(blank).toMatchObject({ type: "browser", title: "Browser", url: "" });
    expect(docs).toMatchObject({
      type: "browser",
      title: "Docs",
      url: "https://example.com/docs",
      browserConversationId: "conversation-a",
    });
    expect(blank.id).not.toBe(docs.id);
    expect(blank.pinned).toBeUndefined();
  });

  it("creates Simulator tabs titled by platform, with a device only when it is well formed", () => {
    const ios = createSimulatorTab("ios", "FBF8387E-9B7A-4F2A-9ACE-6BDF338E0108");
    const android = createSimulatorTab("android");
    expect(ios).toMatchObject({
      type: "simulator",
      title: "iOS Simulator",
      simulatorPlatform: "ios",
      simulatorDeviceId: "FBF8387E-9B7A-4F2A-9ACE-6BDF338E0108",
    });
    expect(android).toEqual({
      id: android.id,
      type: "simulator",
      title: "Android Simulator",
      simulatorPlatform: "android",
    });
    expect(createSimulatorTab("ios", "--udid").simulatorDeviceId).toBeUndefined();
    expect(ios.id).not.toBe(android.id);
  });
});

describe("Simulator tabs across a reload", () => {
  it("restore with their device and lose every other tab type's state", () => {
    const tab = {
      ...createSimulatorTab("ios", "FBF8387E-9B7A-4F2A-9ACE-6BDF338E0108"),
      title: "Renamed",
      pinned: true,
      fixed: true,
      url: "https://example.com",
      filePath: "src/app.ts",
      terminalId: "setup",
    } as WorkbenchTab;
    const restored = normalizeWorkbenchTabs(JSON.parse(JSON.stringify([tab]))).find(
      (item) => item.id === tab.id,
    );
    expect(restored).toEqual({
      id: tab.id,
      type: "simulator",
      title: "iOS Simulator",
      simulatorPlatform: "ios",
      simulatorDeviceId: "FBF8387E-9B7A-4F2A-9ACE-6BDF338E0108",
    });
  });

  it("drop a tab with an unknown platform and forget a malformed device", () => {
    const restored = normalizeWorkbenchTabs([
      { id: "sim-a", type: "simulator", title: "x", simulatorPlatform: "watchos" },
      { id: "sim-b", type: "simulator", title: "x" },
      {
        id: "sim-c",
        type: "simulator",
        title: "x",
        simulatorPlatform: "android",
        simulatorDeviceId: "../avd",
      },
    ] as unknown as WorkbenchTab[]);
    expect(restored.filter((tab) => tab.type === "simulator")).toEqual([
      {
        id: "sim-c",
        type: "simulator",
        title: "Android Simulator",
        simulatorPlatform: "android",
      },
    ]);
  });

  it("stay closable, mount only while active or recently viewed, and keep their workspace", () => {
    const tab = createSimulatorTab("ios");
    expect(shouldMountWorkbenchTab(tab, "other", new Set())).toBe(false);
    expect(shouldMountWorkbenchTab(tab, tab.id, new Set())).toBe(true);
    const out = migrateScopes({
      "/repo/main": { tabs: [tab], activeId: tab.id, recentBrowsers: [] },
      "/repo/feature": { tabs: [], activeId: null, recentBrowsers: [] },
    });
    expect(out["/repo/main"].activeId).toBe(tab.id);
    expect(out["/repo/main"].tabs.find((item) => item.id === tab.id)?.pinned).toBeUndefined();
    expect(out["/repo/feature"].tabs.some((item) => item.type === "simulator")).toBe(false);
  });
});

describe("planWorkbenchFileOpen", () => {
  const file = (id: string, filePath?: string): WorkbenchTab => ({
    id,
    type: "files",
    title: filePath ?? "Open file",
    filePath,
  });
  const browser = (id: string): WorkbenchTab => ({
    id,
    type: "browser",
    title: "Browser",
    url: "",
  });

  it("replaces the active File tab, even if the path is open elsewhere", () => {
    expect(
      planWorkbenchFileOpen(
        [file("f1", "a.ts"), file("f2", "b.ts")],
        "f2",
        "a.ts",
      ),
    ).toEqual({ kind: "replace", id: "f2" });
  });

  it("preserves a dirty active File tab when another path opens", () => {
    expect(
      planWorkbenchFileOpen(
        [file("dirty", "draft.ts"), file("target", "next.ts")],
        "dirty",
        "next.ts",
        true,
      ),
    ).toEqual({ kind: "focus", id: "target" });
    expect(
      planWorkbenchFileOpen(
        [file("dirty", "draft.ts")],
        "dirty",
        "new.ts",
        true,
      ),
    ).toEqual({ kind: "new" });
    // A blank (never dirty — it has no editor) still absorbs the open, so the
    // draft survives without allocating a duplicate surface.
    expect(
      planWorkbenchFileOpen(
        [file("dirty", "draft.ts"), { ...file("home"), fixed: true }],
        "dirty",
        "new.ts",
        true,
      ),
    ).toEqual({ kind: "replace", id: "home" });
  });

  it("focuses an existing path, then consumes a blank tab before adding", () => {
    expect(
      planWorkbenchFileOpen([browser("b"), file("open", "a.ts")], "b", "a.ts"),
    ).toEqual({ kind: "focus", id: "open" });
    expect(
      planWorkbenchFileOpen([browser("b"), file("empty")], "b", "new.ts"),
    ).toEqual({
      kind: "replace",
      id: "empty",
    });
    expect(planWorkbenchFileOpen([browser("b")], "b", "new.ts")).toEqual({
      kind: "new",
    });
  });

  it("prefers the blank fixed home over an earlier extra blank", () => {
    const extraBlank = file("extra");
    const home: WorkbenchTab = { ...file("home"), fixed: true };
    expect(
      planWorkbenchFileOpen([browser("b"), extraBlank, home], "b", "n.ts"),
    ).toEqual({ kind: "replace", id: "home" });
    expect(findBlankFilesTab([extraBlank, home])?.id).toBe("home");
    // A filled home no longer counts as a direct-open destination.
    expect(
      findBlankFilesTab([{ ...home, filePath: "a.ts" }, extraBlank])?.id,
    ).toBe("extra");
  });
});

describe("workbenchTabIconPath", () => {
  it("resolves a File tab's icon from its open file", () => {
    expect(workbenchTabIconPath(createFilesTab("site/README.md"))).toBe(
      "site/README.md",
    );
    expect(workbenchTabIconPath(createFilesTab("scripts/install.sh"))).toBe(
      "scripts/install.sh",
    );
    expect(workbenchTabIconPath(createFilesTab("package.json"))).toBe(
      "package.json",
    );
  });

  it("keeps the generic glyph for blank File tabs and non-File tabs", () => {
    expect(workbenchTabIconPath(createEmptyFilesTab())).toBeNull();
    expect(workbenchTabIconPath(createChangesTab())).toBeNull();
    expect(
      workbenchTabIconPath(createBrowserTab({ url: "http://a.test/" })),
    ).toBe(null);
    // Changes tabs carry a filePath (their sidebar selection) but the pill is
    // still the "Changes" home, not that file.
    expect(
      workbenchTabIconPath({
        ...createChangesTab(),
        filePath: "src/index.ts",
      }),
    ).toBeNull();
  });

  it("treats a whitespace-only path as no file", () => {
    expect(
      workbenchTabIconPath({ ...createEmptyFilesTab(), filePath: "   " }),
    ).toBeNull();
  });
});

// 2026-11-09: the four tabs every workspace keeps are text only, and the
// fixed Files home always reads Files, whatever it shows.
describe("fixed workbench tabs", () => {
  it("treats the Files home, Design, Changes and Review as the fixed tabs", () => {
    const { tabs } = defaultTabs();
    expect(tabs.filter(isFixedWorkbenchTab).map((tab) => tab.type)).toEqual([
      "files",
      "design",
      "changes",
      "review",
      "agents",
    ]);
    expect(isFixedWorkbenchTab(createChangesTab())).toBe(true);
    expect(isFixedWorkbenchTab(createReviewTab())).toBe(true);
    // Extra File tabs and every closable tab keep their glyphs.
    expect(isFixedWorkbenchTab(createEmptyFilesTab())).toBe(false);
    expect(isFixedWorkbenchTab(createFilesTab("src/session.ts"))).toBe(false);
    expect(isFixedWorkbenchTab(createBrowserTab())).toBe(false);
    expect(isFixedWorkbenchTab(createTerminalWorkbenchTab("setup", "Setup"))).toBe(false);
    expect(isFixedWorkbenchTab(createSimulatorTab("ios"))).toBe(false);
  });

  it("labels the fixed Files home Files, blank or showing a file", () => {
    const home = defaultTabs().tabs.find((tab) => tab.type === "files")!;
    expect(home.fixed).toBe(true);
    expect(workbenchTabStripLabel(home)).toBe("Files");
    const showing = { ...home, filePath: "src/session.ts", title: "session.ts" };
    expect(workbenchTabStripLabel(showing)).toBe("Files");
    expect(workbenchTabStripLabel(blankFixedFilesTab(showing))).toBe("Files");
    // Only the strip relabels it: the stored title stays as it was.
    expect(home.title).toBe("Open file");
    expect(blankFixedFilesTab(showing).title).toBe("Open file");
  });

  it("keeps every other tab's own title", () => {
    expect(workbenchTabStripLabel(createFilesTab("src/session.ts"))).toBe("session.ts");
    expect(workbenchTabStripLabel(createEmptyFilesTab())).toBe("Open file");
    expect(workbenchTabStripLabel(createChangesTab())).toBe("Changes");
    expect(workbenchTabStripLabel(createReviewTab())).toBe("Review");
    expect(workbenchTabStripLabel(createTerminalWorkbenchTab("setup", "Setup"))).toBe("Setup");
  });
});

describe("shouldMountWorkbenchTab", () => {
  it("keeps pinned sources, Browsers, the active tab, and dirty editors mounted", () => {
    const dirty = new Set(["dirty"]);
    expect(
      shouldMountWorkbenchTab(
        { id: "browser-a", type: "browser", title: "A" },
        "active",
        dirty,
      ),
    ).toBe(true);
    expect(
      shouldMountWorkbenchTab(
        { id: "browser-b", type: "browser", title: "B" },
        "active",
        dirty,
      ),
    ).toBe(true);
    expect(shouldMountWorkbenchTab(createChangesTab(), "other", dirty)).toBe(
      true,
    );
    expect(
      shouldMountWorkbenchTab(
        { id: "review", type: "review", title: "Review", pinned: true },
        "other",
        dirty,
      ),
    ).toBe(true);
    expect(
      shouldMountWorkbenchTab(
        { id: "dirty", type: "files", title: "draft.ts", filePath: "draft.ts" },
        "other",
        dirty,
      ),
    ).toBe(true);
  });
});

describe("defaultTabs", () => {
  it("seeds the file and review homes plus Setup and opens the File tab", () => {
    const { tabs, activeId, recentBrowsers } = defaultTabs();
    expect(tabs.map((tab) => tab.type)).toEqual([
      "files",
      "design",
      "changes",
      "review",
      "agents",
      "terminal",
    ]);
    expect(tabs.map((tab) => tab.title)).toEqual([
      "Open file",
      "Design",
      "Changes",
      "Review",
      "Agents",
      "Setup",
    ]);
    expect(tabs.map((tab) => Boolean(tab.pinned))).toEqual([
      false,
      true,
      true,
      true,
      true,
      false,
    ]);
    // The seeded blank File tab is THE permanent Files home.
    expect(tabs[0].fixed).toBe(true);
    expect(activeId).toBe(tabs[0].id);
    expect(recentBrowsers).toEqual([]);
  });

  it("lands on the Setup terminal when the owner last chose a terminal", () => {
    const files = defaultTabs("files");
    const terminal = defaultTabs("terminal");
    expect(files.activeId).toBe(files.tabs[0].id);
    expect(terminal.tabs.map((tab) => tab.title)).toEqual(
      files.tabs.map((tab) => tab.title),
    );
    const active = terminal.tabs.find((tab) => tab.id === terminal.activeId);
    expect(active).toMatchObject({
      type: "terminal",
      terminalId: "setup",
      terminalPlacement: "tab",
    });
  });

  it("generates unique default ids and stable per-scope defaults", () => {
    const a = defaultTabs();
    const b = defaultTabs();
    expect(a.tabs.map((tab) => tab.id)).not.toEqual(
      b.tabs.map((tab) => tab.id),
    );
    expect(defaultScopeFor("/repo/a")).toBe(defaultScopeFor("/repo/a"));
    expect(defaultScopeFor("/repo/a")).not.toBe(defaultScopeFor("/repo/b"));
  });
});

describe("normalizeWorkbenchTabs", () => {
  it("seeds the permanent surfaces, and only those, into an empty slice", () => {
    const out = normalizeWorkbenchTabs([]);
    // Browsers and EXTRA File tabs stay gone, but the fixed Files home is
    // permanent now — a persisted slice without one is legacy state.
    expect(out.map((tab) => tab.type)).toEqual([
      "files",
      "design",
      "changes",
      "review",
      "agents",
    ]);
    expect(out[0]).toMatchObject({
      title: "Open file",
      fixed: true,
      fileTreeVisible: true,
    });
    expect(Boolean(out[0].pinned)).toBe(false);
    expect(out.slice(1).every((tab) => tab.pinned)).toBe(true);
  });

  it("migrates a legacy Files home into the fixed Open file first tab", () => {
    const out = normalizeWorkbenchTabs([
      { id: "legacy-files", type: "files", title: "Files", pinned: true },
    ]);
    expect(out[0]).toMatchObject({
      id: "legacy-files",
      type: "files",
      title: "Open file",
      pinned: false,
      fixed: true,
    });
  });

  it("preserves multiple File and Browser tabs while stripping their pins", () => {
    const out = normalizeWorkbenchTabs([
      { id: "b1", type: "browser", title: "One", url: "https://one.dev" },
      { id: "blank", type: "files", title: "Files", pinned: true },
      { id: "b2", type: "browser", title: "", url: "" },
      { id: "f1", type: "files", title: "a.ts", filePath: "a.ts" },
    ]);
    expect(out.map((tab) => tab.id)).toEqual([
      "blank",
      expect.stringMatching(/^design-/),
      expect.stringMatching(/^changes-/),
      expect.stringMatching(/^review-/),
      expect.stringMatching(/^agents-/),
      "b1",
      "b2",
      "f1",
    ]);
    expect(out.filter((tab) => tab.type === "browser")).toHaveLength(2);
    expect(out.find((tab) => tab.id === "b2")?.title).toBe("Browser");
    // The first File tab of a pre-flag slice is promoted to the fixed home.
    expect(out.find((tab) => tab.id === "blank")?.fixed).toBe(true);
    expect(out.find((tab) => tab.id === "f1")?.fixed).toBeUndefined();
    expect(
      out
        .filter((tab) => tab.type === "files" || tab.type === "browser")
        .every((tab) => !tab.pinned),
    ).toBe(true);
  });

  it("keeps a bounded durable conversation owner but drops malformed owners", () => {
    const out = normalizeWorkbenchTabs([
      {
        id: "owned",
        type: "browser",
        title: "Owned",
        url: "https://example.com/",
        browserConversationId: "conversation-a",
      },
      {
        id: "malformed",
        type: "browser",
        title: "Malformed",
        url: "https://example.com/",
        browserConversationId: "conversation/unsafe",
      },
      {
        id: "file-with-stale-owner",
        type: "files",
        title: "a.ts",
        filePath: "a.ts",
        browserConversationId: "conversation-stale",
      },
      {
        id: "changes-with-stale-owner",
        type: "changes",
        title: "Changes",
        browserConversationId: "conversation-stale",
      },
    ]);
    expect(out.find((tab) => tab.id === "owned")?.browserConversationId).toBe(
      "conversation-a",
    );
    expect(
      out.find((tab) => tab.id === "malformed")?.browserConversationId,
    ).toBeUndefined();
    expect(
      out
        .filter((tab) => tab.type !== "browser")
        .every((tab) => tab.browserConversationId === undefined),
    ).toBe(true);
  });

  it("restores each Browser tab's own appearance and drops invalid or misplaced values", () => {
    const out = normalizeWorkbenchTabs([
      {
        id: "dark",
        type: "browser",
        title: "Dark",
        url: "https://example.com/",
        appearance: "dark",
      },
      {
        id: "agent-light",
        type: "browser",
        title: "Agent",
        url: "https://example.com/",
        browserConversationId: "conversation-a",
        appearance: "light",
      },
      {
        id: "blank-dark",
        type: "browser",
        title: "Browser",
        url: "",
        appearance: "dark",
      },
      {
        id: "system",
        type: "browser",
        title: "System",
        url: "https://example.com/",
        appearance: "system" as unknown as WorkbenchTab["appearance"],
      },
      {
        id: "corrupt",
        type: "browser",
        title: "Corrupt",
        url: "https://example.com/",
        appearance: 1 as unknown as WorkbenchTab["appearance"],
      },
      {
        id: "file",
        type: "files",
        title: "a.ts",
        filePath: "a.ts",
        appearance: "dark",
      },
      {
        id: "changes",
        type: "changes",
        title: "Changes",
        appearance: "dark",
      },
    ]);
    const appearance = (id: string) =>
      out.find((tab) => tab.id === id)?.appearance;
    expect(appearance("dark")).toBe("dark");
    expect(appearance("agent-light")).toBe("light");
    // A choice made on the start page applies to the first site it opens.
    expect(appearance("blank-dark")).toBe("dark");
    expect(appearance("system")).toBeUndefined();
    expect(appearance("corrupt")).toBeUndefined();
    expect(
      out
        .filter((tab) => tab.type !== "browser")
        .every((tab) => tab.appearance === undefined),
    ).toBe(true);
  });

  it("keeps exactly one fixed Files home and ignores non-File fixed flags", () => {
    const out = normalizeWorkbenchTabs([
      {
        id: "stray",
        type: "browser",
        title: "B",
        url: "",
        fixed: true,
      } as WorkbenchTab,
      { id: "f1", type: "files", title: "a.ts", filePath: "a.ts" },
      {
        id: "home",
        type: "files",
        title: "b.ts",
        filePath: "b.ts",
        fixed: true,
      },
      {
        id: "dupe",
        type: "files",
        title: "c.ts",
        filePath: "c.ts",
        fixed: true,
      },
    ]);
    // The first PERSISTED flag wins (not merely the first File tab), extra
    // flags are stripped, and the home leads the strip.
    expect(out[0].id).toBe("home");
    expect(
      out
        .filter((tab) => tab.type === "files")
        .map((tab) => [tab.id, tab.fixed]),
    ).toEqual([
      ["home", true],
      ["f1", undefined],
      ["dupe", undefined],
    ]);
    expect(out.find((tab) => tab.id === "stray")?.fixed).toBeUndefined();
  });

  it("restores each File tab's tree visibility and repairs invalid defaults", () => {
    const out = normalizeWorkbenchTabs([
      {
        id: "expanded",
        type: "files",
        title: "a.ts",
        filePath: "src/a.ts",
        fileTreeVisible: true,
      },
      {
        id: "collapsed",
        type: "files",
        title: "b.ts",
        filePath: "src/b.ts",
        fileTreeVisible: false,
      },
      {
        id: "legacy",
        type: "files",
        title: "c.ts",
        filePath: "src/c.ts",
      },
      {
        id: "corrupt",
        type: "files",
        title: "d.ts",
        filePath: "src/d.ts",
        fileTreeVisible: "yes" as unknown as boolean,
      },
      {
        id: "blank",
        type: "files",
        title: "Open file",
        fileTreeVisible: false,
      },
    ]);

    expect(
      out
        .filter((tab) => tab.type === "files")
        .map((tab) => [tab.id, tab.fileTreeVisible]),
    ).toEqual([
      ["expanded", true],
      ["collapsed", false],
      // Pre-flag tabs came from the always-split UI, so migration preserves
      // that visible state. Only newly created direct-open tabs default closed.
      ["legacy", true],
      ["corrupt", false],
      ["blank", true],
    ]);
  });

  it("repairs duplicate/malformed persisted ids without dropping valid tabs", () => {
    const out = normalizeWorkbenchTabs([
      { id: "same", type: "files", title: "", filePath: undefined },
      { id: "same", type: "browser", title: "", url: "" },
      null as unknown as WorkbenchTab,
    ]);
    const ids = out.map((tab) => tab.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(out.filter((tab) => tab.type === "files")).toHaveLength(1);
    expect(out.filter((tab) => tab.type === "browser")).toHaveLength(1);
  });

  it("turns unsafe persisted Browser state back into a blank Browser", () => {
    const out = normalizeWorkbenchTabs([
      {
        id: "unsafe",
        type: "browser",
        title: "Stale external title",
        url: "javascript://example.com/%0Aalert(1)",
        canvasMode: true,
      },
    ]);
    expect(out.find((tab) => tab.id === "unsafe")).toMatchObject({
      title: "Browser",
      url: "",
      canvasMode: false,
    });
  });

  it("persists only safe preview routing identity behind a loopback URL", () => {
    const out = normalizeWorkbenchTabs([
      {
        id: "preview-safe",
        type: "browser",
        title: "localhost:5173",
        url: "http://localhost:5173/",
        previewSource: {
          chatId: "chat-safe",
          port: 5173,
          admissionUrl:
            "https://41000-provider-secret.preview.example/?__zsr_cap=secret",
        },
      } as unknown as WorkbenchTab,
      {
        id: "preview-external",
        type: "browser",
        title: "External",
        url: "https://example.com/",
        previewSource: { chatId: "chat-unsafe", port: 5173 },
      } as unknown as WorkbenchTab,
    ]);
    expect(out.find((tab) => tab.id === "preview-safe")?.previewSource).toEqual(
      { chatId: "chat-safe", port: 5173 },
    );
    expect(JSON.stringify(out)).not.toContain("provider-secret");
    expect(
      out.find((tab) => tab.id === "preview-external")?.previewSource,
    ).toBeUndefined();
  });

  it("promotes one Changes/Review pair, preserves selection, and drops legacy types", () => {
    const input = [
      {
        id: "c1",
        type: "changes",
        title: "Changes",
        filePath: "src/picked.ts",
        diff: true,
      },
      { id: "c2", type: "changes", title: "Duplicate" },
      { id: "r1", type: "review", title: "Review" },
      { id: "git", type: "git", title: "Git" },
      { id: "terminal", type: "terminal", title: "Terminal" },
    ] as unknown as WorkbenchTab[];
    const out = normalizeWorkbenchTabs(input);
    expect(out.find((tab) => tab.type === "changes")).toMatchObject({
      id: "c1",
      pinned: true,
      filePath: "src/picked.ts",
      diff: true,
    });
    expect(out.filter((tab) => tab.type === "changes")).toHaveLength(1);
    expect(out.filter((tab) => tab.type === "review")).toHaveLength(1);
    expect(out.some((tab) => ["git", "terminal"].includes(tab.type))).toBe(
      false,
    );
  });

  it("restores valid nested tab choices and drops corrupt persisted values", () => {
    const out = normalizeWorkbenchTabs([
      {
        id: "changes-valid",
        type: "changes",
        title: "Changes",
        filePath: "src/a.ts",
        changesView: "tree",
        viewerMode: "diff",
        changesPresentation: "single",
        changesRequestedFile: "src/a.ts",
      },
      {
        id: "review-valid",
        type: "review",
        title: "Review",
        reviewSubtab: "checks",
      },
      {
        id: "file-invalid",
        type: "files",
        title: "b.ts",
        filePath: "src/b.ts",
        viewerMode: "sideways",
      } as unknown as WorkbenchTab,
    ]);

    expect(out.find((tab) => tab.id === "changes-valid")).toMatchObject({
      changesView: "tree",
      // Changes always shows every file; a legacy single-file choice drops.
      changesPresentation: undefined,
      changesRequestedFile: undefined,
      viewerMode: undefined,
    });
    expect(out.find((tab) => tab.id === "review-valid")?.reviewSubtab).toBe(
      "checks",
    );
    expect(out.find((tab) => tab.id === "file-invalid")?.viewerMode).toBe(
      undefined,
    );
  });

  // Review's sub-tabs became Overview, Description, Activity, Checks and
  // Commits; the Changes sub-tab's diff moved out (plans.md §1.1).
  it("restores each retired Review sub-tab on its new tab", () => {
    const restore = (reviewSubtab: string) =>
      normalizeWorkbenchTabs([
        {
          id: "review",
          type: "review",
          title: "Review",
          reviewSubtab,
        } as unknown as WorkbenchTab,
      ]).find((tab) => tab.id === "review")?.reviewSubtab;
    expect(restore("changes")).toBe("overview");
    expect(restore("reviews")).toBe("activity");
    for (const kept of ["overview", "description", "activity", "checks", "commits"]) {
      expect(restore(kept)).toBe(kept);
    }
    expect(restore("timeline")).toBe(undefined);
  });

  it("restores literal file paths without trimming them into another filename", () => {
    const tabs = normalizeWorkbenchTabs([
      { id: "literal-file", type: "files", title: "notes.ts", filePath: " notes.ts " },
      { id: "literal-change", type: "changes", title: "Changes", filePath: " notes.ts " },
    ]);
    expect(tabs.find((tab) => tab.id === "literal-file")?.filePath).toBe(" notes.ts ");
    expect(tabs.find((tab) => tab.id === "literal-change")?.filePath).toBe(" notes.ts ");
  });
});

describe("per-worktree scope bounds", () => {
  it("restores independent File-tab tree choices after serialized reload", () => {
    const expanded = {
      ...createFilesTab("src/a.ts"),
      id: "expanded-after-reload",
      fileTreeVisible: true,
    };
    const collapsed = {
      ...createFilesTab("src/b.ts"),
      id: "collapsed-after-reload",
      fileTreeVisible: false,
    };
    const serialized = JSON.parse(
      JSON.stringify({
        "/repo/reload": {
          tabs: [expanded, collapsed],
          activeId: collapsed.id,
          recentBrowsers: [],
        },
      }),
    ) as WorkbenchScopeMap;

    const restored = migrateScopes(serialized)["/repo/reload"];
    expect(
      restored.tabs
        .filter((tab) => tab.type === "files")
        .map((tab) => [tab.id, tab.fileTreeVisible]),
    ).toEqual([
      ["expanded-after-reload", true],
      ["collapsed-after-reload", false],
    ]);
    expect(restored.activeId).toBe("collapsed-after-reload");
  });

  it("keeps only the newest persisted scope window", () => {
    const scopes = Object.fromEntries(
      Array.from(
        { length: MAX_PERSISTED_WORKBENCH_SCOPES + 12 },
        (_, index) => [`/scope-${index}`, defaultTabs()],
      ),
    );
    const migrated = migrateScopes(scopes);
    expect(Object.keys(migrated)).toHaveLength(MAX_PERSISTED_WORKBENCH_SCOPES);
    expect(migrated["/scope-0"]).toBeUndefined();
    expect(
      migrated[`/scope-${MAX_PERSISTED_WORKBENCH_SCOPES + 11}`],
    ).toBeDefined();
  });
});

describe("orderWorkbenchTabs", () => {
  it("keeps the first File first and system tabs next without pinning browsers", () => {
    const out = orderWorkbenchTabs([
      { id: "b", type: "browser", title: "Browser", pinned: true },
      { id: "r", type: "review", title: "Review", pinned: true },
      { id: "f2", type: "files", title: "b.ts", filePath: "b.ts" },
      { id: "c", type: "changes", title: "Changes", pinned: true },
      { id: "f1", type: "files", title: "a.ts", filePath: "a.ts" },
    ]);
    expect(out.map((tab) => tab.id)).toEqual(["f2", "c", "r", "b", "f1"]);
    expect(out.find((tab) => tab.id === "b")?.pinned).toBe(false);
  });

  it("keeps the fixed home leading even when listed after other File tabs", () => {
    const out = orderWorkbenchTabs([
      { id: "f2", type: "files", title: "b.ts", filePath: "b.ts" },
      { id: "c", type: "changes", title: "Changes", pinned: true },
      { id: "r", type: "review", title: "Review", pinned: true },
      {
        id: "home",
        type: "files",
        title: "a.ts",
        filePath: "a.ts",
        fixed: true,
      },
    ]);
    expect(out.map((tab) => tab.id)).toEqual(["home", "c", "r", "f2"]);
  });
});

describe("recent browser history", () => {
  it("deduplicates by URL, refreshes titles, rejects unsafe entries, and caps", () => {
    let entries = recordRecentBrowser(
      [],
      {
        url: "https://example.com/docs",
        title: "Old title",
      },
      1,
    );
    entries = recordRecentBrowser(
      entries,
      {
        url: "https://example.com/docs",
        title: "New title",
      },
      2,
    );
    expect(entries).toEqual([
      {
        url: "https://example.com/docs",
        title: "New title",
        visitedAt: 2,
      },
    ]);
    expect(
      recordRecentBrowser(entries, { url: "file:///etc/passwd", title: "Bad" }),
    ).toBe(entries);
    expect(
      recordRecentBrowser(entries, {
        url: "https://user:secret@example.com",
        title: "Secret",
      }),
    ).toBe(entries);

    const many = Array.from(
      { length: MAX_RECENT_BROWSERS + 5 },
      (_, index) => ({
        url: `https://example.com/${index}`,
        title: `Page ${index}`,
        visitedAt: index,
      }),
    );
    expect(
      normalizeRecentBrowsers([null, { url: "bad" }, ...many]),
    ).toHaveLength(MAX_RECENT_BROWSERS);
  });
});

describe("migrateScopes", () => {
  it("retires saved Context tabs while preserving context files and each workspace's selection", () => {
    const contextFile = {
      ...createFilesTab(".context/local/attachments/attachment-1/notes.md"),
      id: "context-file",
      fixed: true,
      viewerMode: "preview" as const,
    };
    const legacyTabs = JSON.parse(
      JSON.stringify([
        contextFile,
        { id: "old-context", type: "context", title: "Context", pinned: true },
        { id: "old-context-copy", type: "context", title: "Context" },
      ]),
    ) as WorkbenchTab[];
    const out = migrateScopes({
      "/repo/a": {
        tabs: legacyTabs,
        activeId: "old-context",
        recentBrowsers: [],
      },
      "/repo/b": {
        tabs: legacyTabs,
        activeId: contextFile.id,
        recentBrowsers: [],
      },
    });

    for (const scope of ["/repo/a", "/repo/b"]) {
      expect(out[scope].tabs.map((tab) => tab.type)).not.toContain("context");
      expect(out[scope].activeId).toBe(contextFile.id);
      expect(
        out[scope].tabs.find((tab) => tab.id === contextFile.id),
      ).toMatchObject(contextFile);
    }
    expect(migrateScopes(out)).toEqual(out);
  });

  it("preserves workspace isolation, multi-browser tabs, and recent history", () => {
    const input: WorkbenchScopeMap = {
      "/repo/main": {
        tabs: [
          { id: "empty", type: "files", title: "Files", pinned: true },
          { id: "b1", type: "browser", title: "Docs", url: "https://x.dev" },
          {
            id: "b2",
            type: "browser",
            title: "App",
            url: "http://localhost:3",
          },
        ],
        activeId: "b2",
        recentBrowsers: [
          { url: "https://x.dev", title: "Docs", visitedAt: 10 },
        ],
      },
      "/repo/feature": {
        tabs: [],
        activeId: null,
        recentBrowsers: [],
      },
    };
    const out = migrateScopes(input);
    expect(
      out["/repo/main"].tabs.filter((tab) => tab.type === "browser"),
    ).toHaveLength(2);
    expect(out["/repo/main"].activeId).toBe("b2");
    expect(out["/repo/main"].recentBrowsers[0].url).toBe("https://x.dev/");
    // Browsers/extra Files stay gone, but the permanent surfaces return —
    // including the fixed Files home a pre-flag slice couldn't have kept.
    expect(out["/repo/feature"].tabs.map((tab) => tab.type)).toEqual([
      "files",
      "design",
      "changes",
      "review",
      "agents",
      "terminal",
    ]);
    expect(out["/repo/feature"].tabs[0].fixed).toBe(true);
  });

  it("falls back to the Files home for a removed/stale active id and drops malformed slices", () => {
    const out = migrateScopes({
      "/stale": {
        tabs: [],
        activeId: "gone",
        recentBrowsers: [],
      },
      "/bad": {
        tabs: undefined as unknown as WorkbenchTab[],
        activeId: null,
        recentBrowsers: [],
      },
      "/null": null as unknown as WorkbenchScopeState,
    });
    expect(out["/stale"].activeId).toBe(out["/stale"].tabs[0].id);
    expect(out["/stale"].tabs[0]).toMatchObject({ type: "files", fixed: true });
    expect(out["/bad"]).toBeUndefined();
    expect(out["/null"]).toBeUndefined();
  });
});

describe("workbench persistence compatibility", () => {
  it("keeps the established scoped key and cleans the original global keys", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    };
    vi.stubGlobal("window", { localStorage: storage });
    vi.stubGlobal("localStorage", storage);

    const scope = defaultScopeFor("/repo/main");
    values.set(
      "column3-tabs-by-scope-v1",
      JSON.stringify({ "/repo/main": scope }),
    );
    expect(loadScopes()["/repo/main"].tabs.map((tab) => tab.type)).toEqual([
      "files",
      "design",
      "changes",
      "review",
      "agents",
      "terminal",
    ]);

    saveScopes({ "/repo/main": scope });
    expect(values.has("column3-tabs-by-scope-v1")).toBe(true);
    expect(values.has("workbench/tabs-by-scope-v1")).toBe(false);

    values.delete("column3-tabs-by-scope-v1");
    values.set("column3-tabs", "legacy");
    values.set("column3-active-tab-id", "legacy");
    expect(loadScopes()).toEqual({});
    expect(values.has("column3-tabs")).toBe(false);
    expect(values.has("column3-active-tab-id")).toBe(false);
  });
});

describe("remote workbench scopes", () => {
  it("are never persisted or restored, while Local and Cloud scopes are", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    };
    vi.stubGlobal("window", { localStorage: storage });
    vi.stubGlobal("localStorage", storage);
    const local = "/repo/main";
    const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const remote = "remote://host-1/ws-1";
    const map = {
      [local]: defaultScopeFor(local),
      [cloud]: defaultScopeFor(cloud),
      [remote]: defaultScopeFor(remote),
      "remote:bad": defaultScopeFor("remote:bad"),
    };

    saveScopes(map);
    expect(values.get("column3-tabs-by-scope-v1")).not.toMatch(/remote/);
    expect(Object.keys(loadScopes())).toEqual([local, cloud]);

    values.set("column3-tabs-by-scope-v1", JSON.stringify(map));
    expect(Object.keys(loadScopes())).toEqual([local, cloud]);
    expect(Object.keys(migrateScopes(map))).toEqual([local, cloud]);
  });
});

describe("side chat tabs", () => {
  it("restore with their chat and drop without one", () => {
    const out = normalizeWorkbenchTabs([
      { id: "side", type: "chat", title: "Side chat", chatId: "chat-1", filePath: "x.ts" },
      { id: "orphan", type: "chat", title: "Side chat" },
    ]);
    expect(out.find((tab) => tab.id === "side")).toEqual({ id: "side", type: "chat", title: "Side chat", chatId: "chat-1" });
    expect(out.some((tab) => tab.id === "orphan")).toBe(false);
  });
});
