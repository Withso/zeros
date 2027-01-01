import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it, vi } from "vitest";

import {
  contrastRatio,
  readThemes,
  resolveRgb,
  resolveSurface,
} from "../../../../../../scripts/design-system/token-palette.mjs";
import { TooltipProvider } from "../../shared/ui/primitives/tooltip";
import {
  CREATE_DESIGN_DIRECTORY_LABEL,
  WorkspaceModeHeaderView,
  WorkspaceModeToggleView,
} from "../../shared/ui/workspace-mode-header";

const conversationPaneSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/shell/conversation/conversation-pane.tsx",
  ),
  "utf8",
);
const designPillSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/features/design-workspace/design-directory-pill.tsx",
  ),
  "utf8",
);
const designSurfaceSource = readFileSync(
  resolve(process.cwd(), "apps/desktop/src/renderer/features/design-workspace/design-canvas-surface.tsx"),
  "utf8",
);
const designPictureSource = readFileSync(
  resolve(process.cwd(), "apps/desktop/src/renderer/features/design-workspace/design-picture-canvas.tsx"),
  "utf8",
);
const designColumnSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/features/design-workspace/design-workspace.tsx",
  ),
  "utf8",
);
const paneLayoutSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/shell/conversation/pane-layout.tsx",
  ),
  "utf8",
);
const chatTabsSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/shell/conversation/chat-tabs.tsx",
  ),
  "utf8",
);
const workbenchPaneSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/shell/workbench/workbench-pane.tsx",
  ),
  "utf8",
);

/** The class string a `const NAME = "..."` declares, whether the literal sits on
 *  the same line or wraps onto the next (Prettier moves it when it grows). */
function classString(source: string, constantName: string): string {
  const declaration = source.match(
    new RegExp(`\\b${constantName} =\\s+"([^"]*)"`),
  )?.[1];
  if (declaration === undefined) {
    throw new Error(`no class string found for ${constantName}`);
  }
  return declaration;
}

function classList(source: string, constantName: string): string[] {
  return classString(source, constantName).split(" ");
}

/** The `h-*` utility a class-string constant declares. */
function bandHeight(source: string, constantName: string): string | undefined {
  return classList(source, constantName).find((cls) => /^h-\d+$/.test(cls));
}

function renderToggle(
  props: Partial<Parameters<typeof WorkspaceModeToggleView>[0]> = {},
) {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(WorkspaceModeToggleView, {
        mode: "code",
        disabled: false,
        switching: false,
        onModeChange: vi.fn(),
        ...props,
      }),
    ),
  );
}

describe("workspace mode toggle", () => {
  it("is two icon-only mode choices and nothing else", () => {
    const markup = renderToggle();

    expect(markup.match(/<button/g)).toHaveLength(2);
    expect(markup).toContain('aria-label="Code mode"');
    expect(markup).toContain('aria-label="Design mode"');
    expect(markup).toContain('aria-pressed="true"');
    expect(markup).toContain('aria-pressed="false"');
    expect(markup).toContain('class="lucide lucide-code-xml size-4"');
    expect(markup).toContain('class="lucide lucide-pen-tool size-4"');
    expect(markup).toContain("p-0.5");
    // No row of its own, and no workspace name: the toggle is a bare control
    // its host seats (Code's chat strip, Design's named header row).
    expect(markup).not.toContain("h-10");
    expect(markup).not.toContain('data-workspace-mode-header=""');
    expect(markup).not.toContain('data-workspace-mode-name=""');
    expect(markup).not.toContain(">Code</button>");
    expect(markup).not.toContain(">Design</button>");

    const buttonTags = markup.match(/<button[^>]*>/g) ?? [];
    for (const buttonTag of buttonTags) {
      const buttonClasses =
        buttonTag.match(/class="([^"]*)"/)?.[1]?.split(" ") ?? [];
      // 24px segments inside the 28px track (the bare icon button is 28px).
      expect(buttonClasses).toContain("size-6");
      expect(buttonClasses).toContain("rounded-md");
    }
    const toggleTag = markup.match(
      /<div data-workspace-mode-toggle=""[^>]*>/,
    )?.[0];
    expect(toggleTag).toContain("h-7");
    expect(toggleTag).toContain("rounded-lg");
    expect(toggleTag).toContain("bg-bg2");
    expect(toggleTag).not.toContain("border");
    const codeButtonClasses =
      markup
        .match(/<button[^>]*data-workspace-mode="code"[^>]*>/)?.[0]
        ?.match(/class="([^"]*)"/)?.[1]
        ?.split(" ") ?? [];
    const designButtonClasses =
      markup
        .match(/<button[^>]*data-workspace-mode="design"[^>]*>/)?.[0]
        ?.match(/class="([^"]*)"/)?.[1]
        ?.split(" ") ?? [];
    expect(codeButtonClasses).toContain("text-accent-text");
    expect(codeButtonClasses).toContain("hover:text-accent-text");
    expect(codeButtonClasses).toContain("bg-bg1-raised");
    expect(codeButtonClasses).toContain("hover:bg-bg1-raised");
    expect(codeButtonClasses).not.toContain("hover:bg-bg1-raised/80");
    expect(codeButtonClasses).not.toContain("bg-bg1-raised/80");
    expect(designButtonClasses).toContain("text-fg3");
    expect(designButtonClasses).toContain("hover:text-fg2");
    expect(designButtonClasses).toContain("hover:bg-bg1-raised/80");
    expect(designButtonClasses).not.toContain("bg-bg1-raised");
  });

  it("keeps the selected mode fully visible while the switch settles", () => {
    const markup = renderToggle({ mode: "design", switching: true });

    expect(markup).toContain('aria-busy="true"');
    expect(markup).toContain('data-workspace-mode="design"');
    expect(markup).not.toMatch(/<button[^>]*\sdisabled(?:=|>)/);
  });

  it("turns Design into an explicit creation menu when no document exists", () => {
    const markup = renderToggle({
      createDesignDirectory: {
        state: "ready",
        directory: "Odocs - Design",
        onConfirm: vi.fn(),
      },
    });

    expect(CREATE_DESIGN_DIRECTORY_LABEL).toBe("Create design directory");
    expect(markup).toContain('data-workspace-mode-create=""');
    expect(markup).toContain('aria-haspopup="menu"');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup.match(/<button/g)).toHaveLength(2);
  });

  it("keeps an unknown Design target behind the non-mutating menu", () => {
    const markup = renderToggle({
      createDesignDirectory: { state: "loading" },
    });

    expect(markup).toContain('data-workspace-mode-create=""');
    expect(markup).toContain('aria-haspopup="menu"');
  });
});

describe("workspace mode header row", () => {
  it("anchors the toggle first and labels the active Design directory", () => {
    const markup = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(WorkspaceModeHeaderView, {
          designDirectoryName: "Odocs - Design",
          mode: "design",
          disabled: false,
          switching: false,
          onModeChange: vi.fn(),
        }),
      ),
    );

    const toggle = markup.indexOf('data-workspace-mode-toggle=""');
    const directoryName = markup.indexOf('data-design-directory-name=""');

    expect(markup).toContain(">Odocs - Design</span>");
    expect(markup).not.toContain(">Cream</span>");
    expect(markup).toContain('data-workspace-mode-toggle=""');
    expect(directoryName).toBeGreaterThan(toggle);
    expect(markup.match(/<button/g)).toHaveLength(2);

    const headerTag = markup.match(
      /<div data-workspace-mode-header=""[^>]*>/,
    )?.[0];
    expect(headerTag).toContain("pl-2");
    expect(classList(chatTabsSource, "CHAT_STRIP_LEADING_CLS")).toContain(
      "pl-2",
    );
  });

  it("supports the shared separator and a trailing control", () => {
    const markup = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(WorkspaceModeHeaderView, {
          designDirectoryName: "Odocs - Design",
          mode: "code",
          disabled: false,
          switching: false,
          separator: true,
          trailing: createElement("span", null, "collapse-control"),
          onModeChange: vi.fn(),
        }),
      ),
    );

    expect(markup).toContain("border-b");
    expect(markup).toContain('data-workspace-mode-header-trailing=""');
    expect(markup).toContain("collapse-control");
  });

  it("labels the Design directory in the canvas pill without a workspace-mode control", () => {
    // The directory switcher floats at the canvas's top left; Layers moved to
    // the floating panel on the right.
    expect(designPillSource).toContain('data-design-directory-header=""');
    expect(designPillSource).toContain("<DesignDirectoryMenu");
    expect(designPillSource).not.toContain("<WorkspaceModeHeader");
    const pill = designSurfaceSource.indexOf("<DesignDirectoryPill");
    const panel = designSurfaceSource.indexOf("<DesignFloatingPanel");
    expect(pill).toBeGreaterThanOrEqual(0);
    expect(pill).toBeLessThan(panel);
    // The new Design tab has its Layers in a card beside the frame instead.
    expect(designColumnSource).toMatch(/<DesignCanvasSurface[\s\S]*?layers: null,[\s\S]*?<DesignLayersCard[\s\S]*?<DesignWorkspaceSidebarPanels/);
    expect(designPictureSource).toMatch(/<DesignCanvasSurface[\s\S]*?layers: layers && \([\s\S]*?<DesignFrameList/);
    expect(conversationPaneSource).not.toContain("<WorkspaceModeHeader");
    expect(conversationPaneSource).not.toContain("WorkspaceModeHeader }");
  });
});

describe("Code seats its column controls above the chat strips", () => {
  it("leaves agent-mode controls to the future composer integration", () => {
    expect(conversationPaneSource).not.toContain("WorkspaceModeToggle");
    expect(conversationPaneSource).toContain("<ConversationPaneLayout");
  });

  it("keeps Summary and the collapsed-workbench control in the single column header", () => {
    expect(conversationPaneSource).toContain("<WorkbenchToggleButton");
    expect(conversationPaneSource).toMatch(
      /<ConversationWorkspaceHeader\s[\s\S]*?trailing=\{[\s\S]*?<ConversationSummaryTrigger\s*\/>[\s\S]*?workbenchCollapsed && onToggleWorkbench \? \(/,
    );
    expect(conversationPaneSource.match(/<ConversationWorkspaceHeader\s/g)).toHaveLength(1);
    expect(conversationPaneSource.match(/<ConversationSummaryTrigger\s*\/>/g)).toHaveLength(1);
    expect(conversationPaneSource.match(/<WorkbenchToggleButton\s/g)).toHaveLength(1);
    expect(conversationPaneSource.indexOf("<ConversationWorkspaceHeader")).toBeLessThan(
      conversationPaneSource.indexOf("<ConversationPaneLayout"),
    );
    expect(conversationPaneSource).not.toContain("stripTrailing={");
    // Column actions do not become per-pane controls when the tree splits.
    expect(paneLayoutSource).not.toContain("<WorkbenchToggleButton");
    expect(chatTabsSource).not.toContain("<WorkbenchToggleButton");
    expect(paneLayoutSource).not.toContain("<ConversationSummaryTrigger");
    expect(chatTabsSource).not.toContain("<ConversationSummaryTrigger");
  });

  // Archived history reads like a live workspace: the header's session row,
  // never a tab strip.
  it("names each split pane's session instead of mounting a tab strip", () => {
    expect(paneLayoutSource).not.toContain("<ChatTabs");
    expect(paneLayoutSource).toContain("{split && !ctx.readOnly && (\n        <PaneSessionBar");
  });

  it("orders the strip: toggle, tabs, +, history, pane menu, expand", () => {
    const leadingSlot = chatTabsSource.indexOf("CHAT_STRIP_LEADING_CLS}");
    const tabViewport = chatTabsSource.search(/className=\{cn\(STICKY_TAB_VIEWPORT_CLS[,)]|className=\{STICKY_TAB_VIEWPORT_CLS\}/);
    const plusSlot = chatTabsSource.indexOf("PLUS_CONTROL_CLS}");
    const historySlot = chatTabsSource.indexOf("HISTORY_CONTROL_CLS}");
    const paneMenuSlot = chatTabsSource.indexOf("PANE_MENU_CONTROL_CLS}");
    const trailingSlot = chatTabsSource.indexOf("CHAT_STRIP_TRAILING_CLS}");

    // The mode toggle leads; history was moved (2026-09-01) from the strip's
    // left edge to the right end, immediately before the "⋯" pane menu, so the
    // pane's two menu controls cluster instead of straddling the tabs.
    expect(leadingSlot).toBeGreaterThanOrEqual(0);
    for (const [earlier, later] of [
      [leadingSlot, tabViewport],
      [tabViewport, plusSlot],
      [plusSlot, historySlot],
      [historySlot, paneMenuSlot],
      // Trailing is last, so the expand control holds the window's right edge.
      [paneMenuSlot, trailingSlot],
    ]) {
      expect(earlier).toBeLessThan(later);
    }
    // Both slots are shrink-0 siblings of the viewport, never inside it, so
    // scrolling the tabs cannot move them.
    for (const cls of ["CHAT_STRIP_LEADING_CLS", "CHAT_STRIP_TRAILING_CLS"]) {
      const classes = classList(chatTabsSource, cls);
      expect(classes).toContain("shrink-0");
      expect(classes).toContain("h-full");
    }
  });

  it("shares Workbench's band height so the expand control never shifts", () => {
    // The expand control lives in the chat strip while the panel is collapsed
    // and in Workbench's header while it is open. Both rows start at the same y
    // (they are their columns' first rows) and both center their content, so
    // equal heights are the whole reason the icon holds one position. At h-11
    // vs h-10 it sat 2px lower when collapsed.
    const stripHeight = bandHeight(chatTabsSource, "CHAT_STRIP_SHELL_CLS");
    const workbenchHeight = bandHeight(
      workbenchPaneSource,
      "WORKBENCH_HEADER_CLS",
    );

    expect(stripHeight).toBe("h-10");
    expect(workbenchHeight).toBe("h-10");
    expect(stripHeight).toBe(workbenchHeight);

    // Same trailing gutter on both, so the icon's x matches too.
    expect(classList(chatTabsSource, "CHAT_STRIP_TRAILING_CLS")).toContain(
      "pr-2",
    );
    expect(classList(workbenchPaneSource, "WORKBENCH_HEADER_CLS")).toContain(
      "pr-2",
    );
  });

  it("sets an unfocused pane apart by the owner's 80% dim alone, which keeps the text people read at AA", () => {
    // 2026-11-09: split panes share bg1 and run flush with no edge of their
    // own, so an unfocused pane's dimmed strip and body tell them apart (its
    // edge did from 2026-11-07). The former bg1/30 veil, a wash
    // laid OVER the content, pushed every tier below WCAG AA. The owner chose
    // 80%, the look of Cursor's unfocused panes, accepting that the quietest
    // tier, fg3, dips below AA there in both themes, and so does Light's fg2
    // since the 2026-11-25 tiers (#5E5955, 4.3:1 dimmed) — only while the pane
    // is unfocused (styles/policy/contrast-contract.json holds the rest-state
    // floors). fg1 stays at AA in both themes and Dark's fg2 too; any further
    // dip fails.
    expect(paneLayoutSource).not.toContain("[--pane-bg:");
    expect(paneLayoutSource).not.toMatch(/bg-bg1\/\d+ pointer-events-none absolute inset-0/);
    const dim = /split && !isFocused && "\*:opacity-(\d+)"/.exec(paneLayoutSource);
    expect(dim).not.toBeNull();
    const alpha = Number(dim?.[1]) / 100;
    expect(alpha).toBe(0.8);
    const themes = { dark: readThemes().dark, light: readThemes().light };
    const belowFloor: string[] = [];
    for (const [name, theme] of Object.entries(themes)) {
      const pane = resolveRgb(theme, "bg1");
      for (const [tier, floor] of [["fg1", 4.5], ["fg2", 4.5], ["fg3", 4.5]] as const) {
        const dimmed = resolveSurface(theme, `${tier}/${alpha}@bg1`);
        if (contrastRatio(dimmed, pane) < floor) belowFloor.push(`${name} ${tier}`);
      }
    }
    expect(belowFloor).toEqual(["dark fg3", "light fg2", "light fg3"]);

    // The two column-level controls still sit above pane-level layers: they act
    // on the whole workspace/column and only borrow a corner of one pane's strip.
    for (const cls of ["CHAT_STRIP_LEADING_CLS", "CHAT_STRIP_TRAILING_CLS"]) {
      const classes = classList(chatTabsSource, cls);
      expect(classes).toContain("z-chrome");
      // z-index needs a positioned element to apply at all.
      expect(classes).toContain("relative");
    }

    // The pane's OWN strip controls need no lift of their own.
    for (const cls of ["HISTORY_CONTROL_CLS", "PANE_MENU_CONTROL_CLS"]) {
      expect(classString(chatTabsSource, cls)).not.toMatch(/\bz-\d+\b/);
    }
  });

  it("keeps the no-workspace placeholder band carrying the same slots", () => {
    // Without this the toggle disappears (and the band's height jumps) on any
    // destination that has not resolved a workspace yet.
    expect(paneLayoutSource).toContain('data-chat-strip-leading=""');
    expect(paneLayoutSource).toContain('data-chat-strip-trailing=""');
    expect(paneLayoutSource).toContain("CHAT_STRIP_LEADING_CLS");
    expect(paneLayoutSource).toContain("CHAT_STRIP_TRAILING_CLS");
    // It consumes the strip's own shell class rather than restating the height,
    // which is how the two bands drifted apart in the first place.
    expect(paneLayoutSource).toContain(
      "className={CHAT_STRIP_SHELL_CLS} data-tauri-drag-region",
    );
    expect(paneLayoutSource).not.toMatch(/const STRIP_SHELL_CLS =/);
  });
});
