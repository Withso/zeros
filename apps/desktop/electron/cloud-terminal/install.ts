import { net, type IpcMainInvokeEvent, type WebContents } from "electron";
import WebSocket from "ws";
import { z } from "zod";
import type { LocalCommandDevice } from "@zeros/protocol/local-commands";
import { CLOUD_TERMINAL_FRAME_EVENT, CLOUD_TERMINAL_RECONNECTED_EVENT } from "../../shared/cloud-terminal";
import { mainCloudRequestCensus } from "../cloud-request-census";
import { getSessionUserForMain, onMainAuthSessionChanged } from "../ipc/commands/auth-session";
import { emitEvent, getMainWindow } from "../ipc/events";
import { setCommand } from "../ipc/router";
import type { DeviceControl } from "../local-commands/control";
import { DirectTerminalError, DirectTerminals, type TerminalSocket } from "./direct";

const uuid = z.string().uuid();
const sessionId = z.string().min(1).max(256);
const OpenSchema = z.object({ workspaceId: uuid, sessionId, revision: z.string().max(128).optional() }).strict();
const SendSchema = z.object({ workspaceId: uuid, frame: z.record(z.string(), z.unknown()) }).strict();
const DetachSchema = z.object({ workspaceId: uuid, sessionId }).strict();
const ViewsSchema = z.object({ workspaceId: uuid, viewing: z.boolean() }).strict();

/** P3 in main: a cloud terminal's direct socket to its VM. The renderer asks which transport a terminal uses and
 * exchanges PTY frames; the grant, Boat's port token and the worker URL stay here. */
export function installDirectTerminals(local: { control: DeviceControl; device(): LocalCommandDevice | undefined }): { dispose(): void } {
  const terminals = new DirectTerminals({
    grant: async workspaceId => {
      const device = local.device();
      if (!device) throw new DirectTerminalError("no_device");
      return local.control.terminalGrant(device, workspaceId);
    },
    // The same dial as the sync socket's: port-auth cookie and grant headers, no redirects.
    dial: (url, protocol, headers) => new WebSocket(url, protocol, { headers, maxPayload: 8 * 1024 * 1024, perMessageDeflate: false,
      followRedirects: false, handshakeTimeout: 10_000 }) as unknown as TerminalSocket,
    frame: (workspaceId, frame) => emitEvent(CLOUD_TERMINAL_FRAME_EVENT, { workspaceId, frame }),
    reconnected: workspaceId => emitEvent(CLOUD_TERMINAL_RECONNECTED_EVENT, { workspaceId }),
    census: outcome => mainCloudRequestCensus.terminal(outcome),
    log: line => console.info(`[cloud-terminal] ${line}`),
    online: () => net.isOnline(),
  });
  // Another account or session closes every socket; a token refresh for the same session does not.
  const identity = () => { const user = getSessionUserForMain(); return user ? `${user.accountId}\u0000${user.sessionId}` : null; };
  let current = identity();
  const offSession = onMainAuthSessionChanged(() => {
    const next = identity();
    if (next !== current) { current = next; terminals.reset(); }
  });
  // A reloaded, crashed or closed renderer has no terminals left to hear these sockets.
  const observed = new WeakSet<WebContents>();
  const requireMainFrame = (event: IpcMainInvokeEvent) => {
    const window = getMainWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error("Terminals require the app window.");
    const contents = event.sender;
    if (observed.has(contents)) return;
    observed.add(contents);
    const release = () => terminals.reset();
    contents.once("destroyed", release);
    contents.on("render-process-gone", release);
    contents.on("did-start-navigation", (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) release();
    });
  };
  setCommand("cloud_terminal_open", async (args, event) => {
    requireMainFrame(event);
    const reply = await terminals.open(OpenSchema.parse(args));
    return reply.direct ? { direct: true } : { direct: false, reason: reply.reason };
  });
  setCommand("cloud_terminal_send", (args, event) => {
    requireMainFrame(event);
    const input = SendSchema.parse(args);
    return terminals.send(input.workspaceId, input.frame);
  });
  setCommand("cloud_terminal_detach", (args, event) => {
    requireMainFrame(event);
    const input = DetachSchema.parse(args);
    terminals.detach(input.workspaceId, input.sessionId);
    return true;
  });
  setCommand("cloud_terminal_views", (args, event) => {
    requireMainFrame(event);
    const input = ViewsSchema.parse(args);
    terminals.setViewing(input.workspaceId, input.viewing);
    return true;
  });
  return { dispose: () => { offSession(); terminals.reset(); } };
}
