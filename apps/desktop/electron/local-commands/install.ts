import { app, BrowserWindow, Notification, safeStorage, type IpcMainInvokeEvent } from "electron";
import { cloudWorkspaceDesktopCapabilityEnabled } from "../../src/engine/cloud-workspace-capability";
import { controlPlaneFetch } from "../control-plane-fetch";
import { getAppSetting, setAppSetting } from "../ipc/commands/app";
import { getSessionUserForMain, getValidAccessTokenForMain, onBeforeMainSignOut, initialMainAuthIdentity, onMainAuthIdentityChanged, type SessionIdentity } from "../ipc/commands/auth-session";
import { emitEvent, getMainWindow } from "../ipc/events";
import { setCommand } from "../ipc/router";
import { agentNotificationsEnabled, onAgentNotificationsDisabled } from "../notify-user/preference";
import { IS_LOCAL_DEVELOPMENT } from "../runtime-mode";
import { controlPlaneBaseUrl } from "../workos-desktop-account";
import { safeStorageSealing } from "../remote-hosts/controller-identity";
import { sealedApproverKeys } from "./approver-key";
import { DeviceControl, parseEventStream } from "./control";
import { AppDeviceApprovals } from "./device-approvals";
import { AppDevicePairing, pairingAnswer } from "./device-pairing";
import { deviceTopicEvents } from "./device-topic";
import { accountStreamTopic } from "../cloud-account-stream/install";
import { alwaysAllowFor, deviceIdFor, deviceNameFor, machineIdFor, setAlwaysAllowFor } from "./device-identity";
import { LocalCommandJournal } from "./journal";
import { MachineCommandApprovals } from "./machine-approvals";
import { runLocalCommand } from "./runner";
import { LocalCommandService, type LocalCommandApprovalView, type LocalCommandDecision } from "./service";

import type { NotifyUserEvent } from "@zeros/protocol/notify-user";
import type { LocalCommandDevice } from "@zeros/protocol/local-commands";
import { LOCAL_COMMAND_APPROVALS_EVENT, LOCAL_COMMAND_ELSEWHERE_EVENT, LOCAL_COMMAND_OPEN_EVENT } from "../../shared/local-commands";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Main owns every decision and execution; the renderer only shows approvals
 * and relays the person's choice for a request main raised. */
export function installLocalCommands(options: { notifyUser?(event: NotifyUserEvent): void; approvals?(opened: boolean): void } = {}): {
  dispose(): Promise<void>; enabled: boolean; control: DeviceControl; device(): LocalCommandDevice | undefined;
  /** 12.z: the device channel's hints for workspace sync. */
  onSyncHint(listener: () => void): () => void;
  /** device-sync-hints-v1 is live on the device channel. */
  syncPushed(): boolean;
} {
  const syncHints = new Set<() => void>();
  const enabled = !IS_LOCAL_DEVELOPMENT && cloudWorkspaceDesktopCapabilityEnabled();
  const control = new DeviceControl({ fetch: controlPlaneFetch, baseUrl: controlPlaneBaseUrl, token: getValidAccessTokenForMain });
  const notifications = new Map<string, Notification>();
  const closeNotifications = () => {
    for (const notification of notifications.values()) notification.close();
    notifications.clear();
  };
  const stopNotificationWatch = onAgentNotificationsDisabled(closeNotifications);
  const appSettings = { get: getAppSetting, set: setAppSetting };
  const showApproval = (requestId: string) => {
    const window = getMainWindow();
    if (window && !window.isDestroyed()) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); }
    emitEvent(LOCAL_COMMAND_OPEN_EVENT, { requestId });
  };
  const notify = (approval: LocalCommandApprovalView) => {
    if (!agentNotificationsEnabled() || !Notification.isSupported()) return;
    // Notification Center can show on a lock screen: no command text, only where it comes from.
    const notification = new Notification({ title: `Run a command ${approval.target ? "in" : "on"} ${approval.macName}?`,
      body: `An agent in ${approval.workspaceTitle ?? approval.workspaceName} asks to run a command. Open Zeros to decide.` });
    notification.on("click", () => showApproval(approval.requestId));
    notifications.set(approval.requestId, notification);
    notification.show();
  };
  const accountSession = () => { const user = enabled ? getSessionUserForMain() : null; return user ? { accountId: user.accountId, sessionId: user.sessionId } : null; };
  let approverKeys: ReturnType<typeof sealedApproverKeys> | undefined;
  const signing = { control, keys: () => approverKeys ??= sealedApproverKeys(app.getPath("userData"), safeStorageSealing(safeStorage)),
    session: accountSession, device: () => service.currentDevice() };
  const waiting = () => [...service.approvals(), ...machines.views()];
  const publish = () => {
    const approvals = waiting();
    for (const [requestId, notification] of notifications) if (!approvals.some(approval => approval.requestId === requestId)) { notification.close(); notifications.delete(requestId); }
    emitEvent(LOCAL_COMMAND_APPROVALS_EVENT, approvals);
  };
  const notifyAway = (approval: LocalCommandApprovalView) => { if (!BrowserWindow.getFocusedWindow()) notify(approval); };
  const machines = new MachineCommandApprovals({ approvals: new AppDeviceApprovals(signing),
    changed: added => { publish(); emitEvent(LOCAL_COMMAND_ELSEWHERE_EVENT, machines.elsewhere()); for (const approval of added) notifyAway(approval); } });
  const service: LocalCommandService = new LocalCommandService({
    control,
    // topics-v1: the device topic on the account-stream socket where the server carries it, else the route.
    events: deviceTopicEvents({ topic: accountStreamTopic,
      route: async function* (device, signal) { yield* parseEventStream(await control.events(device, signal)); },
      session: () => { const user = getSessionUserForMain(); return user ? `${user.accountId}:${user.sessionId}` : null; },
      log: line => console.info(`[local-commands] ${line}`) }),
    journal: accountId => LocalCommandJournal.open(app.getPath("userData"), accountId),
    run: (input, signal) => runLocalCommand(input, { signal }),
    identity: { deviceId: accountId => deviceIdFor(appSettings, accountId), name: () => deviceNameFor(appSettings), machineId: accountId => machineIdFor(accountId) },
    settings: { alwaysAllow: accountId => alwaysAllowFor(appSettings, accountId), setAlwaysAllow: (accountId, value) => setAlwaysAllowFor(appSettings, accountId, value) },
    session: async () => { const user = getSessionUserForMain(); return user ? { accountId: user.accountId, sessionId: user.sessionId } : null; },
    publish: () => publish(),
    notify: notifyAway,
    // Zeros says so at once when one waits as a stream opens, so an opening matters only to what is shown already.
    machineApprovals: opened => {
      if (!opened || machines.views().length || machines.elsewhere().length) void machines.refresh();
      options.approvals?.(opened);
    },
    ...(options.notifyUser ? { notifyUser: options.notifyUser } : {}),
    syncHint: () => { for (const listener of syncHints) listener(); },
  });

  let current: string | null = null, changing = Promise.resolve();
  const sync = (user: SessionIdentity | undefined) => {
    const next = enabled && user ? `${user.accountId}:${user.sessionId}` : null;
    changing = changing.then(async () => {
      if (next === current) return;
      await service.stop(); machines.clear();
      current = next;
      if (next) await service.start();
    }).catch(() => {});
  };
  const stopSessionWatch = onMainAuthIdentityChanged(sync);
  const stopSignOut = onBeforeMainSignOut(() => service.beforeSignOut());
  sync(initialMainAuthIdentity());

  const requireMainFrame = (event: IpcMainInvokeEvent) => {
    const window = getMainWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error("Local commands require the app window.");
  };
  const requestId = (value: unknown) => { if (typeof value !== "string" || !UUID.test(value)) throw new Error("Invalid local command request."); return value; };
  setCommand("local_commands_approvals", (_args, event) => { requireMainFrame(event); return waiting(); });
  setCommand("local_commands_elsewhere", (_args, event) => { requireMainFrame(event); return machines.elsewhere(); });
  setCommand("local_commands_decide", async (args, event) => {
    requireMainFrame(event);
    const decision = args.decision;
    if (decision !== "deny" && decision !== "yes" && decision !== "always") throw new Error("Invalid local command decision.");
    const id = requestId(args.requestId);
    await (machines.has(id) ? machines : service).decide(id, decision as LocalCommandDecision);
    return true;
  });
  /** The renderer asks when the request's workspace is not open on screen. */
  setCommand("local_commands_notify", (args, event) => {
    requireMainFrame(event);
    const approval = waiting().find(item => item.requestId === requestId(args.requestId));
    if (approval && !notifications.has(approval.requestId)) notify(approval);
    return true;
  });
  setCommand("local_commands_always_get", (_args, event) => {
    requireMainFrame(event);
    const user = getSessionUserForMain();
    return user ? alwaysAllowFor(appSettings, user.accountId) : false;
  });
  setCommand("local_commands_always_set", (args, event) => {
    requireMainFrame(event);
    if (typeof args.enabled !== "boolean") throw new Error("Invalid local command setting.");
    const user = getSessionUserForMain();
    if (!user) throw new Error("Sign in to change local command approvals.");
    setAlwaysAllowFor(appSettings, user.accountId, args.enabled);
    return args.enabled;
  });
  setCommand("local_commands_device", (_args, event) => {
    requireMainFrame(event);
    const device = service.currentDevice();
    return device ? { deviceId: device.deviceId, headers: service.deviceHeaders() } : null;
  });
  setCommand("local_commands_connect", async (args, event) => {
    requireMainFrame(event);
    const device = service.currentDevice();
    if (!device || typeof args.workspaceId !== "string" || !UUID.test(args.workspaceId)) throw new Error("This Mac is not ready for local commands.");
    return control.connect(device, args.workspaceId);
  });
  setCommand("local_commands_disconnect", async (args, event) => {
    requireMainFrame(event);
    const device = service.currentDevice();
    if (!device || typeof args.workspaceId !== "string" || !UUID.test(args.workspaceId) || typeof args.deviceId !== "string" || !UUID.test(args.deviceId))
      throw new Error("This Mac is not ready for local commands.");
    return control.disconnect(device, args.workspaceId, args.deviceId);
  });
  // Pairing a device from a Cloud chat: main signs as this app's approver key; the renderer shows codes and relays choices.
  const pairing = new AppDevicePairing(signing);
  const pairingArgs = (args: Record<string, unknown>) => {
    if (typeof args.workspaceId !== "string" || !UUID.test(args.workspaceId)) throw new Error("Invalid device pairing request.");
    const workspaceId = args.workspaceId.toLowerCase();
    if (args.pairingId === undefined) return { workspaceId, pairingId: "" };
    if (typeof args.pairingId !== "string" || !UUID.test(args.pairingId)) throw new Error("Invalid device pairing request.");
    return { workspaceId, pairingId: args.pairingId.toLowerCase() };
  };
  setCommand("device_pairing_issue", async (args, event) => {
    requireMainFrame(event);
    const { workspaceId } = pairingArgs({ workspaceId: args.workspaceId });
    if (typeof args.chatId !== "string" || !args.chatId || args.chatId.length > 256 || [...args.chatId].some(character => character.charCodeAt(0) < 32))
      throw new Error("Invalid device pairing request.");
    return pairingAnswer(pairing.issue(workspaceId, args.chatId));
  });
  setCommand("device_pairing_read", async (args, event) => {
    requireMainFrame(event);
    const { workspaceId, pairingId } = pairingArgs(args);
    if (!pairingId) throw new Error("Invalid device pairing request.");
    return pairingAnswer(pairing.read(workspaceId, pairingId));
  });
  setCommand("device_pairing_confirm", async (args, event) => {
    requireMainFrame(event);
    const { workspaceId, pairingId } = pairingArgs(args);
    if (!pairingId || typeof args.comparisonCode !== "string" || !/^[0-9A-Z]{6}$/.test(args.comparisonCode)) throw new Error("Invalid device pairing request.");
    return pairingAnswer(pairing.confirm(workspaceId, pairingId, args.comparisonCode));
  });
  setCommand("device_pairing_cancel", async (args, event) => {
    requireMainFrame(event);
    const { workspaceId, pairingId } = pairingArgs(args);
    if (!pairingId) throw new Error("Invalid device pairing request.");
    await pairing.cancel(workspaceId, pairingId);
    return true;
  });
  return { enabled, control, device: () => service.currentDevice(),
    onSyncHint: listener => { syncHints.add(listener); return () => { syncHints.delete(listener); }; },
    syncPushed: () => service.syncPushed(),
    dispose: async () => { stopSessionWatch(); stopSignOut(); stopNotificationWatch(); closeNotifications(); await service.stop(); machines.clear(); } };
}
