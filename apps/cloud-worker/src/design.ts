import { DesignSourceConflict, type DesignFileHost } from "@zeros/design-runtime/source-store";
import { DESIGN_LIMITS, DesignCancelSchema, DesignRequestSchema, type DesignRequest, type DesignReply, type DesignResult } from "@zeros/protocol/cloud-design";
import type { WorkspaceService } from "./workspace/service";

export type DesignHandler = (request: DesignRequest, live: () => boolean, signal: AbortSignal) => Promise<DesignResult>;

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
    private readonly send: (reply: DesignReply) => Promise<boolean>,
    private readonly refuse: () => void,
  ) {}

  receive(value: unknown): void {
    if (!this.authorized()) return this.refuse();
    const cancel = DesignCancelSchema.safeParse(value);
    if (cancel.success) { this.pending.get(cancel.data.id)?.abort(); return; }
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
