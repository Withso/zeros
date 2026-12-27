// ──────────────────────────────────────────────────────────
// Shortcuts catalog — the app's first central keybinding registry
// ──────────────────────────────────────────────────────────
//
// Until now every shortcut was hand-rolled in its own component and its UI
// hint string was duplicated inline. This file is the single source of truth
// for the ⌥⌘/ shortcuts palette: a flat, data-only list of the shortcuts we
// ship today, grouped into the four review buckets — General, View, Chats,
// Workspace. It intentionally describes shortcuts (label + chord + category)
// rather than wiring their actions; the palette is a discovery / review
// surface for now, and executing a row from here is a follow-up. Add, retitle,
// and recategorize entries here — the palette renders whatever this exports,
// in order.
//
// Chord glyphs use the macOS convention (⌃⌥⇧⌘ ordering, then the key):
//   ⌘ Command · ⇧ Shift · ⌥ Option · ⌃ Control · ↵ Return
//   ← → ↑ ↓ arrows
// ──────────────────────────────────────────────────────────

import { sendKeyNames, type SendKey } from "../features/settings/send-key";

export interface ShortcutDef {
  /** Stable, unique, kebab-case id. */
  id: string;
  /** Human label shown as the row's primary text. */
  label: string;
  /** One or more key-combo chords, each rendered as its own <Kbd> chip.
   *  Usually a single chord, e.g. ["⌘T"]. */
  keys: string[];
  /** Extra never-shown search terms that widen fuzzy matching. */
  keywords?: string[];
}

export interface ShortcutCategory {
  /** Stable, unique, kebab-case id. */
  id: string;
  /** Group heading / tab label shown for the category. */
  label: string;
  shortcuts: ShortcutDef[];
}

export const SHORTCUT_CATEGORIES: ShortcutCategory[] = [
  {
    id: "general",
    label: "General",
    shortcuts: [
      {
        id: "command-palette",
        label: "Open command palette",
        keys: ["⌘K"],
        keywords: ["search", "commands", "workspaces", "chats", "files", "actions", "settings"],
      },
      {
        id: "search-files",
        label: "Search files",
        keys: ["⌘P"],
        keywords: ["open", "find", "go to file", "quick open", "palette"],
      },
      {
        id: "show-shortcuts",
        label: "Show all shortcuts",
        keys: ["⌥⌘/"],
        keywords: ["keyboard", "keys", "cheatsheet", "help", "palette"],
      },
      {
        id: "open-settings",
        label: "Open Settings",
        keys: ["⌘,"],
        keywords: ["preferences", "options", "configuration"],
      },
      {
        id: "open-folder",
        label: "Open folder…",
        keys: ["⇧⌘O"],
        keywords: ["project", "repository", "directory"],
      },
      {
        id: "send-feedback",
        label: "Send feedback",
        keys: ["⌥⌘F"],
        keywords: ["bug", "report", "issue", "logs", "support", "help"],
      },
      {
        id: "close-window",
        label: "Close window",
        keys: ["⇧⌘W"],
      },
      {
        id: "quit",
        label: "Quit Zeros",
        keys: ["⌘Q"],
        keywords: ["exit"],
      },
    ],
  },
  {
    id: "view",
    label: "View",
    shortcuts: [
      {
        id: "previous-side-tab",
        label: "Previous side column tab (including composer)",
        keys: ["⌥⌘←"],
        keywords: ["workbench", "left", "files", "changes", "browser", "terminal"],
      },
      {
        id: "next-side-tab",
        label: "Next side column tab (including composer)",
        keys: ["⌥⌘→"],
        keywords: ["workbench", "right", "files", "changes", "browser", "terminal"],
      },
      {
        id: "toggle-sidebar",
        label: "Toggle sidebar",
        keys: ["⌘B"],
        keywords: ["navigation", "left", "panel", "collapse", "hide", "show"],
      },
      {
        id: "toggle-right-panel",
        label: "Toggle right panel",
        keys: ["⌥⌘B"],
        keywords: ["column", "sidebar", "workspace", "collapse"],
      },
      {
        id: "toggle-both-sides",
        label: "Toggle sidebar and right panel",
        keys: ["⌘."],
        keywords: ["both", "sides", "hide", "show", "focus", "zen", "full width"],
      },
      {
        id: "open-browser",
        label: "Open Browser",
        keys: ["⇧⌘B"],
        keywords: ["web", "url", "site", "internet", "right panel"],
      },
      {
        id: "browser-design-mode",
        label: "Toggle Design Mode (in Browser)",
        keys: ["⇧⌘D"],
        keywords: ["browser", "annotate", "pick", "element", "inspect"],
      },
      {
        id: "focus-terminal",
        label: "Focus terminal, or back to composer",
        keys: ["⌃`"],
        keywords: ["terminal", "shell", "panel", "composer", "jump"],
      },
      {
        id: "toggle-terminal-panel",
        label: "Toggle terminal panel",
        keys: ["⌘J"],
        keywords: ["terminal", "shell", "bottom", "panel", "collapse", "expand"],
      },
      {
        id: "terminal-tab-by-number",
        label: "Go to terminal panel tab 1–9",
        keys: ["⇧⌘1–9"],
        keywords: ["terminal", "shell", "setup", "run", "switch", "tab", "number"],
      },
      {
        id: "toggle-theme",
        label: "Toggle theme",
        keys: ["⇧⌥⌘T"],
        keywords: ["dark", "light", "appearance", "mode"],
      },
      {
        id: "toggle-fullscreen",
        label: "Toggle full screen",
        keys: ["⌃⌘F"],
      },
      {
        id: "zoom-in",
        label: "Zoom in",
        keys: ["⌘="],
        keywords: ["bigger", "larger"],
      },
      {
        id: "zoom-out",
        label: "Zoom out",
        keys: ["⌘-"],
        keywords: ["smaller"],
      },
      {
        id: "reset-zoom",
        label: "Reset zoom",
        keys: ["⌘0"],
        keywords: ["actual size", "100%"],
      },
    ],
  },
  {
    id: "chats",
    label: "Chats",
    shortcuts: [
      {
        id: "new-chat",
        label: "New chat",
        keys: ["⌘T"],
        keywords: ["tab", "agent", "conversation"],
      },
      {
        id: "new-terminal-agent",
        label: "New terminal agent",
        keys: ["⇧⌘T"],
        keywords: ["tab", "shell"],
      },
      {
        id: "add-child-session",
        label: "Add child session",
        keys: ["⌥⌘T"],
        keywords: ["session", "subagent", "branch", "handoff", "parent"],
      },
      {
        id: "copy-chat",
        label: "Copy chat as Markdown",
        keys: ["⌥⌘C"],
        keywords: ["transcript", "clipboard", "export", "share"],
      },
      {
        id: "fork-chat",
        label: "Fork chat to new tab",
        keys: ["⌥⌘↵"],
        keywords: ["branch", "duplicate", "copy", "transcript", "turn"],
      },
      {
        id: "previous-chat",
        label: "Previous chat tab (outside composer)",
        keys: ["⌘←"],
        keywords: ["agent", "conversation", "left", "composer"],
      },
      {
        id: "next-chat",
        label: "Next chat tab (outside composer)",
        keys: ["⌘→"],
        keywords: ["agent", "conversation", "right", "composer"],
      },
      {
        id: "cycle-chat-tabs",
        label: "Previous or next chat tab (also in composer)",
        keys: ["⇧⌘[", "⇧⌘]"],
        keywords: ["agent", "conversation", "switch", "cycle", "composer", "bracket"],
      },
      {
        id: "parent-session",
        label: "Previous or next parent session",
        keys: ["⌘[", "⌘]"],
        keywords: ["session", "child", "subagent", "switch", "bracket"],
      },
      {
        id: "next-chat-needs-you",
        label: "Next chat that needs you",
        keys: ["⇧⌘U"],
        keywords: ["unread", "question", "approval", "attention", "waiting", "jump"],
      },
      {
        id: "find",
        label: "Find in chat or terminal",
        keys: ["⌘F"],
        keywords: ["search", "words", "text", "conversation", "terminal", "output", "log"],
      },
      {
        id: "find-step",
        label: "Next or previous match (while finding)",
        keys: ["⌘G", "⇧⌘G"],
        keywords: ["search", "find", "again"],
      },
      {
        id: "previous-message",
        label: "Previous user message (when the message box is empty)",
        keys: ["⌘↑"],
        keywords: ["jump", "scroll", "up"],
      },
      {
        id: "next-message",
        label: "Next user message (when the message box is empty)",
        keys: ["⌘↓"],
        keywords: ["jump", "scroll", "down"],
      },
      {
        id: "add-selection-to-chat",
        label: "Add selected text to the chat",
        keys: ["⌘L"],
        keywords: ["selection", "quote", "reply", "context", "file", "code"],
      },
      {
        id: "open-model-picker",
        label: "Open the model picker (in composer)",
        keys: ["⌘/"],
        keywords: ["model", "picker", "favorites", "switch"],
      },
      {
        id: "switch-favorite-model",
        label: "Switch to a favorite model (in composer)",
        keys: ["⌃⌘1–7"],
        keywords: ["model", "favorites", "picker", "switch", "number"],
      },
      {
        id: "cycle-model-effort",
        label: "Cycle the model's effort (in composer)",
        keys: ["⇧⌘/"],
        keywords: ["model", "effort", "reasoning", "thinking"],
      },
      {
        id: "toggle-model-fast",
        label: "Toggle Fast mode (in composer)",
        keys: ["⇧⌘E"],
        keywords: ["model", "fast", "speed"],
      },
      {
        id: "attach-files",
        label: "Attach files (in composer)",
        keys: ["⌘U"],
        keywords: ["attachment", "file", "upload", "image", "picker", "add"],
      },
      {
        id: "cycle-permission-mode",
        label: "Cycle the agent's mode (in composer)",
        keys: ["⇧Tab"],
        keywords: ["permission", "plan", "mode", "approval", "bypass"],
      },
      {
        id: "recall-prompts",
        label: "Bring back earlier prompts (in empty composer)",
        keys: ["↑", "↓"],
        keywords: ["history", "last", "previous", "message", "resend", "again"],
      },
      {
        id: "composer-line-boundary",
        label: "Move caret to start or end of line",
        keys: ["⌘←", "⌘→"],
        keywords: ["composer", "cursor"],
      },
      {
        id: "composer-document-boundary",
        label: "Move caret to start or end of composer",
        keys: ["⌘↑", "⌘↓"],
        keywords: ["cursor"],
      },
      {
        id: "scroll-agent-panel-top",
        label: "Scroll agent panel to top (when the message box is empty)",
        keys: ["⇧⌘↑"],
        keywords: ["chat", "conversation", "start", "up"],
      },
      {
        id: "scroll-agent-panel-bottom",
        label: "Scroll agent panel to bottom (when the message box is empty)",
        keys: ["⇧⌘↓"],
        keywords: ["chat", "conversation", "end", "latest", "down"],
      },
      {
        id: "scroll-agent-panel-page",
        label: "Scroll agent panel by a page",
        keys: ["Page Up", "Page Down"],
        keywords: ["chat", "conversation", "read", "fn"],
      },
      {
        id: "toggle-all-steps",
        label: "Open or fold all steps",
        keys: ["⌃O"],
        keywords: ["expand", "collapse", "work", "tool calls", "thinking"],
      },
      {
        id: "send-message",
        label: "Send message",
        keys: ["↵"],
        keywords: ["submit", "enter", "return"],
      },
      {
        id: "send-now",
        label: "Send now",
        keys: ["⌘↵"],
        keywords: ["submit", "queue", "flush"],
      },
      {
        id: "move-queued-message",
        label: "Move queued message",
        keys: ["⌥↑", "⌥↓"],
        keywords: ["queue", "reorder", "order", "up", "down"],
      },
      {
        id: "stop-agent",
        label: "Stop agent",
        keys: ["⇧⌘⌫"],
        keywords: ["cancel", "interrupt", "turn", "delete", "backspace"],
      },
      {
        id: "insert-line-break",
        label: "Insert line break",
        keys: ["⇧↵"],
        keywords: ["newline", "soft return"],
      },
    ],
  },
  {
    id: "workspace",
    label: "Workspace",
    shortcuts: [
      {
        id: "go-home",
        label: "Go to Home",
        keys: ["⇧⌘H"],
        keywords: ["dashboard", "workspaces"],
      },
      {
        id: "create-workspace",
        label: "New tab (create a workspace)",
        keys: ["⌘N"],
        keywords: ["new", "page", "composer", "tab"],
      },
      {
        id: "create-workspace-from-source",
        label: "Create a workspace from a branch or PR",
        keys: ["⇧⌘N"],
        keywords: ["new", "pull request", "existing", "tab"],
      },
      {
        id: "create-workspace-without-sending",
        label: "Create a workspace without sending the prompt",
        keys: ["⌥↵"],
        keywords: ["new", "draft", "unsent", "hold", "prompt"],
      },
      {
        id: "close-tab",
        label: "Close tab",
        keys: ["⌘W"],
        keywords: ["workspace", "tab"],
      },
      {
        id: "close-terminal",
        label: "Close terminal (in a terminal)",
        keys: ["⌘W"],
        keywords: ["terminal", "shell", "tab"],
      },
      {
        id: "new-terminal",
        label: "New terminal (in a terminal)",
        keys: ["⌘T"],
        keywords: ["terminal", "shell", "tab"],
      },
      {
        id: "workspace-by-number",
        label: "Go to tab 1–8, ⌘9 for the last",
        keys: ["⌘1–9"],
        keywords: ["switch", "tab", "workspace"],
      },
      {
        id: "next-tab",
        label: "Next or previous tab",
        keys: ["⌃Tab", "⌃⇧Tab"],
        keywords: ["switch", "tab", "workspace", "cycle"],
      },
      {
        id: "previous-workspace",
        label: "Previous workspace",
        keys: ["⌥⌘↑"],
        keywords: ["switch", "up", "sidebar", "sort", "composer"],
      },
      {
        id: "next-workspace",
        label: "Next workspace",
        keys: ["⌥⌘↓"],
        keywords: ["switch", "down", "sidebar", "sort", "composer"],
      },
      {
        id: "archive-workspace",
        label: "Archive workspace",
        keys: ["⇧⌘A"],
        keywords: ["close", "finish", "done", "remove", "clear"],
      },
      {
        id: "run",
        label: "Run",
        keys: ["⌘R"],
        keywords: ["build", "start", "dev", "execute"],
      },
      {
        id: "open-worktree",
        label: "Open the shown file, or the workspace, in default app",
        keys: ["⌘O"],
        keywords: ["editor", "external", "worktree", "reveal", "file"],
      },
      {
        id: "copy-workspace-path",
        label: "Copy workspace path",
        keys: ["⌘C"],
        keywords: ["worktree", "clipboard", "directory"],
      },
      {
        id: "copy-link",
        label: "Copy chat or workspace link",
        keys: ["⌃⌘C"],
        keywords: ["share", "url", "deep link", "clipboard"],
      },
      {
        id: "toggle-file-viewed",
        label: "Mark the file on screen viewed or unviewed",
        keys: ["⌥⌘V"],
        keywords: ["changes", "diff", "review", "reviewed", "checkbox"],
      },
      {
        id: "previous-review-comment",
        label: "Previous comment in Changes",
        keys: ["⌥⌘K"],
        keywords: ["changes", "diff", "review", "discussion", "jump"],
      },
      {
        id: "next-review-comment",
        label: "Next comment in Changes",
        keys: ["⌥⌘J"],
        keywords: ["changes", "diff", "review", "discussion", "jump"],
      },
      {
        id: "toggle-file-preview",
        label: "Switch between preview and code",
        keys: ["⌘E"],
        keywords: ["files", "markdown", "svg", "html", "source", "rendered", "view"],
      },
      {
        id: "save-file",
        label: "Save file (in the file editor)",
        keys: ["⌘S"],
        keywords: ["write", "editor", "source"],
      },
      {
        id: "git-show-uncommitted",
        label: "Show uncommitted changes",
        keys: ["⇧⌘C"],
        keywords: ["git", "changes", "diff", "working tree"],
      },
      {
        id: "git-create-pr",
        label: "Create pull request",
        keys: ["⇧⌘P"],
        keywords: ["git", "pr", "open"],
      },
      {
        id: "git-commit-and-push",
        label: "Commit and push",
        keys: ["⇧⌘K"],
        keywords: ["git", "commit", "push", "publish"],
      },
      {
        id: "git-pull",
        label: "Pull",
        keys: ["⌥⌘L"],
        keywords: ["git", "fetch", "update", "latest"],
      },
      {
        id: "git-merge",
        label: "Merge pull request",
        keys: ["⇧⌘M"],
        keywords: ["git", "pr", "land"],
      },
      {
        id: "git-fix-checks",
        label: "Fix failing checks",
        keys: ["⇧⌘X"],
        keywords: ["git", "ci", "failing", "errors", "tests"],
      },
      {
        id: "git-open-on-github",
        label: "Open on GitHub",
        keys: ["⇧⌘G"],
        keywords: ["git", "pr", "repository", "browser"],
      },
    ],
  },
];

/** The list for the chosen "Send messages with". Only the message box's own
 *  rows differ. */
export function shortcutCategories(sendKey: SendKey): ShortcutCategory[] {
  if (sendKey === "enter") return SHORTCUT_CATEGORIES;
  const { glyph } = sendKeyNames(sendKey);
  const changed: Record<string, Partial<ShortcutDef>> = {
    "send-message": { keys: [glyph] },
    "send-now": { label: "Send now (on a selected queued message)", keys: [glyph] },
    "insert-line-break": { keys: ["↵", "⇧↵"] },
  };
  return SHORTCUT_CATEGORIES.map((category) => ({
    ...category,
    shortcuts: category.shortcuts.map((shortcut) => ({ ...shortcut, ...changed[shortcut.id] })),
  }));
}

/** The cmdk `value` a row filters on: label + chords + keywords + category
 *  + id, joined into one blob (cmdk lowercases and subsequence-matches).
 *  Category label is included so typing a category name (e.g. "view") matches
 *  all of its shortcuts. */
export function shortcutSearchValue(
  shortcut: ShortcutDef,
  category: ShortcutCategory,
): string {
  return [
    category.label,
    shortcut.label,
    shortcut.keys.join(" "),
    ...(shortcut.keywords ?? []),
    shortcut.id,
  ].join(" ");
}
