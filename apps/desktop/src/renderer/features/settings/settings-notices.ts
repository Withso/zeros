import {
  bridgeSettingsNoticeApply,
  bridgeSettingsNotices,
  bridgeSettingsNoticeShown,
  bridgeSettingsRead,
  workspaceOp,
  type SettingsNoticeWire,
} from "../../platform/bridge/workspace-bridge";
import { runtimeExecutionKey, type RuntimeClient } from "../../platform/bridge/ws-client";
import { revealInFinder } from "../../platform/app";
import { isNativeRuntime } from "../../platform/runtime";
import { toast } from "../../shared/ui/primitives/elements";
import { primeSettingsLayer } from "./use-settings";

export interface SettingsNoticeToast {
  title: string;
  description?: string;
  /** Absent for a notice that only informs; its toast is dismissed with ×. */
  actionLabel?: string;
  /** "success": something already done, shown with the success check (Cust-MCP-Page-states #5). */
  tone?: "success";
}

function fileName(file: string): string {
  return file.split(/[\\/]/).pop() || file;
}

/** "Linear", "Linear and Sentry", "Linear, Sentry and Figma", "Linear, Sentry and 2 more". */
function serverList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length <= 3) return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

/** D66, D68, D11, D60 and D63 copy. Null for a kind this build does not know, or a notice missing what it names. */
export function settingsNoticeToast(notice: SettingsNoticeWire): SettingsNoticeToast | null {
  if (notice.kind === "change-not-applied") {
    const more = notice.more && notice.more > 0 ? ` and ${notice.more} more` : "";
    return {
      title: `Zeros’ change to ${notice.setting || "a setting"}${more} wasn’t applied`,
      description: notice.fileLabel,
      actionLabel: "Use Zeros’ change",
    };
  }
  if (notice.kind === "mcp-keys-moved") {
    return {
      title: "Keys moved to secure storage",
      description: `You can delete them from ${fileName(notice.file)}`,
      actionLabel: "Show file",
    };
  }
  if (notice.kind === "mcp-servers-moved") {
    const count = notice.count ?? 0;
    if (count <= 0) return null;
    return { title: `Moved ${count} ${count === 1 ? "server" : "servers"} from settings.toml to This computer`, tone: "success" };
  }
  if (notice.kind === "mcp-worktree-choices") {
    const servers = notice.servers ?? [];
    if (servers.length === 0) return null;
    return {
      title: "Worktree-only on/off choices now apply to the whole repository",
      description: `${serverList(servers)} in ${fileName(notice.file)}`,
    };
  }
  if (notice.kind === "mcp-server-removed") {
    if (!notice.serverId || !notice.server || !notice.restoreAs) return null;
    return {
      title: `Removed the moved ${notice.server}`,
      description: `${fileName(notice.file)} already has a server named ${notice.server}`,
      actionLabel: "Undo",
    };
  }
  return null;
}

/** D63 Undo: the engine restores the removed server under the free name it offered, then the layer is read again
 *  (the toast can outlive any page showing it). Local engine only: `mcp.restoreServer` refuses remote clients. */
export async function restoreRemovedMcpServer(bridge: RuntimeClient, notice: SettingsNoticeWire): Promise<void> {
  // The window may have switched to a cloud connection since the toast appeared; the server lives on this Mac.
  if (bridge.executionIdentity.kind !== "local") throw new Error("Open a workspace on this computer, then try again.");
  const execution = runtimeExecutionKey(bridge.executionIdentity);
  const same = () => runtimeExecutionKey(bridge.executionIdentity) === execution;
  await workspaceOp(bridge, "mcp.restoreServer", { id: notice.serverId, name: notice.restoreAs });
  if (!same()) return;
  const read = await bridgeSettingsRead(bridge, "repo-local", notice.file);
  if (same()) primeSettingsLayer("repo-local", notice.file, read);
}

export interface SettingsNoticesDeps {
  list: (bridge: RuntimeClient) => Promise<SettingsNoticeWire[]>;
  shown: (bridge: RuntimeClient, id: string) => Promise<void>;
  apply: (bridge: RuntimeClient, id: string) => Promise<void>;
  restore: (bridge: RuntimeClient, notice: SettingsNoticeWire) => Promise<void>;
  reveal: (file: string) => Promise<void>;
  toast: typeof toast;
  native: () => boolean;
}

const defaultDeps: SettingsNoticesDeps = {
  list: bridgeSettingsNotices,
  shown: bridgeSettingsNoticeShown,
  apply: bridgeSettingsNoticeApply,
  restore: restoreRemovedMcpServer,
  reveal: revealInFinder,
  toast,
  native: isNativeRuntime,
};

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Notices about this Mac's settings files come from the Local engine, which keeps each until a window shows it.
 * Each is shown once, as a toast with its action; a cloud connection shows none, and they wait for the Local one.
 */
export function startSettingsNoticesSync(bridge: RuntimeClient, deps: SettingsNoticesDeps = defaultDeps): () => void {
  let disposed = false;
  let running = false;
  let requested = false;
  /** Shown in this window: a failed "shown" write never shows the same notice twice here. */
  const shownHere = new Set<string>();
  const local = () =>
    !disposed && deps.native() && bridge.status === "connected" && bridge.executionIdentity.kind === "local";

  const show = (notice: SettingsNoticeWire) => {
    const copy = settingsNoticeToast(notice);
    if (!copy) return;
    const onClick =
      notice.kind === "change-not-applied"
        ? () =>
            void deps
              .apply(bridge, notice.id)
              .then(() => deps.toast.success("Zeros’ change applied"))
              .catch((error: unknown) =>
                deps.toast.error("Couldn’t apply Zeros’ change", { description: errorText(error, "Try again.") }),
              )
        : notice.kind === "mcp-server-removed"
          ? () =>
              void deps
                .restore(bridge, notice)
                .then(() => deps.toast.success(`Restored as ${notice.restoreAs}`))
                .catch((error: unknown) =>
                  deps.toast.error(`Couldn’t restore ${notice.server}`, { description: errorText(error, "Try again.") }),
                )
          : () =>
              void deps.reveal(notice.file).catch((error: unknown) =>
                deps.toast.error("Couldn’t show the file", { description: errorText(error, notice.fileLabel) }),
              );
    const options = {
      id: `settings-notice-${notice.id}`,
      ...(copy.description ? { description: copy.description } : {}),
      duration: Infinity,
      ...(copy.actionLabel ? { action: { label: copy.actionLabel, onClick } } : {}),
    };
    if (copy.tone === "success") deps.toast.success(copy.title, options);
    else deps.toast(copy.title, options);
  };

  const refresh = () => {
    requested = true;
    if (running || !local()) return;
    running = true;
    void (async () => {
      try {
        while (requested && local()) {
          requested = false;
          let notices: SettingsNoticeWire[];
          try {
            notices = await deps.list(bridge);
          } catch {
            // The next connection or change reads them again.
            break;
          }
          for (const notice of notices) {
            if (!local() || shownHere.has(notice.id)) continue;
            shownHere.add(notice.id);
            show(notice);
            await deps.shown(bridge, notice.id).catch(() => undefined);
          }
        }
      } finally {
        running = false;
      }
    })();
  };

  const offStatus = bridge.onStatusChange((status) => {
    if (status === "connected") refresh();
  });
  const offDb = bridge.on("DB_CHANGED", (message) => {
    if ((message as { kinds?: string[] }).kinds?.includes("settingsNotices")) refresh();
  });
  refresh();
  return () => {
    disposed = true;
    offStatus();
    offDb();
  };
}
