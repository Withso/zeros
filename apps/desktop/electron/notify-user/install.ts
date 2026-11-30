import { BrowserWindow, Notification, type IpcMainInvokeEvent } from "electron";
import type { NotifyUserEvent } from "@zeros/protocol/notify-user";
import { emitEvent, getMainWindow, openMainWindowForNavigation } from "../ipc/events";
import { setCommand } from "../ipc/router";
import { getAppSetting, setAppSetting } from "../ipc/commands/app";
import { getSessionUserForMain, onMainAuthSessionChanged } from "../ipc/commands/auth-session";
import { NotifyUserCenter } from "./center";
import { NOTIFY_USER_ATTENTION_EVENT, NOTIFY_USER_OPEN_EVENT, type AgentNotificationKind, type NotifyUserChat } from "../../shared/notify-user";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHOWN_LIMIT = 20;
const SETTING = "agent-notifications";
const agentMessages = {
  approval: { suffix: "needs you", body: "The agent needs your approval." },
  answer: { suffix: "needs you", body: "The agent has a question." },
  finished: { suffix: "finished", body: "The agent finished working." },
  failed: { suffix: "stopped with an error", body: "Open the chat to see what happened." },
} satisfies Record<AgentNotificationKind, { suffix: string; body: string }>;

export function installNotifyUser(): { receiveDevice(event: NotifyUserEvent): void; dispose(): void } {
  // Keep each shown notification referenced, or its click handler can be collected.
  const shown: Notification[] = [];
  let enabled = getAppSetting(SETTING) !== "false";
  // Electron requests macOS authorization when it first initializes the
  // presenter. Start that before an agent needs to deliver its first alert.
  let supported = enabled && Notification.isSupported();
  let pendingOpen: NotifyUserChat | null = null;
  const open = (target: NotifyUserChat) => {
    pendingOpen = target;
    const window = getMainWindow();
    if (!window || window.isDestroyed()) { openMainWindowForNavigation(); return; }
    if (window.isMinimized()) window.restore();
    window.show(); window.focus();
    emitEvent(NOTIFY_USER_OPEN_EVENT, null);
  };
  const show = ({ title, body, onClick }: { title: string; body: string; onClick(): void }) => {
    if (!enabled || !supported) return;
    const notification = new Notification({ title, body });
    notification.on("click", () => { if (shown.includes(notification)) onClick(); });
    shown.push(notification);
    if (shown.length > SHOWN_LIMIT) shown.shift()?.close();
    notification.show();
  };
  const center = new NotifyUserCenter({
    now: () => Date.now(),
    focused: () => !!BrowserWindow.getFocusedWindow() && BrowserWindow.getFocusedWindow() === getMainWindow(),
    show,
    open,
    attention: arrival => emitEvent(NOTIFY_USER_ATTENTION_EVENT, { workspaceId: arrival.workspaceId, chatId: arrival.chatId } satisfies NotifyUserChat),
  });

  // A notification names one account's chat; it must not stay clickable, or
  // open that chat in the window, after another account signs in.
  let account = getSessionUserForMain()?.accountId ?? null;
  const stopSessionWatch = onMainAuthSessionChanged(() => {
    const next = getSessionUserForMain()?.accountId ?? null;
    if (next === account) return;
    account = next;
    for (const notification of shown.splice(0)) notification.close();
    pendingOpen = null;
  });

  const requireMainFrame = (event: IpcMainInvokeEvent) => {
    const window = getMainWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error("Notifications require the app window.");
  };
  const text = (value: unknown, max: number, allowEmpty = false) => {
    if (typeof value !== "string" || value.length > max || (!allowEmpty && !value.trim())) throw new Error("Invalid notification.");
    return value;
  };
  setCommand("notify_user_enabled", (args, event) => {
    requireMainFrame(event);
    if (args.enabled !== undefined && typeof args.enabled !== "boolean") throw new Error("Invalid notification setting.");
    if (args.enabled !== undefined && args.enabled !== enabled) {
      setAppSetting(SETTING, args.enabled ? "" : "false");
      enabled = args.enabled;
      if (enabled) supported = Notification.isSupported();
      else for (const notification of shown.splice(0)) notification.close();
    }
    return enabled;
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
    if ((kind === "approval" || kind === "answer") && center.isInFocusedView(target)) return;
    const chatTitle = text(args.chatTitle, 4096, true).trim().slice(0, 175) || "A chat";
    const { suffix, body } = agentMessages[kind];
    show({ title: `${chatTitle} · ${suffix}`, body, onClick: () => open(target) });
  });
  /** The bridge path: an attached app saw the worker's `attention` update. */
  setCommand("notify_user_attention", (args, event) => {
    requireMainFrame(event);
    if (typeof args.notificationId !== "string" || !UUID.test(args.notificationId) || typeof args.workspaceId !== "string" || !UUID.test(args.workspaceId))
      throw new Error("Invalid notification.");
    const organizationId = args.organizationId;
    if (organizationId !== undefined && (typeof organizationId !== "string" || !UUID.test(organizationId)))
      throw new Error("Invalid notification.");
    return center.receive("app", { notificationId: args.notificationId, workspaceId: args.workspaceId, chatId: text(args.chatId, 256),
      ...(organizationId ? { organizationId } : {}),
      chatTitle: text(args.chatTitle, 4096, true).slice(0, 200), title: text(args.title, 80) });
  });
  /** Worker chat keys on screen in the window; replaced whole on every change. */
  setCommand("notify_user_view", (args, event) => {
    requireMainFrame(event);
    if (!Array.isArray(args.chats) || args.chats.length > 64) throw new Error("Invalid chats in view.");
    center.setChatsInView(args.chats.map(chat => text(chat, 600)));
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
        chatTitle: event.chat.title, title: event.title, ...(Number.isFinite(createdAt) ? { createdAt } : {}) });
    },
    dispose: () => { stopSessionWatch(); for (const notification of shown.splice(0)) notification.close(); },
  };
}
