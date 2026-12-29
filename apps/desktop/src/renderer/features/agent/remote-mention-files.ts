import type { JSONContent } from "@tiptap/core";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { WorkspacePathIndex } from "@zeros/protocol/workspace-paths";
import { myUserId } from "../../platform/team-sharing-state";
import { onRemoteRouterChange, remoteRouter } from "../../platform/bridge/remote-router";
import { loadWorkspaceFileListing, peekWorkspaceFileListing, type WorkspaceFileListing } from "../../shell/workspace-files-cache";
import { buildPathMentions, deriveWorkspaceEntries, type MentionItem } from "./mentions";
import type { SuggestionState, SuggestionStatus } from "./composer-editor/suggestion";

const indexes = new WeakMap<string[], WorkspacePathIndex>();

function indexFor(files: string[]) {
  let index = indexes.get(files);
  if (!index) {
    index = new WorkspacePathIndex(deriveWorkspaceEntries(files));
    indexes.set(files, index);
  }
  return index;
}

/** One snapshot per open menu. Git refreshes during a turn must not restart pagination. */
export class RemoteMentionFiles {
  private open?: { folder: string; listing: WorkspaceFileListing | null; refreshing: boolean; stop: () => void };
  status: SuggestionStatus = "unavailable";

  constructor(private readonly refresh: () => void, private readonly dismiss: () => void) {}

  clear() {
    this.open?.stop();
    this.open = undefined;
  }

  private start(folder: string) {
    this.clear();
    const router = remoteRouter(), key = router?.fileListKey?.(folder);
    const connected = !!key && !!router?.connected(folder);
    const menu = this.open = {
      refreshing: connected,
      folder,
      listing: peekWorkspaceFileListing(folder),
      stop: onRemoteRouterChange(frame => {
        if (frame || this.open !== menu) return;
        const current = remoteRouter();
        if (current?.fileListKey?.(folder) !== key || (!menu.listing && !current?.connected(folder))) this.dismiss();
      }),
    };
    this.status = connected ? "loading-files" : "unavailable";
    if (!connected) return;
    const show = (listing: WorkspaceFileListing | null) => {
      if (this.open !== menu) return;
      if (remoteRouter()?.fileListKey?.(folder) !== key || !listing) return this.dismiss();
      menu.listing = listing;
      menu.refreshing = false;
      this.refresh();
    };
    void loadWorkspaceFileListing(folder, { refresh: true }).then(show, () => show(menu.listing));
  }

  items(folder: string, query: string, state: SuggestionState) {
    if (this.open?.folder !== folder) this.start(folder);
    const files = this.open?.listing?.files;
    if (!files) return [];
    const matches = buildPathMentions(indexFor(files).search(query), query);
    this.status = !matches.length && this.open?.refreshing ? "loading-files"
      : this.open?.listing?.truncated ? "truncated" : "remote-ready";
    // A refresh may push the chosen file below the visible results. Keep it in
    // its row until the query changes, unless it was removed on the computer.
    const selected = state.items[state.selectedIndex];
    if (state.trigger === "@" && query === state.query && selected && "query" in selected) {
      const pos = matches.findIndex(item => item.id === selected.id);
      const remains = pos >= 0 || (selected.kind === "file"
        ? files.includes(selected.query)
        : files.some(path => path.startsWith(selected.query + "/")));
      if (remains && pos !== state.selectedIndex) {
        if (pos >= 0) matches.splice(pos, 1);
        else matches.pop();
        matches.splice(state.selectedIndex, 0, selected);
      }
    }
    return matches.map(item => {
      if (!item.query.includes("`")) return item;
      // Markdown code spans need a delimiter longer than any run inside the name.
      const fence = "`".repeat(1 + Math.max(...(item.query.match(/`+/g) ?? []).map(run => run.length)));
      const token = fence + " " + item.query + (item.kind === "folder" ? "/" : "") + " " + fence;
      return { ...item, token, expansion: token };
    });
  }
}

// The remote queue and transcript carry only text. Rebuild pills for paths actually
// picked by this account in this workspace, even after a reconnect.
const picked = new Map<string, Map<string, JSONContent>>();
function pickedKey(folder: string) {
  const account = myUserId();
  return account && JSON.stringify([account, folder]);
}

export function rememberRemoteMention(folder: string, item: MentionItem) {
  const key = pickedKey(folder);
  if (!key) return;
  const names = picked.get(key) ?? new Map<string, JSONContent>();
  picked.delete(key);
  picked.set(key, names);
  names.delete(item.token);
  names.set(item.token, { type: "mention", attrs: { path: item.query, label: item.label, kind: item.kind, token: item.token } });
  if (names.size > 256) names.delete(names.keys().next().value!);
  if (picked.size > 12) picked.delete(picked.keys().next().value!);
}

export function restoreRemoteMentions(folder: string | null, doc: JSONContent | null | undefined) {
  if (!picked.size || !doc?.content || !folder || !isRemoteDestinationValue(folder)) return doc ?? "";
  const key = pickedKey(folder);
  const names = key && picked.get(key);
  if (!names) return doc;
  const split = (node: JSONContent): JSONContent[] => {
    const text = node.text;
    if (!text?.includes("`")) return [node];
    const parts: JSONContent[] = [];
    let from = 0, start = -1, width = 0;
    for (const run of text.matchAll(/`+/g)) {
      if (start < 0) {
        start = run.index;
        width = run[0].length;
      } else if (run[0].length === width) {
        const end = run.index + width;
        const pill = names.get(text.slice(start, end));
        if (pill) {
          if (start > from) parts.push({ ...node, text: text.slice(from, start) });
          parts.push(pill);
          from = end;
        }
        start = -1;
      }
    }
    if (from < text.length) parts.push({ ...node, text: text.slice(from) });
    return parts;
  };
  return { ...doc, content: doc.content.map(line => line.content ? { ...line, content: line.content.flatMap(split) } : line) };
}
