import {
  changesHistorySchema,
  type ChangesHistory,
} from "@zeros/protocol/changes-history";

import type { BrowserTabVariant } from "../../features/browser/variant-types";
import { validSkillSource, type SkillSource } from "../../platform/skill-source";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import {
  isBrowserProductId,
  normalizeBrowserAppearance,
  type BrowserAppearance,
} from "@zeros/protocol/browser-tools";
import {
  isSimulatorDeviceId,
  isSimulatorPlatform,
  simulatorPlatformLabel,
  type SimulatorPlatform,
} from "@zeros/protocol/simulators";
import {
  Diff as DiffIcon,
  Globe,
  File as FileIcon,
  Bot,
  GitPullRequestArrow,
  MessageCircle,
  Smartphone,
  Terminal,
  PenTool,
  type LucideIcon,
} from "lucide-react";

export type WorkbenchTabType =
  | "design"
  | "changes"
  | "review"
  | "agents"
  | "browser"
  | "terminal"
  | "files"
  | "simulator"
  | "chat";
export type ReviewSubtab =
  | "overview"
  | "description"
  | "activity"
  | "checks"
  | "commits"
  /** The published pull request diff, where Post to PR works. It has no
   *  sub-tab: the Overview rail's Open changes reaches it until posting
   *  moves to the Changes tab. */
  | "changes";
export type ChangesViewMode = "flat" | "tree";
export type ViewerMode = "diff" | "preview" | "edit";

/** A 1-based line (and optional column) a File tab scrolls to once. */
export interface FileReveal {
  path: string;
  line: number;
  column?: number;
  nonce: number;
}

/** Persistable, non-authority identity used to re-admit a live preview.
 * The current opaque port id and provider URL stay volatile. */
export interface BrowserPreviewSource {
  chatId: string;
  port: number;
  /** Exact non-authority native identities; never reselect by display port. */
  executionId?: string;
  portId?: string;
}

import { normalizeFileGroup, type FileGroup } from "./file-group";

export interface WorkbenchTab {
  id: string;
  type: WorkbenchTabType;
  title: string;
  /** Only Changes and Review are pinned. Browser tabs and EXTRA File tabs are
   *  always removable (including a blank "Open file" from + → File); the one
   *  `fixed` Files home is permanent too, but via its own flag below. */
  pinned?: boolean;
  /** Files only: THE workspace's permanent Files home. Exactly one per
   *  workspace (normalizeWorkbenchTabs enforces and seeds it) and it owns the
   *  leading tab slot. It can never be removed: closing it closes its FILE,
   *  reverting the tab to the blank "Open file" tree — so direct opens always
   *  have a stable first destination (see blankFixedFilesTab). */
  fixed?: boolean;
  /** Files + Changes tabs: the currently-open file (repo-relative POSIX path).
   *  Drives the right-pane viewer AND (Files only) the tab label. On the
   *  Changes tab it's the change selected in its sidebar; on File tabs it's
   *  optional — with none the tab shows its tree + a "select a file" viewer
   *  and is titled "Open file". */
  filePath?: string;
  fileGroup?: FileGroup;
  /** Provider library source; read through discovery, never as a repo path. */
  skillSource?: SkillSource;
  /** Files/Changes tab: open the viewer in Diff mode (vs the read-only source
   *  "Edit" view). Set when the file is opened from the Changes list; cleared
   *  when opened from All Files (the default view follows the entry point,
   *  and re-opening the same file from the other source switches it in place).
   *  The Diff toggle itself is still gated on the file actually having changes. */
  diff?: boolean;
  /** Files/Changes tab: which diff the viewer shows — mirrors the Changes filter
   *  the file was opened from: "all" (worktree vs base = committed + uncommitted),
   *  "uncommitted" (working tree vs HEAD), or "commit" (that commit's own diff,
   *  via `diffSha`). Omitted → "all" (e.g. opened from All Files). */
  diffScope?:
    | "all"
    | "uncommitted"
    | "staged"
    | "unstaged"
    | "commit"
    | "turn"
    | "history";
  /** Files/Changes tab: the commit SHA when `diffScope === "commit"`. */
  diffSha?: string;
  diffHistory?: ChangesHistory;
  /** Files/Changes tab: when `diffScope === "turn"`, the chat + turn whose
   *  agent-authored diff the viewer shows (opened from the per-turn footer
   *  pills or the Changes-tab turn filter). */
  turnChatId?: string;
  turnId?: string;
  /** Files/Changes tab: show the Discard control in the viewer header. Set ONLY
   *  when opened from the "All changes" filter AND the file has uncommitted work
   *  — discard reverts uncommitted edits to HEAD, which only makes sense from
   *  that full-context view (never the uncommitted/commit filters, never All
   *  Files, never a fully-committed file). */
  discardable?: boolean;
  /** Files/Changes tab: the selected change has no representation in HEAD
   *  (untracked or staged-new). This is deliberately separate from an empty
   *  diff: a tracked file also has an empty diff after it is discarded. */
  isNewFile?: boolean;
  /** Files/Changes tab: bumped after a destructive on-disk reset so an Edit-mode
   *  SourceEditor remounts and cannot retain/re-save a pre-discard draft. */
  contentRevision?: number;
  /** Review tab's last selected inner destination, owned by this worktree. */
  reviewSubtab?: ReviewSubtab;
  /** Legacy presentation retained for serialized compatibility. Changes now
   * always displays its sidebar as a folder tree. */
  changesView?: ChangesViewMode;
  /** Legacy body presentation, dropped on restore: Changes always shows
   * every file's diff and scrolls to the requested one. */
  changesPresentation?: "all" | "single";
  /** Explicit tool diff target. An absent/clean file stays in Changes with an
   * empty comparison. Ephemeral; not restored by normalization. */
  changesRequestedFile?: string;
  /** Ephemeral: bumped by each external open, so reopening the same file
   *  scrolls back to it. Not restored by normalization. */
  changesRequestNonce?: number;
  /** Ephemeral: a cited line to scroll to and flash once, for `path` only.
   *  Each open carries a new nonce. Not restored by normalization. */
  fileReveal?: FileReveal;
  /** Explicit Files-tab viewer choice. Changes is a diff-only surface. */
  viewerMode?: ViewerMode;
  /** File tab only: show the editable Diff view whatever the shared Diff view
   *  preference says. Set by a Changes card's Edit file; another file or the
   *  Diff view switch clears it, so the preference itself never changes. */
  diffView?: boolean;
  /** File tab only: whether this tab's workspace tree is visible beside its
   * viewer. Owned by the individual tab so A → B → A restores independently.
   * Blank tabs are always visible/tree-only; direct path tabs start collapsed. */
  fileTreeVisible?: boolean;
  /** Terminal destination: a plain PTY id, a runSessionId, "setup", or "run:add".
   * UI identity only; PTY lifecycle remains in terminal-store. */
  terminalId?: string;
  terminalPlacement?: "tab" | "panel";
  terminalSidebarVisible?: boolean;
  url?: string;
  previewSource?: BrowserPreviewSource;
  /** Durable Zeros conversation that owns an agent-controlled browser tab.
   * The per-process browserSessionId lives only in the activity store. */
  browserConversationId?: string;
  canvasMode?: boolean;
  /** Browser tab: device toolbar open. Shares `viewportWidth/Height` with
   * Canvas mode; the two modes are mutually exclusive. */
  deviceToolbar?: boolean;
  /** Browser tab: device preset id; absent means Custom. Validated on use. */
  devicePreset?: string;
  /** Browser tab: page color scheme; absent means System (follow Zeros). */
  appearance?: BrowserAppearance;
  viewportWidth?: number;
  viewportHeight?: number;
  variants?: BrowserTabVariant[];
  /** Simulator tab: which simulators it offers. */
  simulatorPlatform?: SimulatorPlatform;
  /** Simulator tab: the attached device, as DeviceHub names it. Absent shows
   * the setup screen; a device that no longer exists shows it too. */
  simulatorDeviceId?: string;
  /** Side chat tab: the chat it shows. Its main-column tab is hidden. */
  chatId?: string;
}

/** A bounded, per-workspace browser history used by the + quick-open menu.
 *  Entries survive closing their Browser tab, but never keep iframe state. */
export interface RecentBrowserEntry {
  url: string;
  title: string;
  visitedAt: number;
}

export const MAX_RECENT_BROWSERS = 24;
export const MAX_PERSISTED_WORKBENCH_SCOPES = 128;

export const BROWSER_DEFAULT_WIDTH = 1280;
export const BROWSER_DEFAULT_HEIGHT = 800;
export const BROWSER_MIN_WIDTH = 320;
export const BROWSER_MIN_HEIGHT = 300;
export const BROWSER_VIEWPORT_PRESETS = [
  { label: "Desktop", width: 1440 },
  { label: "Laptop", width: 1280 },
  { label: "Tablet", width: 768 },
  { label: "Mobile", width: 375 },
] as const;

interface TabTypeMeta {
  label: string;
  icon: LucideIcon;
}

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter}`;
}

/** Basename of a POSIX repo-relative path. */
function baseName(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
}

/** Canonical persisted browser URLs are always explicit http(s), bounded, and
 *  credential-free. Unlike address-bar normalization this never guesses a
 *  scheme: persistence is a trust boundary, not user input assistance. */
export function canonicalBrowsableHttpUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  try {
    const url = new URL(raw.trim());
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password
    )
      return "";
    return url.href.length <= 8192 ? url.href : "";
  } catch {
    return "";
  }
}

function isLoopbackBrowserUrl(raw: string): boolean {
  if (!raw) return false;
  try {
    const hostname = new URL(raw).hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "");
    return (
      hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1"
    );
  } catch {
    return false;
  }
}

function normalizedPreviewSource(
  raw: unknown,
  url: string,
): BrowserPreviewSource | undefined {
  if (!isLoopbackBrowserUrl(url) || !raw || typeof raw !== "object") {
    return undefined;
  }
  const value = raw as { chatId?: unknown; port?: unknown; executionId?: unknown; portId?: unknown };
  const chatId = typeof value.chatId === "string" ? value.chatId.trim() : "";
  if (
    !chatId ||
    chatId.length > 256 ||
    !Number.isInteger(value.port) ||
    Number(value.port) < 1 ||
    Number(value.port) > 65_535
  ) {
    return undefined;
  }
  const identity = typeof value.executionId === "string" && value.executionId.length <= 512 && typeof value.portId === "string" && /^[A-Za-z0-9_-]{32}$/.test(value.portId)
    ? { executionId: value.executionId, portId: value.portId } : {};
  return { chatId, port: Number(value.port), ...identity };
}

/** Build a closable File tab for a real repo-relative path. `opts` carries the
 *  Diff intent (see the diff* fields on WorkbenchTab). */
export function createFilesTab(
  filePath: string,
  opts?: {
    diff?: boolean;
    diffScope?:
      | "all"
      | "uncommitted"
      | "staged"
      | "unstaged"
      | "commit"
      | "turn"
      | "history";
    diffSha?: string;
    diffHistory?: ChangesHistory;
    turnChatId?: string;
    turnId?: string;
    discardable?: boolean;
    isNewFile?: boolean;
    diffView?: boolean;
  },
): WorkbenchTab {
  if (!filePath.trim()) {
    throw new Error("A File tab requires a non-empty file path");
  }
  return {
    id: nextId("files"),
    type: "files",
    title: baseName(filePath),
    filePath,
    fileTreeVisible: false,
    ...(opts?.diff ? { diff: true } : {}),
    ...(opts?.diffScope ? { diffScope: opts.diffScope } : {}),
    ...(opts?.diffSha ? { diffSha: opts.diffSha } : {}),
    ...(opts?.diffHistory ? { diffHistory: opts.diffHistory } : {}),
    ...(opts?.turnChatId ? { turnChatId: opts.turnChatId } : {}),
    ...(opts?.turnId ? { turnId: opts.turnId } : {}),
    ...(opts?.discardable ? { discardable: true } : {}),
    ...(opts?.isNewFile ? { isNewFile: true } : {}),
    ...(opts?.diffView ? { diffView: true } : {}),
  };
}

/** Build a blank File surface. + → File creates these as EXTRA, closable
 *  tabs; the workspace's permanent Files home is the same shape promoted to
 *  `fixed` by normalizeWorkbenchTabs. Selecting a file fills the tab in place. */
export function createEmptyFilesTab(): WorkbenchTab {
  return {
    id: nextId("files"),
    type: "files",
    title: "Open file",
    fileTreeVisible: true,
  };
}

/** Each terminal has its own workbench identity, distinct from its PTY id. */
export function createTerminalWorkbenchTab(
  terminalId: string,
  title: string,
): WorkbenchTab {
  return {
    id: nextId("terminal"),
    type: "terminal",
    title,
    terminalId,
    terminalPlacement: "tab",
    terminalSidebarVisible: true,
  };
}

/** The blank "Open file" state the FIXED Files home reverts to when its file
 *  closes. Keeps the tab identity (same id, so the strip pill and per-tab
 *  scroll memory survive) while clearing every per-file field — including the
 *  direct-open collapsed-tree preference, so the reverted home is the same
 *  full-width tree a fresh workspace starts with. */
export function blankFixedFilesTab(tab: WorkbenchTab): WorkbenchTab {
  return {
    ...tab,
    title: "Open file",
    filePath: undefined,
    skillSource: undefined,
    fileGroup: undefined,
    fileTreeVisible: true,
    diff: false,
    diffScope: undefined,
    diffSha: undefined,
    diffHistory: undefined,
    turnChatId: undefined,
    turnId: undefined,
    discardable: false,
    isNewFile: false,
    viewerMode: undefined,
    diffView: undefined,
    contentRevision: undefined,
    fileReveal: undefined,
  };
}

/** Where a direct open (agent chat, quick open, Changes advance) lands when
 *  the file isn't open anywhere: the FIXED home first — the user's stable
 *  first destination — then any extra blank, then the caller opens a new tab. */
export function findBlankFilesTab(
  tabs: WorkbenchTab[],
): WorkbenchTab | undefined {
  return (
    tabs.find((t) => t.type === "files" && !t.skillSource && !t.filePath && t.fixed === true) ??
    tabs.find((t) => t.type === "files" && !t.skillSource && !t.filePath)
  );
}

/** How a workbench file open resolves against the current tabs + the ACTIVE tab.
 *  The ACTIVE File tab WINS: it's reused in place even when the clicked file is
 *  already open in another tab. The file list (All Files / Changes) drives that
 *  one tab like a scratchpad, so clicking through it never yanks the user to a
 *  pre-existing tab (the "jumping" we're avoiding). To keep a file around, use
 *  right-click → "Open in new tab".
 *   • replace — the active tab is a File tab → swap its file in place, unless
 *               that would overwrite another path's unsaved draft.
 *   • focus   — no active File tab to reuse (active is the Browser, or activeId
 *               is stale) AND the file is already open → switch to it
 *               (expected when leaving a non-file context; avoids a duplicate).
 *   • new     — no active File tab and the file isn't already open → add a
 *               fresh File tab. */
export type WorkbenchOpenPlan =
  | { kind: "focus"; id: string }
  | { kind: "replace"; id: string }
  | { kind: "new" };

/** Keep expensive File surfaces lazy unless they are active or own an unsaved
 * draft. Browsers preserve iframe state; the pinned home views preserve
 * their resolved lists and PR state. The
 * shared terminal deck owns its retained views across both placements. Clean,
 * inactive File tabs remain the only lazy surface. */
export function shouldMountWorkbenchTab(
  tab: WorkbenchTab,
  activeId: string | null,
  dirtyEditorIds: ReadonlySet<string>,
): boolean {
  return (
    tab.type === "browser" ||
    tab.type === "changes" ||
    tab.type === "review" ||
    tab.id === activeId ||
    dirtyEditorIds.has(tab.id)
  );
}

/** Decide where an opened file lands, given the live tab list + active id. Pure
 *  (no store / React) so the active-tab policy is unit-testable in isolation.
 *  `path` must be the trimmed, non-empty repo-relative path the caller resolved.
 *  Right-click "Open in new tab" and agent-chat refs bypass this on purpose —
 *  they don't reuse the active tab (see use-open-file). */
export function planWorkbenchFileOpen(
  tabs: WorkbenchTab[],
  activeId: string | null,
  path: string,
  activeFileDirty = false,
): WorkbenchOpenPlan {
  // Active File tab → ordinarily reuse it in place, even if `path` is open
  // elsewhere. A dirty editor is the one exception: replacing it with ANOTHER
  // path would unmount its path-keyed SourceEditor and lose unsaved work. Since
  // dirty inactive File tabs remain mounted, focus an existing target — or land
  // in a blank (home first; a blank is never the dirty tab, it has no editor)
  // or a new tab — while the draft stays alive in its original tab.
  const active = tabs.find((t) => t.id === activeId);
  if (active && active.type === "files" && !active.skillSource) {
    if (activeFileDirty && active.filePath !== path) {
      const existing = tabs.find(
        (t) => t.id !== active.id && t.type === "files" && !t.skillSource && t.filePath === path,
      );
      if (existing) return { kind: "focus", id: existing.id };
      const blank = findBlankFilesTab(tabs);
      return blank ? { kind: "replace", id: blank.id } : { kind: "new" };
    }
    return { kind: "replace", id: active.id };
  }
  // No active File tab to reuse (active is a Browser/non-File, or workbench empty):
  // focus the file if it's already open, else fill a blank (the fixed Files
  // home first) before allocating a fresh tab.
  const existing = tabs.find((t) => t.type === "files" && !t.skillSource && t.filePath === path);
  if (existing) return { kind: "focus", id: existing.id };
  const empty = findBlankFilesTab(tabs);
  if (empty) return { kind: "replace", id: empty.id };
  return { kind: "new" };
}

/** Build a closable Browser tab. Multiple Browser tabs may coexist. */
export function createBrowserTab(opts?: {
  url?: string;
  title?: string;
  previewSource?: BrowserPreviewSource;
  browserConversationId?: string;
}): WorkbenchTab {
  const url = canonicalBrowsableHttpUrl(opts?.url);
  const browserConversationId = isBrowserProductId(opts?.browserConversationId)
    ? opts.browserConversationId
    : undefined;
  return {
    id: nextId("browser"),
    type: "browser",
    title: url ? opts?.title?.trim().slice(0, 512) || "Browser" : "Browser",
    url,
    previewSource: normalizedPreviewSource(opts?.previewSource, url),
    ...(browserConversationId ? { browserConversationId } : {}),
  };
}

/** Build a closable Simulator tab. Each tab shows at most one device, and
 * several tabs can show different devices at once. */
export function createSimulatorTab(
  platform: SimulatorPlatform,
  deviceId?: string,
): WorkbenchTab {
  return {
    id: nextId("simulator"),
    type: "simulator",
    title: simulatorPlatformLabel(platform),
    simulatorPlatform: platform,
    ...(isSimulatorDeviceId(deviceId) ? { simulatorDeviceId: deviceId } : {}),
  };
}

/** Build THE Changes tab — a pinned home tab for the branch's
 *  change review surface (PR status row + filterable changed-file sidebar +
 *  diff viewer — see ChangesWorkbenchSurface). One per worktree, can't be closed. Its
 *  file* fields carry the sidebar selection so it survives reloads. */
export function createChangesTab(): WorkbenchTab {
  return {
    id: nextId("changes"),
    type: "changes",
    title: "Changes",
  };
}

/** Build THE Review tab — the pinned PR review surface (ReviewView: PR header /
 *  merge + Changes / Commits / Checks / Reviews). GitHub repositories show
 *  the live PR while the workspace has one and an
 *  explanatory empty state otherwise (PR creation lives in the Changes tab's
 *  PR status row). One per worktree, can't be closed. */
export function createReviewTab(): WorkbenchTab {
  return {
    id: nextId("review"),
    type: "review",
    title: "Review",
  };
}

/** Build THE Agents tab: the workspace's parent sessions and their child
 *  sessions by status. One per worktree, can't be closed. */
export function createAgentsTab(): WorkbenchTab {
  return {
    id: nextId("agents"),
    type: "agents",
    title: "Agents",
  };
}

/** A side chat, shown in the Workbench beside the chat it branched from. */
export function createSideChatTab(chatId: string, title: string): WorkbenchTab {
  return { id: nextId("chat"), type: "chat", title, chatId };
}

const NO_HOSTED_CHATS: ReadonlySet<string> = new Set();

/** The chats a Workbench's side chat tabs show. */
export function chatIdsHostedBy(tabs: readonly WorkbenchTab[] | undefined): ReadonlySet<string> {
  const ids = tabs?.flatMap((tab) => (tab.type === "chat" && tab.chatId ? [tab.chatId] : []));
  return ids?.length ? new Set(ids) : NO_HOSTED_CHATS;
}

/** The path a tab's strip icon resolves from, or null for the type's own glyph.
 *  A File tab showing a file wears that file's type glyph, as in the tree and
 *  mention pills; a blank tab keeps the generic one. */
export function workbenchTabIconPath(tab: WorkbenchTab): string | null {
  if (tab.type !== "files") return null;
  const path = tab.filePath?.trim();
  return path ? path : null;
}

/** The tabs every workspace keeps: the fixed Files home, Design, Changes,
 *  Review and Agents. The strip draws them as text only. */
export function isFixedWorkbenchTab(tab: WorkbenchTab): boolean {
  return (
    tab.type === "design" ||
    tab.type === "changes" ||
    tab.type === "review" ||
    tab.type === "agents" ||
    (tab.type === "files" && tab.fixed === true)
  );
}

/** A tab's name in the strip. The fixed Files home always reads Files, not
 *  its file or blank title; the stored title is left as it is. */
export function workbenchTabStripLabel(tab: WorkbenchTab): string {
  return tab.type === "files" && tab.fixed === true ? "Files" : tab.title;
}

export const TAB_TYPE_META: Record<WorkbenchTabType, TabTypeMeta> = {
  design: { label: "Design", icon: PenTool },
  terminal: { label: "Terminal", icon: Terminal },
  changes: {
    label: "Changes",
    icon: DiffIcon,
  },
  review: {
    label: "Review",
    icon: GitPullRequestArrow,
  },
  agents: {
    label: "Agents",
    icon: Bot,
  },
  browser: {
    label: "Browser",
    icon: Globe,
  },
  files: {
    label: "File",
    icon: FileIcon,
  },
  simulator: {
    label: "Simulator",
    icon: Smartphone,
  },
  chat: {
    label: "Side chat",
    icon: MessageCircle,
  },
};

// Per-worktree tab state lives under ONE key as a { [folder]: slice } map (see
// loadScopes/saveScopes). The pre-per-scope GLOBAL keys below mixed tabs from
// every worktree, so they can't be cleanly attributed — loadScopes drops them.
// Compatibility contract: these established keys intentionally retain their
// former coordinate-based names so upgrades preserve every open workbench tab.
const STORAGE_KEY_SCOPES = "column3-tabs-by-scope-v1"; // gitleaks:allow — localStorage key name
const LEGACY_KEY_TABS = "column3-tabs"; // gitleaks:allow — legacy localStorage key name
const LEGACY_KEY_ACTIVE = "column3-active-tab-id";

/** Retired tab types dropped from persisted state. "pr" was the old synthetic
 *  PR tab; the pinned Review home is a different type, so a stale "pr" entry
 *  drops cleanly. */
// Retire the Context presentation only; `.context` storage and attachment
// references remain valid. migrateScopes also repairs a selected retired tab.
const REMOVED_TAB_TYPES = new Set(["git", "env", "todo", "pr", "context"]);
const CURRENT_TAB_TYPES = new Set<WorkbenchTabType>([
  "design",
  "terminal",
  "changes",
  "review",
  "agents",
  "browser",
  "files",
  "simulator",
  "chat",
]);
const REVIEW_SUBTABS = new Set<ReviewSubtab>([
  "overview",
  "description",
  "activity",
  "checks",
  "commits",
  "changes",
]);
/** Retired sub-tabs land on their successors: the Changes sub-tab became
 *  Overview (its diff lives in the Changes tab) and Reviews became Activity. */
const RETIRED_REVIEW_SUBTABS: Readonly<Record<string, ReviewSubtab>> = {
  changes: "overview",
  reviews: "activity",
};
const CHANGES_VIEW_MODES = new Set<ChangesViewMode>(["flat", "tree"]);
const VIEWER_MODES = new Set<ViewerMode>(["diff", "preview", "edit"]);

function validReviewSubtab(raw: unknown): ReviewSubtab | undefined {
  if (typeof raw !== "string") return undefined;
  const retired = RETIRED_REVIEW_SUBTABS[raw];
  if (retired) return retired;
  return REVIEW_SUBTABS.has(raw as ReviewSubtab) ? (raw as ReviewSubtab) : undefined;
}

function validChangesView(raw: unknown): ChangesViewMode | undefined {
  return typeof raw === "string" &&
    CHANGES_VIEW_MODES.has(raw as ChangesViewMode)
    ? (raw as ChangesViewMode)
    : undefined;
}

function validViewerMode(raw: unknown): ViewerMode | undefined {
  return typeof raw === "string" && VIEWER_MODES.has(raw as ViewerMode)
    ? (raw as ViewerMode)
    : undefined;
}

/** Canonical workbench order: the FIXED Files home (falling back to the first File
 *  tab in lists that predate the flag), then the pinned Design, Changes, and
 *  Review homes, followed by all other closable File/Browser tabs in their
 *  relative order. The leading slot is stable: extra File tabs never migrate
 *  into it while the home exists. */
export function orderWorkbenchTabs(tabs: WorkbenchTab[]): WorkbenchTab[] {
  const design = tabs.find((t) => t.type === "design");
  const changes = tabs.find((t) => t.type === "changes");
  const review = tabs.find((t) => t.type === "review");
  const agents = tabs.find((t) => t.type === "agents");
  const systemIds = new Set(
    [design?.id, changes?.id, review?.id, agents?.id].filter((id): id is string =>
      Boolean(id),
    ),
  );
  const closable = tabs
    .filter((t) => !systemIds.has(t.id))
    .map((t) => (t.pinned ? { ...t, pinned: false } : t));
  const fixedIndex = closable.findIndex(
    (t) => t.type === "files" && t.fixed === true,
  );
  const firstFileIndex =
    fixedIndex >= 0
      ? fixedIndex
      : closable.findIndex((t) => t.type === "files");
  const firstFile = firstFileIndex >= 0 ? closable[firstFileIndex] : null;
  const rest = closable.filter((_, index) => index !== firstFileIndex);
  return [
    ...(firstFile ? [firstFile] : []),
    ...(design ? [{ ...design, pinned: true }] : []),
    ...(changes ? [{ ...changes, pinned: true }] : []),
    ...(review ? [{ ...review, pinned: true }] : []),
    ...(agents ? [{ ...agents, pinned: true }] : []),
    ...rest,
  ];
}

/** Enforce the workbench invariants on a persisted tab list:
 *   • retired types (git/…/pr/context) are dropped;
 *   • exactly ONE Design tab, restoring an older Design tab's identity;
 *   • exactly ONE Changes tab — the first persisted one becomes THE pinned
 *     Changes tab (its sidebar selection survives), or one is seeded;
 *   • exactly ONE Review tab — the first persisted one is promoted, or one is
 *     seeded (always visible; its body renders an empty state without a PR);
 *   • exactly ONE fixed Files home — the first persisted `fixed` File tab
 *     keeps the flag, else the first File tab is promoted (pre-flag slices),
 *     else a blank home is seeded: the Files surface is permanent now, so its
 *     absence can only be legacy state;
 *   • every persisted File tab survives, including blank "Open file" tabs;
 *     extra File tabs stay closable (legacy pins are stripped);
 *   • every persisted Browser tab survives and is closable (legacy pins are
 *     stripped), enabling the multi-browser policy;
 *   • Terminal tabs with a valid destination keep their placement; the retired
 *     generic Terminal tabs without a session identity are removed;
 *   • Simulator tabs with a known platform survive with only their platform
 *     and a well-formed device id; others are removed;
 *   • exactly ONE Agents tab, keeping an older Agents tab's identity;
 *   • order is [fixed Files home, Design, Changes, Review, Agents, ...other
 *     closable tabs].
 *  Result never becomes empty because the home tabs remain. */
export function normalizeWorkbenchTabs(parsed: WorkbenchTab[]): WorkbenchTab[] {
  // Persistence is user-editable and old builds could leave duplicate ids.
  // Validate the small structural core here so one corrupt entry cannot break
  // every workspace's React keys or multi-browser event routing.
  const seenIds = new Set<string>();
  const tabs: WorkbenchTab[] = [];
  for (const raw of parsed as unknown[]) {
    if (!raw || typeof raw !== "object") continue;
    const candidate = raw as Partial<WorkbenchTab> & { type?: unknown };
    if (
      typeof candidate.type !== "string" ||
      REMOVED_TAB_TYPES.has(candidate.type) ||
      !CURRENT_TAB_TYPES.has(candidate.type as WorkbenchTabType)
    )
      continue;
    const type = candidate.type as WorkbenchTabType;
    const rawId = typeof candidate.id === "string" ? candidate.id.trim() : "";
    const id =
      rawId && rawId.length <= 256 && !seenIds.has(rawId)
        ? rawId
        : nextId(type);
    seenIds.add(id);
    tabs.push({
      ...(candidate as WorkbenchTab),
      diffHistory: changesHistorySchema.safeParse(candidate.diffHistory).success
        ? changesHistorySchema.parse(candidate.diffHistory)
        : undefined,
      changesPresentation: undefined,
      changesRequestedFile: undefined,
      changesRequestNonce: undefined,
      fileReveal: undefined,
      id,
      type,
      title: typeof candidate.title === "string" ? candidate.title : "",
    });
  }
  const firstChanges = tabs.find((t) => t.type === "changes");
  const homeDesign: WorkbenchTab = {
    id: tabs.find((t) => t.type === "design")?.id ?? nextId("design"),
    type: "design",
    title: "Design",
    pinned: true,
  };
  const firstReview = tabs.find((t) => t.type === "review");
  const changesFilePath =
    typeof firstChanges?.filePath === "string" && firstChanges.filePath.trim()
      ? firstChanges.filePath.slice(0, 8192)
      : undefined;
  const homeChanges: WorkbenchTab = firstChanges
    ? {
        ...firstChanges,
        title: "Changes",
        pinned: true,
        filePath: changesFilePath,
        reviewSubtab: undefined,
        changesView: validChangesView(firstChanges.changesView),
        browserConversationId: undefined,
        appearance: undefined,
        fileTreeVisible: undefined,
        viewerMode: undefined,
      }
    : { ...createChangesTab(), pinned: true };
  const homeReview: WorkbenchTab = firstReview
    ? {
        ...firstReview,
        title: "Review",
        pinned: true,
        reviewSubtab: validReviewSubtab(firstReview.reviewSubtab),
        changesView: undefined,
        browserConversationId: undefined,
        appearance: undefined,
        viewerMode: undefined,
        fileTreeVisible: undefined,
      }
    : { ...createReviewTab(), pinned: true };
  const firstAgents = tabs.find((t) => t.type === "agents");
  const homeAgents: WorkbenchTab = {
    id: firstAgents?.id ?? nextId("agents"),
    type: "agents",
    title: "Agents",
    pinned: true,
  };
  const seenTerminalIds = new Set<string>();
  const closable: WorkbenchTab[] = tabs
    .filter((t) => {
      if (t.type === "simulator") return isSimulatorPlatform(t.simulatorPlatform);
      if (t.type === "chat") return typeof t.chatId === "string" && !!t.chatId;
      if (t.type !== "terminal")
        return t.type === "files" || t.type === "browser";
      const id = t.terminalId;
      // The retired generic Terminal tab had no session identity. Its PTYs
      // still restore from the established terminal-store persistence key.
      if (
        typeof id !== "string" ||
        !id.trim() ||
        id.length > 256 ||
        Array.from(id).some(
          (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
        ) ||
        seenTerminalIds.has(id)
      )
        return false;
      seenTerminalIds.add(id);
      return true;
    })
    .map((tab) => {
      if (tab.type === "chat") {
        return {
          id: tab.id,
          type: tab.type,
          title: tab.title.trim().slice(0, 512) || "Side chat",
          chatId: tab.chatId,
        };
      }
      if (tab.type === "simulator") {
        // Only its own identity survives: a simulator tab never carries file,
        // browser or terminal state, whatever an older build or an edit left.
        const platform = tab.simulatorPlatform as SimulatorPlatform;
        return {
          id: tab.id,
          type: tab.type,
          title: simulatorPlatformLabel(platform),
          simulatorPlatform: platform,
          ...(isSimulatorDeviceId(tab.simulatorDeviceId)
            ? { simulatorDeviceId: tab.simulatorDeviceId }
            : {}),
        };
      }
      if (tab.type === "terminal") {
        return {
          id: tab.id,
          type: tab.type,
          title: tab.title.trim().slice(0, 512) || "Terminal",
          terminalId: tab.terminalId,
          terminalPlacement:
            tab.terminalPlacement === "panel"
              ? ("panel" as const)
              : ("tab" as const),
          terminalSidebarVisible:
            typeof tab.terminalSidebarVisible === "boolean"
              ? tab.terminalSidebarVisible
              : true,
        };
      }
      if (tab.type === "files") {
        const filePath =
          typeof tab.filePath === "string" && tab.filePath.trim()
            ? tab.filePath.slice(0, 8192)
            : undefined;
        return {
          ...tab,
          pinned: false,
          filePath,
          skillSource: filePath && validSkillSource(tab.skillSource) && tab.skillSource.path === filePath ? tab.skillSource : undefined,
          fileGroup: filePath && !tab.skillSource ? normalizeFileGroup(tab.fileGroup) : undefined,
          reviewSubtab: undefined,
          changesView: undefined,
          browserConversationId: undefined,
          appearance: undefined,
          fileTreeVisible: filePath
            ? typeof tab.fileTreeVisible === "boolean"
              ? tab.fileTreeVisible
              : tab.fileTreeVisible === undefined
                ? true
                : false
            : true,
          viewerMode: filePath ? validViewerMode(tab.viewerMode) : undefined,
          diffView: filePath && tab.diffView === true ? true : undefined,
          title: filePath
            ? tab.title.trim().slice(0, 512) || baseName(filePath)
            : "Open file",
          ...(!filePath
            ? {
                diff: false,
                diffScope: undefined,
                diffSha: undefined,
                diffHistory: undefined,
                turnChatId: undefined,
                turnId: undefined,
                discardable: false,
                isNewFile: false,
              }
            : {}),
        };
      }
      const url = canonicalBrowsableHttpUrl(tab.url);
      const previewSource = normalizedPreviewSource(tab.previewSource, url);
      const browserConversationId = isBrowserProductId(
        tab.browserConversationId,
      )
        ? tab.browserConversationId
        : undefined;
      return {
        ...tab,
        pinned: false,
        fixed: undefined,
        title: url ? tab.title.trim().slice(0, 512) || "Browser" : "Browser",
        url,
        previewSource,
        browserConversationId,
        canvasMode: url ? tab.canvasMode : false,
        deviceToolbar: tab.deviceToolbar === true ? true : undefined,
        devicePreset:
          typeof tab.devicePreset === "string" && tab.devicePreset.length <= 64
            ? tab.devicePreset
            : undefined,
        appearance: normalizeBrowserAppearance(tab.appearance),
        variants: Array.isArray(tab.variants) ? tab.variants : undefined,
        reviewSubtab: undefined,
        changesView: undefined,
        viewerMode: undefined,
        fileTreeVisible: undefined,
      };
    });
  // Exactly one fixed Files home: honor the first persisted flag (coerced —
  // persistence is user-editable), promote the first File tab of a pre-flag
  // slice, and seed a blank home when no File tab survived at all.
  const filesTabs = closable.filter((t) => t.type === "files" && !t.skillSource);
  const fixedId = (filesTabs.find((t) => t.fixed === true) ?? filesTabs[0])?.id;
  const withHome: WorkbenchTab[] = closable.map((t) =>
    t.type === "files" ? { ...t, fixed: t.id === fixedId || undefined } : t,
  );
  if (!fixedId) withHome.unshift({ ...createEmptyFilesTab(), fixed: true });
  return orderWorkbenchTabs([
    homeDesign,
    { ...homeChanges, fixed: undefined },
    { ...homeReview, fixed: undefined },
    homeAgents,
    ...withHome,
  ]);
}

// Tabs belong to a worktree, keyed by its folder path (the identity chats use);
// the store swaps which slice it reads on a worktree switch (workspace-store.ts).

/** One worktree's workbench tab state. */
export interface WorkbenchScopeState {
  /** Legacy workspace presentation has been mapped to this tab selection. */
  designPresentationMigrated?: boolean;
  tabs: WorkbenchTab[];
  activeId: string | null;
  recentBrowsers: RecentBrowserEntry[];
  /** Independent bottom-panel selection; docking publishes it with placement. */
  activeTerminalPanelId?: string | null;
  /** One-time discovery migration from the former always-visible bottom panel.
   * Closing the seeded Setup tab is respected on subsequent reloads. */
  terminalTabsInitialized?: boolean;
}

/** Presentation migration only: no API writes or conversation mode changes.
 * Callers use this same projection for the first paint and persisted state. */
export function migrateDesignPresentation(
  slice: WorkbenchScopeState,
  legacyKind: "code" | "design",
): WorkbenchScopeState {
  if (slice.designPresentationMigrated) return slice;
  return {
    ...slice,
    designPresentationMigrated: true,
    activeId: legacyKind === "design"
      ? slice.tabs.find((tab) => tab.type === "design")?.id ?? slice.activeId
      : slice.activeId,
  };
}

/** Per-worktree tab state, keyed by the worktree's folder path. */
export type WorkbenchScopeMap = Record<string, WorkbenchScopeState>;

/** The default slice for a fresh worktree: the fixed blank Files home first,
 *  then pinned Design/Changes/Review and a closable Setup terminal tab. Files is
 *  active unless `first` asks for a terminal, which lands on Setup. */
export function defaultTabs(
  first: "files" | "terminal" = "files",
): WorkbenchScopeState {
  const tabs = normalizeWorkbenchTabs([
    createEmptyFilesTab(),
    createTerminalWorkbenchTab("setup", "Setup"),
  ]);
  const setup =
    first === "terminal"
      ? tabs.find((t) => t.type === "terminal" && t.terminalId === "setup")
      : undefined;
  return {
    tabs,
    activeId: setup?.id ?? defaultActiveId(tabs),
    recentBrowsers: [],
    terminalTabsInitialized: true,
  };
}

/** A fresh row lands on its first File tab; a migrated slice with no File tab
 *  falls back to Changes. */
function defaultActiveId(tabs: WorkbenchTab[]): string {
  return (
    tabs.find((t) => t.type === "files") ??
    tabs.find((t) => t.type === "changes") ??
    tabs[0]
  ).id;
}

/** Sanitize persisted browser history, newest-first and deduplicated by URL. */
export function normalizeRecentBrowsers(
  entries: unknown,
): RecentBrowserEntry[] {
  if (!Array.isArray(entries)) return [];
  const seen = new Set<string>();
  return entries
    .map((entry): RecentBrowserEntry | null => {
      if (!entry || typeof entry !== "object") return null;
      const item = entry as Partial<RecentBrowserEntry>;
      const url = canonicalBrowsableHttpUrl(item.url);
      if (
        !url ||
        typeof item.title !== "string" ||
        typeof item.visitedAt !== "number" ||
        !Number.isFinite(item.visitedAt)
      )
        return null;
      return {
        url,
        title: item.title.trim().slice(0, 512) || "Browser",
        visitedAt: item.visitedAt,
      };
    })
    .filter((entry): entry is RecentBrowserEntry => entry !== null)
    .sort((a, b) => b.visitedAt - a.visitedAt)
    .filter((entry) => {
      if (seen.has(entry.url)) return false;
      seen.add(entry.url);
      return true;
    })
    .slice(0, MAX_RECENT_BROWSERS);
}

/** Record the latest committed Browser URL without allowing unbounded
 *  localStorage growth. A later title update refreshes the same entry. */
export function recordRecentBrowser(
  entries: RecentBrowserEntry[],
  tab: Pick<WorkbenchTab, "url" | "title">,
  visitedAt = Date.now(),
): RecentBrowserEntry[] {
  const url = canonicalBrowsableHttpUrl(tab.url);
  if (!url) return entries;
  const title = tab.title?.trim().slice(0, 512) || "Browser";
  return normalizeRecentBrowsers([{ url, title, visitedAt }, ...entries]);
}

// One default slice PER scope, cached so selectWorkbench returns a stable
// reference for an untouched worktree (Zustand's Object.is re-render skip)
// while ids stay unique across worktrees (a worktree switch must remount the
// browser iframe — a shared id would silently reuse the previous worktree's
// page). The reducers seed from the SAME cached slice, so ids line up when
// the first mutation copies it into the store.
const defaultScopeCache = new Map<string, WorkbenchScopeState>();
const MAX_DEFAULT_SCOPE_CACHE = 256;

/** The (cached) default slice for `scope` — see defaultTabs. Never mutated. */
export function defaultScopeFor(scope: string): WorkbenchScopeState {
  let slice = defaultScopeCache.get(scope);
  if (!slice) {
    slice = defaultTabs();
    defaultScopeCache.set(scope, slice);
    while (defaultScopeCache.size > MAX_DEFAULT_SCOPE_CACHE) {
      const oldest = defaultScopeCache.keys().next().value as
        | string
        | undefined;
      if (oldest === undefined) break;
      defaultScopeCache.delete(oldest);
    }
  }
  return slice;
}

/** Migrate a persisted scope map: run each slice's tabs through
 *  normalizeWorkbenchTabs (seed/promote the pinned homes and preserve closable
 *  File/Browser tabs) and re-validate its activeId.
 *  Drops malformed slices (the per-scope default then applies). Pure (no
 *  localStorage) so it's unit-testable. */
export function migrateScopes(parsed: WorkbenchScopeMap): WorkbenchScopeMap {
  const out: WorkbenchScopeMap = {};
  for (const [scope, slice] of Object.entries(parsed ?? {}).slice(
    -MAX_PERSISTED_WORKBENCH_SCOPES,
  )) {
    if (!slice || !Array.isArray(slice.tabs) || isRemoteDestinationValue(scope)) continue;
    const tabs = normalizeWorkbenchTabs(slice.tabs);
    if (
      slice.terminalTabsInitialized !== true &&
      !tabs.some((tab) => tab.type === "terminal")
    ) {
      tabs.push(createTerminalWorkbenchTab("setup", "Setup"));
    }
    // A persisted activeId that no longer names a tab (including the removed
    // Context/legacy PR tab or a docked terminal) falls back to the first File,
    // then Changes.
    const activeId =
      slice.activeId &&
      tabs.some(
        (t) => t.id === slice.activeId && t.terminalPlacement !== "panel",
      )
        ? slice.activeId
        : defaultActiveId(tabs);
    out[scope] = {
      ...(slice.designPresentationMigrated === true
        ? { designPresentationMigrated: true }
        : {}),
      tabs,
      activeId,
      recentBrowsers: normalizeRecentBrowsers(slice.recentBrowsers),
      terminalTabsInitialized: true,
      ...(tabs.some((t) => t.terminalPlacement === "panel") ||
      slice.activeTerminalPanelId !== undefined
        ? {
            activeTerminalPanelId:
              tabs.find(
                (t) =>
                  t.terminalPlacement === "panel" &&
                  t.id === slice.activeTerminalPanelId,
              )?.id ??
              tabs.find((t) => t.terminalPlacement === "panel")?.id ??
              null,
          }
        : {}),
    };
  }
  return out;
}

/** Load every worktree's persisted tab slice. One-time: when the new key is
 *  absent, the pre-per-scope global blob is dropped and its keys cleaned up —
 *  it mixed worktrees and can't be attributed to one, so each worktree starts
 *  fresh with the default home tabs. */
export function loadScopes(): WorkbenchScopeMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SCOPES);
    if (!raw) {
      localStorage.removeItem(LEGACY_KEY_TABS);
      localStorage.removeItem(LEGACY_KEY_ACTIVE);
      return {};
    }
    const parsed = JSON.parse(raw) as WorkbenchScopeMap;
    if (!parsed || typeof parsed !== "object") return {};
    return migrateScopes(parsed);
  } catch {
    return {};
  }
}

/** Persist the whole per-worktree tab map. */
export function saveScopes(map: WorkbenchScopeMap): void {
  if (typeof window === "undefined") return;
  try {
    // A remote host's folder keeps its tabs in memory only: this Mac's storage
    // never holds or restores a remote workspace.
    const bounded = Object.fromEntries(
      Object.entries(map)
        .filter(([scope]) => !isRemoteDestinationValue(scope))
        .slice(-MAX_PERSISTED_WORKBENCH_SCOPES),
    );
    localStorage.setItem(STORAGE_KEY_SCOPES, JSON.stringify(bounded));
  } catch {
    /* quota errors ignored */
  }
}
