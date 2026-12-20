import type { IpcMainInvokeEvent, WebContents } from "electron";
import WebSocket from "ws";
import { DESIGN_LIMITS, DesignRequestSchema, DesignReplySchema } from "@zeros/protocol/cloud-design";
import { DESIGN_ENGINE_LIMITS, DesignEngineReplySchema, DesignEngineRequestSchema } from "@zeros/protocol/cloud-design-engine";
import { z } from "zod";
import type { LocalCommandDevice } from "@zeros/protocol/local-commands";
import { CLOUD_V2_MAX_FRAME_BYTES } from "@zeros/protocol/cloud-v2-relay";
import { CLOUD_READ_CLOSED_EVENT } from "../../shared/cloud-reads";
import { getSessionUserForMain, onMainAuthSessionChanged } from "../ipc/commands/auth-session";
import { emitEvent, getMainWindow } from "../ipc/events";
import { setCommand } from "../ipc/router";
import type { DeviceControl } from "../local-commands/control";
import { DirectReads, type ReadSocket } from "./direct";
import { provideDirectGithub } from "./github";

const uuid = z.string().uuid();
const DialSchema = z.object({ workspaceId: uuid, revision: z.string().max(128).optional() }).strict();
const DesignDialSchema = z.object({ workspaceId: uuid, revision: z.string().max(128).optional(), retry: z.literal(true).optional() }).strict();
const RequestSchema = z.object({ workspaceId: uuid, instanceId: z.string().min(1).max(256), frame: z.record(z.string(), z.unknown()),
  keep: z.boolean() }).strict();
const CancelSchema = z.object({ workspaceId: uuid, id: z.string().min(1).max(256) }).strict();
const RelayedSchema = z.object({ count: z.number().int().min(1).max(100_000) }).strict();

/** Direct reads in main: the selected cloud workspace's file and Git reads skip the relay over this Mac's own socket
 * to its VM. The grant, Boat's port token and the worker URL stay here. */
export function installDirectReads(local: { control: DeviceControl; device(): LocalCommandDevice | undefined }): { dispose(): void } {
  const reads = new DirectReads({
    grant: async workspaceId => {
      const device = local.device();
      if (!device) throw Object.assign(new Error("Direct reads: no device"), { code: "no_device" });
      return local.control.readGrant(device, workspaceId);
    },
    // The same dial as the terminal socket's: port-auth cookie and grant headers, no redirects; the relay's frame limit.
    dial: (url, protocol, headers) => new WebSocket(url, protocol, { headers, maxPayload: CLOUD_V2_MAX_FRAME_BYTES + 4096, perMessageDeflate: false,
      followRedirects: false, handshakeTimeout: 10_000 }) as unknown as ReadSocket,
    closed: workspaceId => emitEvent(CLOUD_READ_CLOSED_EVENT, { workspaceId }),
    log: line => console.info(`[cloud-reads] ${line}`),
  });
  const design = new DirectReads({
    design: true,
    grant: async workspaceId => {
      const device = local.device();
      if (!device) throw new Error("Device unavailable.");
      return local.control.designGrant(device, workspaceId);
    },
    // A desktop Design reply (direct-design-engine-v1) can carry a thumbnail batch.
    dial: (url, protocol, headers) => new WebSocket(url, protocol, { headers, maxPayload: Math.max(DESIGN_LIMITS.bytes, DESIGN_ENGINE_LIMITS.replyBytes + 4096),
      perMessageDeflate: false, followRedirects: false, handshakeTimeout: 10_000 }) as unknown as ReadSocket,
    closed: () => {},
    log: line => console.info(`[cloud-design] ${line}`),
  });
  const release = () => { reads.reset(); design.reset(); };
  // Another account or session closes every socket; a token refresh for the same session does not.
  const identity = () => { const user = getSessionUserForMain(); return user ? `${user.accountId}\u0000${user.sessionId}` : null; };
  let current = identity();
  const offSession = onMainAuthSessionChanged(() => {
    const next = identity();
    if (next !== current) { current = next; release(); }
  });
  // A reloaded, crashed or closed renderer has no reads left waiting on these sockets.
  const observed = new WeakSet<WebContents>();
  const requireMainFrame = (event: IpcMainInvokeEvent) => {
    const window = getMainWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error("Direct reads require the app window.");
    const contents = event.sender;
    if (observed.has(contents)) return;
    observed.add(contents);
    contents.once("destroyed", release);
    contents.on("render-process-gone", release);
    contents.on("did-start-navigation", (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) release();
    });
  };
  setCommand("cloud_design_dial", (args, event) => {
    requireMainFrame(event);
    return design.dial(DesignDialSchema.parse(args));
  });
  setCommand("cloud_design_cancel", (args, event) => {
    requireMainFrame(event);
    design.cancel(CancelSchema.parse(args));
    return true;
  });
  const designRequest = z.object({ instanceId: uuid, frame: DesignRequestSchema }).strict();
  setCommand("cloud_design_request", async (args, event) => {
    requireMainFrame(event);
    const { frame, instanceId } = designRequest.parse(args);
    const { workspaceId } = frame.params;
    const timer = setTimeout(() => design.cancel({ workspaceId, id: frame.id }), DESIGN_LIMITS.timeoutMs);
    try {
      const reply = await design.request({ workspaceId, instanceId, frame, keep: true });
      const parsed = "frame" in reply && DesignReplySchema.safeParse(reply.frame);
      if (!parsed || !parsed.success || parsed.data.requestId !== frame.id) throw new Error("Design connection unavailable.");
      return parsed.data;
    } finally { clearTimeout(timer); }
  });
  // The desktop's own design.* requests for a cloud workspace, on its Design socket; never the relay.
  const designEngineRequest = z.object({ instanceId: uuid, frame: DesignEngineRequestSchema,
    timeoutMs: z.number().int().min(1_000).max(DESIGN_ENGINE_LIMITS.timeoutMs) }).strict();
  setCommand("cloud_design_engine_request", async (args, event) => {
    requireMainFrame(event);
    const { frame, instanceId, timeoutMs } = designEngineRequest.parse(args);
    const workspaceId = String(frame.params.workspaceId).split("/")[3]!;
    const timer = setTimeout(() => design.cancel({ workspaceId, id: frame.id }), timeoutMs);
    try {
      const reply = await design.request({ workspaceId, instanceId, frame, keep: true });
      if (!("frame" in reply)) return { unavailable: reply.relay };
      const parsed = DesignEngineReplySchema.safeParse(reply.frame);
      if (!parsed.success || parsed.data.requestId !== frame.id) throw new Error("Design connection unavailable.");
      return parsed.data;
    } finally { clearTimeout(timer); }
  });
  setCommand("cloud_read_dial", (args, event) => {
    requireMainFrame(event);
    return reads.dial(DialSchema.parse(args));
  });
  setCommand("cloud_read_request", (args, event) => {
    requireMainFrame(event);
    return reads.request(RequestSchema.parse(args));
  });
  setCommand("cloud_read_cancel", (args, event) => {
    requireMainFrame(event);
    reads.cancel(CancelSchema.parse(args));
    return true;
  });
  setCommand("cloud_read_relayed", (args, event) => {
    requireMainFrame(event);
    reads.relayed(RelayedSchema.parse(args).count);
    return true;
  });
  const withdrawGithub = provideDirectGithub(reads);
  return { dispose: () => { withdrawGithub(); offSession(); reads.dispose(); design.dispose(); } };
}
