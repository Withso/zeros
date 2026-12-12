import {
  bridgeSettingsNoticeApply,
  bridgeSettingsNotices,
  bridgeSettingsNoticeShown,
  type SettingsNoticeWire,
} from "../../platform/bridge/workspace-bridge";
import type { RuntimeClient } from "../../platform/bridge/ws-client";
import { revealInFinder } from "../../platform/app";
import { isNativeRuntime } from "../../platform/runtime";
import { toast } from "../../shared/ui/primitives/elements";

export interface SettingsNoticeToast {
  title: string;
  description: string;
  actionLabel: string;
}

function fileName(file: string): string {
  return file.split(/[\\/]/).pop() || file;
}

/** D66 and D68 copy. Null for a kind this build does not know. */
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
  return null;
}

export interface SettingsNoticesDeps {
  list: (bridge: RuntimeClient) => Promise<SettingsNoticeWire[]>;
  shown: (bridge: RuntimeClient, id: string) => Promise<void>;
  apply: (bridge: RuntimeClient, id: string) => Promise<void>;
  reveal: (file: string) => Promise<void>;
  toast: typeof toast;
  native: () => boolean;
}

const defaultDeps: SettingsNoticesDeps = {
  list: bridgeSettingsNotices,
  shown: bridgeSettingsNoticeShown,
  apply: bridgeSettingsNoticeApply,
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
        : () =>
            void deps.reveal(notice.file).catch((error: unknown) =>
              deps.toast.error("Couldn’t show the file", { description: errorText(error, notice.fileLabel) }),
            );
    deps.toast(copy.title, {
      id: `settings-notice-${notice.id}`,
      description: copy.description,
      duration: Infinity,
      action: { label: copy.actionLabel, onClick },
    });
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
