import { cloudWorkspaceDocumentTitle } from "../../shared/workspace-title";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, Notification, shell, type IpcMainInvokeEvent, type WebContents } from "electron";
import type { NotifyUserEvent } from "@zeros/protocol/notify-user";
import { emitEvent, getMainWindow, openMainWindowForNavigation } from "../ipc/events";
import { setCommand } from "../ipc/router";
import { getSessionUserForMain, onMainAuthSessionChanged } from "../ipc/commands/auth-session";
import { NotifyUserCenter } from "./center";
import { NOTIFY_USER_ATTENTION_EVENT, NOTIFY_USER_OPEN_EVENT, notifyUserBody, notifyUserViewKey, type AgentNotificationKind, type NotifyUserChat, type NotifyUserTarget } from "../../shared/notify-user";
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
  failed: "Agent finished",
} satisfies Record<AgentNotificationKind, string>;

/** macOS answers only when the person does, which may be never. */
const askMac = () => macNotificationPermission(true).catch(() => {});

export function installNotifyUser(): {
  receiveDevice(event: NotifyUserEvent): void;
  /** The engine's own word that a pull request's checks failed. */
  failedChecks(message: unknown): void;
  remote: RemoteNoticeSink;
  dispose(): void;
} {
  // Keep each shown notification referenced, or its click handler can be collected.
  const shown = new Map<string, Notification>();
  const pending = new Map<string, symbol>();
  const shownTurns = new Set<string>();
  const closeShown = () => {
    pending.clear();
    for (const notification of shown.values()) notification.close();
    shown.clear();
  };
  // The renderer's count of workspaces that need you; the Dock shows it only
  // while agent notifications are on.
  let badgeCount = 0;
  const applyBadge = () => { app.setBadgeCount(agentNotificationsEnabled() ? badgeCount : 0); };
  const stopNotificationWatch = onAgentNotificationsDisabled(closeShown);
  let pendingOpen: NotifyUserTarget | null = null;
  const open = (target: NotifyUserTarget) => {
    pendingOpen = target;
    const window = getMainWindow();
    // A window whose page is gone is brought back first; its new page takes the pending click.
    if (!window || window.isDestroyed() || window.webContents.isCrashed()) { openMainWindowForNavigation(); return; }
    if (window.isMinimized()) window.restore();
    window.show(); window.focus();
    emitEvent(NOTIFY_USER_OPEN_EVENT, null);
  };
  const show = async (target: NotifyUserTarget, workspaceName: string, body: string, turnKey?: string): Promise<boolean> => {
    if (!agentNotificationsEnabled() || center.isInFocusedView(target)) return false;
    const key = notifyUserViewKey(target);
    const turn = turnKey ? JSON.stringify([key, turnKey]) : null;
    if (turn && shownTurns.has(turn)) return false;
    const attempt = Symbol();
    pending.set(key, attempt);
    const permission = await macNotificationPermission().catch(() => "unknown");
    if (pending.get(key) !== attempt) return false;
    pending.delete(key);
    if (permission === "denied" || permission === "not-determined" || center.isInFocusedView(target) || !Notification.isSupported()) return false;
    const title = `Zeros · ${workspaceName.trim() || "Workspace"}`;
    const notification = new Notification({ id: key, groupId: key, title, body });
    notification.on("click", () => { if (shown.get(key) === notification) open(target); });
    shown.get(key)?.close();
    shown.delete(key);
    shown.set(key, notification);
    if (shown.size > SHOWN_LIMIT) {
      const oldest = shown.keys().next().value!;
      shown.get(oldest)?.close();
      shown.delete(oldest);
    }
    notification.show();
    if (turn) {
      shownTurns.add(turn);
      if (shownTurns.size > SHOWN_TURNS_LIMIT) shownTurns.delete(shownTurns.keys().next().value!);
    }
    return true;
  };
  const windowFocused = () => !!BrowserWindow.getFocusedWindow() && BrowserWindow.getFocusedWindow() === getMainWindow();
  let asked = false;
  const center = new NotifyUserCenter({
    now: () => Date.now(),
    focused: windowFocused,
    show: (target, workspaceName, body, turnKey) => { void show(target, workspaceName, body, turnKey).catch(() => {}); },
    attention: arrival => emitEvent(NOTIFY_USER_ATTENTION_EVENT, { workspaceId: arrival.workspaceId, chatId: arrival.chatId } satisfies NotifyUserChat),
  });

  // A notification names one account's chat; it must not stay clickable, or
  // open that chat in the window, after another account signs in.
  let account = getSessionUserForMain()?.accountId ?? null;
  const stopSessionWatch = onMainAuthSessionChanged(() => {
    const next = getSessionUserForMain()?.accountId ?? null;
    if (next === account) return;
    account = next;
    closeShown();
    shownTurns.clear();
    pendingOpen = null;
    badgeCount = 0;
    applyBadge();
  });

  const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
  const remote: RemoteNoticeSink = {
    show: ({ chatId, workspaceName, kind, about }) => {
      void show({ chatId }, workspaceName.slice(0, 120), agentMessages[kind], hash(about)).catch(() => {});
    },
    close: prefix => {
      const from = notifyUserViewKey({ chatId: prefix });
      for (const key of pending.keys()) if (key.startsWith(from)) pending.delete(key);
      for (const [key, notification] of shown) if (key.startsWith(from)) {
        notification.close();
        shown.delete(key);
      }
      if (pendingOpen && notifyUserViewKey(pendingOpen).startsWith(from)) pendingOpen = null;
    },
  };
  const requireMainFrame = (event: IpcMainInvokeEvent) => {
    const window = getMainWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error("Notifications require the app window.");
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
    return show(target, text(args.workspaceName, 120, true), notifyUserBody(agentMessages[kind], chatTitle(args.chatTitle)), turnKey(args.turnId));
  });
  /** The bridge path: an attached app saw the worker's `attention` update. */
  setCommand("notify_user_attention", (args, event) => {
    requireMainFrame(event);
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
  /** A page that is gone shows no chat; the next one says anew what is on screen. A navigation that only starts may still
   * be stopped, and the page that stays wouldn't say it again. */
  const watched = new WeakSet<WebContents>();
  const clearViewWithPage = (contents: WebContents) => {
    if (watched.has(contents)) return;
    watched.add(contents);
    contents.on("render-process-gone", () => center.setChatsInView([]));
    contents.on("did-fail-load", (_event, code, _text, _url, isMainFrame) => { if (isMainFrame && code !== -3) center.setChatsInView([]); });
  };
  /** The chats, and the Local workspace, on screen in the window; replaced whole on every change. */
  setCommand("notify_user_view", (args, event) => {
    requireMainFrame(event);
    if (!Array.isArray(args.chats) || args.chats.length > 64) throw new Error("Invalid chats in view.");
    center.setChatsInView(args.chats.map(chat => text(chat, 600)));
    clearViewWithPage(event.sender);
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
    const target = pendingOpen; pendingOpen = null;
    return target;
  });
  return {
    receiveDevice: event => {
      // Ids and the kind only: never the title or the message.
      console.info(`[notify-user] received id=${event.notificationId.slice(0, 8)} workspace=${event.workspace.id.slice(0, 8)} kind=${event.kind}`);
      const createdAt = Date.parse(event.createdAt);
      center.receive("device", { notificationId: event.notificationId, workspaceId: event.workspace.id, chatId: event.chat.id,
        workspaceName: cloudWorkspaceDocumentTitle(event.workspace), chatTitle: event.chat.title, kind: event.kind, turnKey: event.turnKey, ...(Number.isFinite(createdAt) ? { createdAt } : {}) });
    },
    failedChecks: message => {
      const failed = parseFailedChecks(message);
      if (!failed || failed.workspaces.some(({ id }) => center.isInFocusedView({ localWorkspaceId: id }))) return;
      const { id, name } = failed.workspaces[0]!;
      void show({ localWorkspaceId: id }, name.slice(0, 120), failedChecksText(failed), hash(failed.commit)).catch(() => {});
    },
    remote,
    dispose: () => { stopSessionWatch(); stopNotificationWatch(); closeShown(); badgeCount = 0; applyBadge(); },
  };
}
