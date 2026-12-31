import { localAlertBurstKind, localAlertBursts } from "../../shared/local-agent-alerts";
import { cloudWorkspaceDocumentTitle } from "../../shared/workspace-title";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, Notification, powerMonitor, shell, type IpcMainInvokeEvent, type WebContents } from "electron";
import type { NotifyUserEvent } from "@zeros/protocol/notify-user";
import { emitEvent, getMainWindow, showMainWindow } from "../ipc/events";
import { setCommand } from "../ipc/router";
import { getSessionUserForMain, initialMainAuthIdentity, mainAuthUnreadable, onMainAuthIdentityChanged } from "../ipc/commands/auth-session";
import { NotifyUserCenter } from "./center";
import { NOTIFY_USER_ATTENTION_EVENT, NOTIFY_USER_OPEN_EVENT, NOTIFY_USER_TOAST_EVENT, notifyUserBody, notifyUserViewKey, type AgentNotificationKind, type LocalAgentNotice, type NotifyUserChat, type NotifyUserTarget } from "../../shared/notify-user";
import { AUTO_FIX_WORDS } from "../../shared/auto-fix";
import { failedChecksText, parseFailedChecks } from "../../shared/failed-checks";
import type { RemoteNoticeSink } from "../remote-hosts/notices";
import { macNotificationPermission } from "./mac-permission";
import { agentNotificationsEnabled, onAgentNotificationsDisabled, setAgentNotificationsEnabled } from "./preference";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHOWN_LIMIT = 20;
const SHOWN_TURNS_LIMIT = 256;
const BADGE_LIMIT = 9_999;
const SETTINGS_WAIT_MS = 1_000;
const agentMessages = {
  approval: "Needs your approval",
  answer: "Has a question",
  finished: "Agent finished",
  failed: "Agent failed",
} satisfies Record<AgentNotificationKind, string>;

/** macOS answers only when the person does, which may be never. */
const askMac = () => macNotificationPermission(true).catch(() => {});

export function installNotifyUser(): {
  receiveDevice(event: NotifyUserEvent): void;
  /** The engine's own word that a pull request's checks failed. */
  failedChecks(message: unknown): void;
  localAgent(message: LocalAgentNotice): void;
  remote: RemoteNoticeSink;
  dispose(): void;
} {
  const mac = process.platform === "darwin";
  const profile = mac ? app.getPath("userData") : null;
  const initial = initialMainAuthIdentity();
  let account = initial && initial.accountId;
  const accountUnavailable = () => account === undefined || mainAuthUnreadable();
  let accountRevision = 0;
  const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
  // Only scoped IDs are safe to remove after a restart. Older alerts have no account or app profile.
  const notificationId = (key: string) => mac ? "chat:" + hash(JSON.stringify([profile, account, key])) : key;
  // Keep each shown notification referenced, or its click handler can be collected.
  const shown = new Map<string, { notification: Notification; turnKey?: string }>();
  const pending = new Map<string, { turnKey?: string }>();
  const shownTurns = new Set<string>();
  const bursts = localAlertBursts();
  const closeShown = () => {
    bursts.clear();
    pending.clear();
    for (const { notification } of shown.values()) notification.close();
    shown.clear();
  };
  // The renderer's count of workspaces that need you; the Dock shows it only
  // while agent notifications are on.
  let badgeCount = 0;
  const applyBadge = () => { app.setBadgeCount(agentNotificationsEnabled() ? badgeCount : 0); };
  const stopNotificationWatch = onAgentNotificationsDisabled(closeShown);
  let pendingOpen: { target: NotifyUserTarget; turnKey?: string } | null = null;
  const open = (target: NotifyUserTarget, turnKey?: string) => {
    pendingOpen = { target, turnKey };
    const window = getMainWindow();
    // A window whose page is gone is brought back first; its new page takes the pending click.
    if (!window || window.isDestroyed() || window.webContents.isCrashed()) { showMainWindow(); return; }
    if (window.isMinimized()) window.restore();
    window.show(); window.focus();
    emitEvent(NOTIFY_USER_OPEN_EVENT, null);
  };
  const rememberTurn = (turn: string) => {
    shownTurns.add(turn);
    if (shownTurns.size > SHOWN_TURNS_LIMIT) shownTurns.delete(shownTurns.keys().next().value!);
  };
  const show = async (target: NotifyUserTarget, workspaceName: string, body: string, turnKey?: string,
    needless = () => center.isInFocusedView(target), burst?: AgentNotificationKind): Promise<boolean> => {
    if (accountUnavailable() || !agentNotificationsEnabled() || needless()) return false;
    const key = notifyUserViewKey(target);
    const turn = turnKey ? JSON.stringify([key, turnKey]) : null;
    if (turn && shownTurns.has(turn)) return false;
    const attempt = { turnKey };
    pending.set(key, attempt);
    const permission = await macNotificationPermission().catch(() => "unknown");
    if (pending.get(key) !== attempt) return false;
    pending.delete(key);
    if (mainAuthUnreadable() || permission === "denied" || permission === "not-determined" || needless() || !Notification.isSupported()) return false;
    if (burst && "chatId" in target && bursts.joins(burst, target.chatId)) {
      if (turn) rememberTurn(turn);
      return true;
    }
    const title = `Zeros · ${workspaceName.trim() || "Workspace"}`;
    const id = notificationId(key);
    const notification = new Notification({ id, groupId: id, title, body });
    notification.on("click", () => { if (shown.get(key)?.notification === notification) open(target, turnKey); });
    shown.get(key)?.notification.close();
    shown.delete(key);
    shown.set(key, { notification, turnKey });
    if (shown.size > SHOWN_LIMIT) {
      const oldest = shown.keys().next().value!;
      shown.get(oldest)?.notification.close();
      shown.delete(oldest);
    }
    notification.show();
    if (turn) rememberTurn(turn);
    return true;
  };
  /** Handed to the window when Zeros is in front, and only once. */
  const toasts: string[] = [];
  const offerToasts = () => { if (toasts.length > 0 && inFront()) emitEvent(NOTIFY_USER_TOAST_EVENT, null); };
  /** Either a notification or, when Zeros is in front or may not show one, a toast. Never both, and never again. */
  const sayOnce = async (target: NotifyUserTarget, workspaceName: string, text: string, about: string): Promise<void> => {
    if (accountUnavailable() || shownTurns.has(about)) return;
    const revision = accountRevision;
    rememberTurn(about);
    if (await show(target, workspaceName, text, undefined, inFront).catch(() => false)) return;
    if (mainAuthUnreadable() || revision !== accountRevision) return;
    toasts.push(text);
    offerToasts();
  };
  const windowFocused = () => {
    const window = getMainWindow();
    return !!window && BrowserWindow.getFocusedWindow() === window;
  };
  let page: WebContents | undefined;
  let locked = mac && powerMonitor.getSystemIdleState(1) === "locked";
  let suspended = false;
  const inFront = () => {
    if (!mac) return windowFocused();
    const win = getMainWindow();
    return !!win && BrowserWindow.getFocusedWindow() === win && win.isVisible() && !win.isMinimized() &&
      !locked && !suspended && !win.webContents.isCrashed();
  };
  const dismiss = (key: string) => {
    pending.delete(key);
    const notification = shown.get(key)?.notification;
    shown.delete(key);
    try {
      if (notification) notification.close();
      else Notification.remove(notificationId(key));
    } catch { /* Notification Center may be unavailable. */ }
  };
  let asked = false;
  const center = new NotifyUserCenter({
    now: () => Date.now(),
    focused: () => inFront() && (!mac || getMainWindow()?.webContents === page),
    dismiss: mac ? dismiss : undefined,
    show: (target, workspaceName, body, turnKey) => { void show(target, workspaceName, body, turnKey).catch(() => {}); },
    attention: arrival => emitEvent(NOTIFY_USER_ATTENTION_EVENT, { workspaceId: arrival.workspaceId, chatId: arrival.chatId } satisfies NotifyUserChat),
  });

  // A notification names one account's chat; it must not stay clickable, or
  // open that chat in the window, after another account signs in.
  const syncAccount = (next: string | null) => {
    if (next === account) return;
    if (mac) center.setChatsInView([]);
    account = next;
    accountRevision++;
    closeShown();
    shownTurns.clear();
    toasts.length = 0;
    pendingOpen = null;
    badgeCount = 0;
    applyBadge();
  };
  const stopSessionWatch = onMainAuthIdentityChanged(user => syncAccount(user && user.accountId));

  const remote: RemoteNoticeSink = {
    show: ({ chatId, workspaceName, kind, about }) => {
      void show({ chatId }, workspaceName.slice(0, 120), kind === "interrupted" ? "This reply stopped before it finished." : agentMessages[kind], hash(about)).catch(() => {});
    },
    close: (prefix, about) => {
      const from = notifyUserViewKey({ chatId: prefix });
      // Only host and workspace prefixes end in a colon. Chat IDs are URI-encoded.
      const settled = about === undefined ? undefined : hash(about);
      const matches = (key: string, turnKey?: string) => (settled === undefined || settled === turnKey) &&
        (prefix.endsWith(":") ? key.startsWith(from) : key === from);
      for (const [key, attempt] of pending) if (matches(key, attempt.turnKey)) pending.delete(key);
      for (const [key, alert] of shown) if (matches(key, alert.turnKey)) {
        alert.notification.close();
        shown.delete(key);
      }
      if (pendingOpen && matches(notifyUserViewKey(pendingOpen.target), pendingOpen.turnKey)) pendingOpen = null;
    },
  };
  const requireMainFrame = (event: IpcMainInvokeEvent) => {
    const window = getMainWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error("Notifications require the app window.");
    return window;
  };
  const text = (value: unknown, max: number, allowEmpty = false) => {
    if (typeof value !== "string" || value.length > max || (!allowEmpty && !value.trim())) throw new Error("Invalid notification.");
    return value;
  };
  // Untitled or absent: the body keeps its bare message.
  const chatTitle = (value: unknown) => value === undefined ? undefined : text(value, 4096, true);
  const turnKey = (value: unknown) => value === undefined ? undefined
    : hash(text(value, 256));
  setCommand("notify_user_enabled", (args, event) => {
    requireMainFrame(event);
    if (args.enabled !== undefined && typeof args.enabled !== "boolean") throw new Error("Invalid notification setting.");
    if (args.enabled !== undefined) { setAgentNotificationsEnabled(args.enabled); applyBadge(); }
    return agentNotificationsEnabled();
  });
  setCommand("notify_user_permission", (_args, event) => {
    requireMainFrame(event);
    return macNotificationPermission();
  });
  setCommand("notify_user_open_settings", (_args, event) => {
    requireMainFrame(event);
    // System Settings lists Zeros only once it has asked.
    return Promise.race([askMac(), delay(SETTINGS_WAIT_MS)]).then(() => shell.openExternal("x-apple.systempreferences:com.apple.Notifications-Settings.extension"));
  });
  /** Somebody sent a message, and so looks at Zeros: macOS' question goes away by itself, often unseen. */
  setCommand("notify_user_ask", (_args, event) => {
    requireMainFrame(event);
    if (asked || !agentNotificationsEnabled() || !windowFocused()) return;
    asked = true;
    void askMac();
  });
  setCommand("notify_user_agent", (args, event) => {
    requireMainFrame(event);
    const chatId = text(args.chatId, 256);
    const kind = args.kind;
    if (kind !== "approval" && kind !== "answer" && kind !== "finished" && kind !== "failed")
      throw new Error("Invalid notification.");
    let target: NotifyUserChat = { chatId };
    if (args.workspaceId !== undefined || args.organizationId !== undefined) {
      if (typeof args.workspaceId !== "string" || !UUID.test(args.workspaceId) ||
          typeof args.organizationId !== "string" || !UUID.test(args.organizationId)) throw new Error("Invalid notification.");
      target = { chatId, workspaceId: args.workspaceId, organizationId: args.organizationId };
    }
    const burst = target.workspaceId ? undefined : localAlertBurstKind(kind, args.agentStarted === true, args.followedQuestion === true);
    return show(target, text(args.workspaceName, 120, true), notifyUserBody(agentMessages[kind], chatTitle(args.chatTitle)),
      turnKey(args.turnId), undefined, burst);
  });
  /** The bridge path: an attached app saw the worker's `attention` update. */
  setCommand("notify_user_attention", (args, event) => {
    requireMainFrame(event);
    if (accountUnavailable()) return false;
    if (typeof args.notificationId !== "string" || !UUID.test(args.notificationId) || typeof args.workspaceId !== "string" || !UUID.test(args.workspaceId))
      throw new Error("Invalid notification.");
    const organizationId = args.organizationId;
    if (organizationId !== undefined && (typeof organizationId !== "string" || !UUID.test(organizationId)))
      throw new Error("Invalid notification.");
    if (args.kind !== "review" && args.kind !== "blocked") throw new Error("Invalid notification.");
    return center.receive("app", { notificationId: args.notificationId, workspaceId: args.workspaceId, chatId: text(args.chatId, 256),
      ...(organizationId ? { organizationId } : {}),
      workspaceName: text(args.workspaceName, 120, true), chatTitle: chatTitle(args.chatTitle), kind: args.kind, turnKey: turnKey(args.turnId) });
  });
  const refresh = () => { center.refreshFocus(); offerToasts(); };
  const interrupt = () => center.refreshFocus(false);
  const lock = () => { locked = true; interrupt(); };
  const unlock = () => { locked = false; refresh(); };
  const suspend = () => { suspended = true; interrupt(); };
  const resume = () => { suspended = false; refresh(); };
  if (mac) {
    powerMonitor.on("lock-screen", lock);
    powerMonitor.on("unlock-screen", unlock);
    powerMonitor.on("suspend", suspend);
    powerMonitor.on("resume", resume);
  }
  let detach = () => {};
  const watchPage = (win: BrowserWindow) => {
    const contents = win.webContents;
    if (page === contents) return;
    detach();
    page = contents;
    const clear = () => center.setChatsInView([]);
    // Aborted navigations can leave the current page in place without another view report.
    const failed = (_event: unknown, code: number, _text: string, _url: string, main: boolean) => {
      if (main && code !== -3) clear();
    };
    contents.on("render-process-gone", clear);
    contents.on("did-fail-load", failed);
    if (mac) {
      contents.on("did-navigate", clear);
      win.on("focus", refresh).on("show", refresh).on("restore", refresh);
      win.on("blur", interrupt).on("hide", interrupt).on("minimize", interrupt);
    }
    detach = () => {
      clear();
      page = undefined;
      contents.off("render-process-gone", clear);
      contents.off("did-fail-load", failed);
      contents.off("destroyed", detach);
      if (mac) {
        contents.off("did-navigate", clear);
        win.off("focus", refresh).off("show", refresh).off("restore", refresh);
        win.off("blur", interrupt).off("hide", interrupt).off("minimize", interrupt);
      }
      detach = () => {};
    };
    contents.once("destroyed", detach);
  };
  setCommand("notify_user_view", (args, event) => {
    const win = requireMainFrame(event);
    if (accountUnavailable() || (mac && app.isPackaged && args.accountId !== account)) return false;
    if (!Array.isArray(args.chats) || args.chats.length > 64) throw new Error("Invalid chats in view.");
    const keys = args.chats.map(chat => text(chat, 600));
    const ready = args.ready ?? keys;
    if (!Array.isArray(ready) || ready.length > 64) throw new Error("Invalid readable chats.");
    watchPage(win);
    const readable = ready.map(chat => text(chat, 600));
    if (mac && !app.isPackaged) {
      center.retainVisits(keys, readable);
      // A sibling can change the shared login without a session event. A failed or
      // empty read permits banner suppression but is never proof of sign-out.
      let next: string | undefined;
      try { next = getSessionUserForMain()?.accountId; } catch { /* Shared login unavailable. */ }
      if (!next) {
        center.setChatsInView(keys, []);
        return true;
      }
      syncAccount(next);
      if (args.accountId !== account) {
        center.setChatsInView([]);
        return false;
      }
    }
    center.setChatsInView(keys, readable);
    return true;
  });
  setCommand("notify_user_badge", (args, event) => {
    requireMainFrame(event);
    if (!Number.isSafeInteger(args.count) || (args.count as number) < 0) throw new Error("Invalid badge count.");
    badgeCount = Math.min(args.count as number, BADGE_LIMIT);
    applyBadge();
    return true;
  });
  /** A click while no window existed opens its chat once the window is back. */
  setCommand("notify_user_take_open", (_args, event) => {
    requireMainFrame(event);
    const target = pendingOpen?.target ?? null; pendingOpen = null;
    return target;
  });
  setCommand("notify_user_take_toasts", (_args, event) => {
    requireMainFrame(event);
    return inFront() ? toasts.splice(0) : [];
  });
  return {
    receiveDevice: event => {
      if (accountUnavailable()) return;
      // Ids and the kind only: never the title or the message.
      console.info(`[notify-user] received id=${event.notificationId.slice(0, 8)} workspace=${event.workspace.id.slice(0, 8)} kind=${event.kind}`);
      const createdAt = Date.parse(event.createdAt);
      center.receive("device", { notificationId: event.notificationId, workspaceId: event.workspace.id, chatId: event.chat.id,
        workspaceName: cloudWorkspaceDocumentTitle(event.workspace), chatTitle: event.chat.title, kind: event.kind, turnKey: event.turnKey, ...(Number.isFinite(createdAt) ? { createdAt } : {}) });
    },
    localAgent: notice => {
      if (getMainWindow()) return;
      const current = () => {
        try {
          const user = getSessionUserForMain();
          return user ? user.accountId === account && user.sub === notice.subject
            : !app.isPackaged && account === null && notice.subject === null;
        } catch { return false; }
      };
      const burst = localAlertBurstKind(notice.kind, notice.agentStarted === true, notice.followedQuestion === true);
      void show({ chatId: notice.chatId }, notice.workspaceName, notifyUserBody(agentMessages[notice.kind], notice.chatTitle),
        hash(notice.turnId), () => !current(), burst).catch(() => {});
    },
    failedChecks: message => {
      const failed = parseFailedChecks(message);
      if (!failed) return;
      const { id, name } = failed.workspaces[0]!, target = { localWorkspaceId: id }, workspaceName = name.slice(0, 120);
      if (failed.paused) {
        void sayOnce(target, workspaceName, AUTO_FIX_WORDS.paused(failed.prNumber), hash(`${failed.commit} paused`));
        return;
      }
      if (failed.workspaces.some((workspace) => center.isInFocusedView({ localWorkspaceId: workspace.id }))) return;
      void show(target, workspaceName, failedChecksText(failed), hash(failed.commit)).catch(() => {});
    },
    remote,
    dispose: () => {
      accountRevision++;
      detach();
      if (mac) {
        powerMonitor.off("lock-screen", lock);
        powerMonitor.off("unlock-screen", unlock);
        powerMonitor.off("suspend", suspend);
        powerMonitor.off("resume", resume);
      }
      stopSessionWatch(); stopNotificationWatch(); closeShown(); badgeCount = 0; applyBadge();
    },
  };
}
