// Every shortcut Zeros lists under ⌥⌘/ and the keys it has by default. The list
// renders this in order, and the window and the main process ask it which keys a
// command answers to. A key of General or View written elsewhere would go stale.
//
// Keys are written the macOS way, modifiers first, then the key (↵ Return,
// ← → ↑ ↓ arrows).

export interface ShortcutDef {
  /** Stable, unique, kebab-case id. */
  id: string;
  /** Human label shown as the row's primary text. */
  label: string;
  /** One or more key-combo chords, each rendered as its own <Kbd> chip.
   *  Usually a single chord, e.g. ["⌘T"]. */
  keys: readonly string[];
  /** Control works in place of Command too: everywhere, or only off macOS,
   *  where text fields and terminals on a Mac need it. Never shown. In a Mac's
   *  terminal Control with a letter alone is always the program's. */
  control?: "everywhere" | "off-mac";
  /** Further keys that work and are never shown. */
  also?: readonly string[];
  /** The menu bar runs its standard keys, and goes by what a key types. */
  menu?: true;
  /** Where it works, when that is only a part of the window. There it wins over a
   *  shortcut with the same keys that works everywhere. */
  place?: "terminal" | "composer" | "find-bar";
  /** Why its keys stay as they are. */
  fixed?: string;
  /** Extra never-shown search terms that widen fuzzy matching. */
  keywords?: readonly string[];
}

export interface ShortcutCategory {
  /** Stable, unique, kebab-case id. */
  id: string;
  /** Group heading / tab label shown for the category. */
  label: string;
  shortcuts: readonly ShortcutDef[];
}

const NOT_YET = "Can't be changed yet";
const SEND_KEY = "Chosen in Settings, General";
const TEXT_CURSOR = "Shares its keys with the text cursor";

const CATEGORIES = [
  {
    id: "general",
    label: "General",
    shortcuts: [
      {
        id: "command-palette",
        label: "Open command palette",
        keys: ["⌘K"],
        control: "off-mac",
        keywords: ["search", "commands", "workspaces", "chats", "files", "actions", "settings"],
      },
      {
        id: "search-files",
        label: "Search files by name",
        keys: ["⌘P"],
        keywords: ["open", "find", "go to file", "quick open", "palette"],
      },
      {
        id: "search-text",
        label: "Search text in files",
        keys: ["⇧⌘F"],
        keywords: ["find", "grep", "code", "content", "lines", "workspace"],
      },
      {
        id: "show-shortcuts",
        label: "Show all shortcuts",
        keys: ["⌥⌘/"],
        control: "everywhere",
        also: ["⇧⌥⌘/"],
        keywords: ["keyboard", "keys", "cheatsheet", "help", "palette"],
      },
      {
        id: "open-settings",
        label: "Open Settings",
        keys: ["⌘,"],
        menu: true,
        keywords: ["preferences", "options", "configuration"],
      },
      {
        id: "open-folder",
        label: "Open folder…",
        keys: ["⇧⌘O"],
        menu: true,
        keywords: ["project", "repository", "directory"],
      },
      {
        id: "send-feedback",
        label: "Send feedback",
        keys: ["⌥⌘F"],
        control: "everywhere",
        keywords: ["bug", "report", "issue", "logs", "support", "help"],
      },
      {
        id: "close-window",
        label: "Close window",
        keys: ["⇧⌘W"],
        menu: true,
      },
      {
        id: "quit",
        label: "Quit Zeros",
        keys: ["⌘Q"],
        menu: true,
        fixed: "Mac apps always quit with ⌘Q",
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
        control: "everywhere",
        keywords: ["navigation", "left", "panel", "collapse", "hide", "show"],
      },
      {
        id: "move-sidebar-group",
        label: "Move sidebar section or group (on its header)",
        keys: ["⌥↑", "⌥↓"],
        fixed: TEXT_CURSOR,
        keywords: ["repository", "status", "pinned", "reorder", "order", "up", "down"],
      },
      {
        id: "toggle-right-panel",
        label: "Toggle right panel",
        keys: ["⌥⌘B"],
        control: "everywhere",
        keywords: ["column", "sidebar", "workspace", "collapse"],
      },
      {
        id: "toggle-both-sides",
        label: "Toggle sidebar and right panel",
        keys: ["⌘."],
        control: "off-mac",
        keywords: ["both", "sides", "hide", "show", "focus", "zen", "full width"],
      },
      {
        id: "open-browser",
        label: "Open Browser",
        keys: ["⇧⌘B"],
        control: "everywhere",
        keywords: ["web", "url", "site", "internet", "right panel"],
      },
      {
        id: "browser-design-mode",
        label: "Toggle Design Mode (in Browser and HTML previews)",
        keys: ["⇧⌘D"],
        control: "everywhere",
        keywords: ["browser", "annotate", "pick", "element", "inspect", "html", "artifact"],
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
        fixed: NOT_YET,
        keywords: ["terminal", "shell", "setup", "run", "switch", "tab", "number"],
      },
      {
        id: "toggle-theme",
        label: "Toggle theme",
        keys: ["⇧⌥⌘T"],
        control: "everywhere",
        keywords: ["dark", "light", "appearance", "mode"],
      },
      {
        id: "toggle-fullscreen",
        label: "Toggle full screen",
        keys: ["⌃⌘F"],
        menu: true,
        fixed: "macOS sets these keys",
      },
      {
        id: "zoom-in",
        label: "Zoom in",
        keys: ["⌘="],
        menu: true,
        fixed: NOT_YET,
        keywords: ["bigger", "larger"],
      },
      {
        id: "zoom-out",
        label: "Zoom out",
        keys: ["⌘-"],
        menu: true,
        fixed: NOT_YET,
        keywords: ["smaller"],
      },
      {
        id: "reset-zoom",
        label: "Reset zoom",
        keys: ["⌘0"],
        menu: true,
        fixed: NOT_YET,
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
        fixed: TEXT_CURSOR,
        keywords: ["agent", "conversation", "left", "composer"],
      },
      {
        id: "next-chat",
        label: "Next chat tab (outside composer)",
        keys: ["⌘→"],
        fixed: TEXT_CURSOR,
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
        label: "Find in chat, terminal or Changes",
        keys: ["⌘F"],
        keywords: ["search", "words", "text", "conversation", "terminal", "output", "log", "changes", "diff"],
      },
      {
        id: "find-step",
        label: "Next or previous match (while finding)",
        keys: ["⌘G", "⇧⌘G"],
        place: "find-bar",
        fixed: NOT_YET,
        keywords: ["search", "find", "again"],
      },
      {
        id: "previous-message",
        label: "Previous user message (when the message box is empty)",
        keys: ["⌘↑"],
        fixed: TEXT_CURSOR,
        keywords: ["jump", "scroll", "up"],
      },
      {
        id: "next-message",
        label: "Next user message (when the message box is empty)",
        keys: ["⌘↓"],
        fixed: TEXT_CURSOR,
        keywords: ["jump", "scroll", "down"],
      },
      {
        id: "add-selection-to-chat",
        label: "Add selected text to the chat",
        keys: ["⌘L"],
        control: "everywhere",
        keywords: ["selection", "quote", "reply", "context", "file", "code"],
      },
      {
        id: "focus-message-box",
        label: "Go to the message box",
        keys: ["⌘L"],
        keywords: ["chat", "focus", "composer", "type"],
      },
      {
        id: "open-model-picker",
        label: "Open the model picker (in composer)",
        keys: ["⌘/"],
        place: "composer",
        keywords: ["model", "picker", "favorites", "switch"],
      },
      {
        id: "switch-favorite-model",
        label: "Switch to a favorite model (in composer)",
        keys: ["⌃⌘1–7"],
        place: "composer",
        fixed: NOT_YET,
        keywords: ["model", "favorites", "picker", "switch", "number"],
      },
      {
        id: "cycle-model-effort",
        label: "Cycle the model's effort (in composer)",
        keys: ["⇧⌘/"],
        place: "composer",
        keywords: ["model", "effort", "reasoning", "thinking"],
      },
      {
        id: "toggle-model-fast",
        label: "Toggle Fast mode (in composer)",
        keys: ["⇧⌘E"],
        place: "composer",
        keywords: ["model", "fast", "speed"],
      },
      {
        id: "attach-files",
        label: "Attach files (in composer)",
        keys: ["⌘U"],
        place: "composer",
        keywords: ["attachment", "file", "upload", "image", "picker", "add"],
      },
      {
        id: "cycle-permission-mode",
        label: "Cycle the agent's mode (in composer)",
        keys: ["⇧Tab"],
        place: "composer",
        fixed: NOT_YET,
        keywords: ["permission", "plan", "mode", "approval", "bypass"],
      },
      {
        id: "recall-prompts",
        label: "Bring back earlier prompts (in empty composer)",
        keys: ["↑", "↓"],
        place: "composer",
        fixed: TEXT_CURSOR,
        keywords: ["history", "last", "previous", "message", "resend", "again"],
      },
      {
        id: "composer-line-boundary",
        label: "Move caret to start or end of line",
        keys: ["⌘←", "⌘→"],
        place: "composer",
        fixed: "macOS sets these keys",
        keywords: ["composer", "cursor"],
      },
      {
        id: "composer-document-boundary",
        label: "Move caret to start or end of composer",
        keys: ["⌘↑", "⌘↓"],
        place: "composer",
        fixed: "macOS sets these keys",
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
        fixed: NOT_YET,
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
        place: "composer",
        fixed: SEND_KEY,
        keywords: ["submit", "enter", "return"],
      },
      {
        id: "send-now",
        label: "Send now",
        keys: ["⌘↵"],
        place: "composer",
        fixed: NOT_YET,
        keywords: ["submit", "queue", "flush"],
      },
      {
        id: "move-queued-message",
        label: "Move queued message",
        keys: ["⌥↑", "⌥↓"],
        place: "composer",
        fixed: NOT_YET,
        keywords: ["queue", "reorder", "order", "up", "down"],
      },
      {
        id: "stop-agent",
        label: "Stop agent",
        keys: ["⇧⌘⌫"],
        control: "everywhere",
        keywords: ["cancel", "interrupt", "turn", "delete", "backspace"],
      },
      {
        id: "insert-line-break",
        label: "Insert line break",
        keys: ["⇧↵"],
        place: "composer",
        fixed: SEND_KEY,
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
        control: "everywhere",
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
        place: "composer",
        fixed: NOT_YET,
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
        place: "terminal",
        keywords: ["terminal", "shell", "tab"],
      },
      {
        id: "new-terminal",
        label: "New terminal (in a terminal)",
        keys: ["⌘T"],
        place: "terminal",
        keywords: ["terminal", "shell", "tab"],
      },
      {
        id: "clear-terminal",
        label: "Clear terminal (in a terminal)",
        keys: ["⌘K"],
        place: "terminal",
        keywords: ["terminal", "shell", "screen", "scrollback", "output", "history"],
      },
      {
        id: "workspace-by-number",
        label: "Go to tab 1–8, ⌘9 for the last",
        keys: ["⌘1–9"],
        fixed: NOT_YET,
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
        control: "off-mac",
        keywords: ["build", "start", "dev", "execute"],
      },
      {
        id: "open-worktree",
        label: "Open file or workspace in default app",
        keys: ["⌘O"],
        keywords: ["editor", "external", "worktree", "reveal", "file"],
      },
      {
        id: "copy-workspace-path",
        label: "Copy workspace path",
        keys: ["⌘C"],
        fixed: "⌘C always copies",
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
        fixed: NOT_YET,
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
] as const satisfies readonly ShortcutCategory[];

export type ShortcutId = (typeof CATEGORIES)[number]["shortcuts"][number]["id"];
/** A row's second set of keys is a command of its own. */
export type ShortcutSlotId = ShortcutId | "cycle-chat-tabs.2" | "parent-session.2" | "next-tab.2";

export const SHORTCUT_CATEGORIES: readonly ShortcutCategory[] = CATEGORIES;

/** The commands of the Design tab that have keys with ⌘ or a function key. While it
 *  has the keyboard they win. Design's own list is features/design-workspace/design-palette.ts.
 *  `newTab`: only the new Design tab has it. */
export const DESIGN_SHORTCUTS: readonly { id: string; label: string; keys: string; newTab?: true }[] = [
  { id: "duplicate", label: "Duplicate", keys: "⌘D" },
  { id: "copy", label: "Copy", keys: "⌘C" },
  { id: "rename", label: "Rename", keys: "F2", newTab: true },
  { id: "cut", label: "Cut", keys: "⌘X" },
  { id: "agent", label: "Ask agent", keys: "⌘L" },
  { id: "group", label: "Group", keys: "⌘G" },
  { id: "frame-selection", label: "Put in a frame", keys: "⌥⌘G" },
  { id: "ungroup", label: "Ungroup", keys: "⇧⌘G" },
  { id: "bold", label: "Bold", keys: "⌘B" },
  { id: "only-canvas", label: "Show only the canvas", keys: "⌘.", newTab: true },
  { id: "undo", label: "Undo", keys: "⌘Z" },
  { id: "redo", label: "Redo", keys: "⇧⌘Z" },
  { id: "properties", label: "Show or hide the properties", keys: "⌘\\" },
];

/** The cmdk `value` a row filters on: label + chords + keywords + category
 *  + id, joined into one blob (cmdk lowercases and subsequence-matches).
 *  Category label is included so typing a category name (e.g. "view") matches
 *  all of its shortcuts. */
export function shortcutSearchValue(
  shortcut: ShortcutDef,
  category: ShortcutCategory,
  keys: readonly string[] = shortcut.keys,
): string {
  return [
    category.label,
    shortcut.label,
    keys.join(" "),
    ...(shortcut.keywords ?? []),
    shortcut.id,
  ].join(" ");
}
