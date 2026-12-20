import { DesignSourceConflict, type DesignFileHost } from "@zeros/design-runtime/source-store";
import { DESIGN_LIMITS, DesignCancelSchema, DesignRequestSchema, type DesignRequest, type DesignReply, type DesignResult } from "@zeros/protocol/cloud-design";
import { DESIGN_ENGINE_LIMITS, DesignEngineRequestSchema, type DesignEngineReply, type DesignEngineRequest } from "@zeros/protocol/cloud-design-engine";
import type { WorkspaceService } from "./workspace/service";

export type DesignHandler = (request: DesignRequest, live: () => boolean, signal: AbortSignal) => Promise<DesignResult>;
/** The desktop's own `design.*` operations, served by the desktop Design engine on this VM. */
export type DesignEngineHandler = (request: DesignEngineRequest, live: () => boolean, signal: AbortSignal, connection: DesignConnection) => Promise<unknown>;
/** One Design socket: catalog cursors and preview work are its own, retired when it closes. */
export interface DesignConnection { id: string; authority: string }

/** A failure as the desktop engine reports it: its Git or Design code, message and remediation; anything else is WORKSPACE_OP_FAILED.
 * Only the workspace's creator holds a Design grant to their own VM, so its message reaches them as Local's would. */
export function designEngineError(requestId: string, error: unknown): DesignEngineReply {
  const fields = error as { code?: unknown; remediation?: unknown } | null;
  const code = typeof fields?.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(fields.code) ? fields.code : "WORKSPACE_OP_FAILED";
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 4096);
  return { type: "DESIGN_ENGINE_ERROR", requestId, code, message,
    ...(typeof fields?.remediation === "string" ? { remediation: fields.remediation.slice(0, 4096) } : {}) };
}

/** A result past the Design frame limit: that request fails, and the socket and its other requests stay. */
export function designEngineTooLarge(requestId: string): DesignEngineReply {
  return { type: "DESIGN_ENGINE_ERROR", requestId, code: "DESIGN_TOO_LARGE", message: "This Design result is too large to send from the cloud workspace." };
}

export function designFiles(service: Pick<WorkspaceService, "files">, live: () => boolean): DesignFileHost {
  return {
    reserve: directory => service.files.reserveDesignFolder(directory, live),
    rename: (directory, name) => service.files.renameDesignFolder(directory, name, live),
    create: (path, content) => service.files.changeDesignFrame(path, content, true, live),
    remove: (path, expected) => service.files.changeDesignFrame(path, expected, false, live),
    read: path => service.files.readDesignText(path),
    replace: (path, expected, content) => service.files.replaceDesignText(path, expected, content, live),
  };
}

/** One grant-bound socket. No generic workspace client or relay sender is available here. */
export class DesignSession {
  private readonly pending = new Map<string, AbortController>();

  constructor(
    private readonly workspaceId: string,
    private readonly handle: DesignHandler,
    private readonly authorized: () => boolean,
    private readonly send: (reply: DesignReply | DesignEngineReply) => Promise<boolean>,
    private readonly refuse: () => void,
    private readonly engine?: DesignEngineHandler,
    /** The organization this workspace belongs to: an engine request names the workspace by its desktop key. */
    private readonly organizationId?: string,
    private readonly connection: DesignConnection = { id: "design", authority: "" },
  ) {}

  receive(value: unknown): void {
    if (!this.authorized()) return this.refuse();
    const cancel = DesignCancelSchema.safeParse(value);
    if (cancel.success) { this.pending.get(cancel.data.id)?.abort(); return; }
    if ((value as { type?: unknown }).type === "DESIGN_ENGINE_REQUEST") return this.receiveEngine(value);
    const request = DesignRequestSchema.safeParse(value);
    if (!request.success || request.data.params.workspaceId !== this.workspaceId || this.pending.has(request.data.id))
      return this.refuse();
    const requestId = request.data.id;
    if (this.pending.size >= DESIGN_LIMITS.pending) {
      void this.send({ type: "WORKSPACE_ERROR", requestId, code: "busy" }).catch(this.refuse);
      return;
    }
    const controller = new AbortController();
    this.pending.set(requestId, controller);
    const live = () => !controller.signal.aborted && this.authorized();
    void this.run(request.data, live, controller.signal).catch(this.refuse).finally(() => this.pending.delete(requestId));
  }

  private receiveEngine(value: unknown): void {
    const request = this.engine && this.organizationId ? DesignEngineRequestSchema.safeParse(value) : undefined;
    if (!this.organizationId) return this.refuse();
    const key = request?.success ? String(request.data.params.workspaceId).split("/") : [];
    if (!request?.success || key[2] !== this.organizationId.toLowerCase() || key[3] !== this.workspaceId.toLowerCase() || this.pending.has(request.data.id))
      return this.refuse();
    const requestId = request.data.id;
    if (this.pending.size >= DESIGN_ENGINE_LIMITS.pending) {
      void this.send({ type: "DESIGN_ENGINE_ERROR", requestId, code: "DESIGN_BUSY", message: "Design is busy. Try again." }).catch(this.refuse);
      return;
    }
    const controller = new AbortController();
    this.pending.set(requestId, controller);
    const live = () => !controller.signal.aborted && this.authorized();
    const handle = this.engine!;
    void (async () => {
      let reply: DesignEngineReply;
      try { reply = { type: "DESIGN_ENGINE_RESPONSE", requestId, result: await handle(request.data, live, controller.signal, this.connection) ?? null }; }
      catch (error) { reply = designEngineError(requestId, error); }
      if (live()) await this.send(reply);
    })().catch(this.refuse).finally(() => this.pending.delete(requestId));
  }

  private async run(frame: DesignRequest, live: () => boolean, signal: AbortSignal): Promise<void> {
    let reply: DesignReply;
    try {
      const result = await this.handle(frame, live, signal);
      reply = { type: "WORKSPACE_RESPONSE", requestId: frame.id, result };
    } catch (error) {
      reply = { type: "WORKSPACE_ERROR", requestId: frame.id, code: error instanceof DesignSourceConflict ? "conflict" : "unavailable" };
    }
    if (live()) await this.send(reply);
  }

  dispose(): void {
    for (const controller of this.pending.values()) controller.abort();
  }
}
