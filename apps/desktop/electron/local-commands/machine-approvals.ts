import { LOCAL_COMMAND_LIMITS } from "@zeros/protocol/local-commands";
import type { WorkspaceCommandApprovalView } from "@zeros/protocol/workspace-commands";
import type { LocalCommandApprovalView, LocalCommandDecision, LocalCommandElsewhere } from "../../shared/local-commands";
import { DeviceControlError } from "./control";
import { DeviceApprovalError, type AppDeviceApprovals, type DeviceApprovalShown } from "./device-approvals";

const DECISIONS = { deny: "deny", yes: "approve", always: "approve_always" } as const;
/** A request waits two minutes at most, so a list that failed is read again soon. */
const RETRY_MS = [1_000, 3_000, 9_000, 30_000] as const;

/** The commands of paired computers and of other Cloud workspaces that wait for this app's answer, beside those this Mac is asked to run itself. */
export class MachineCommandApprovals {
  private away: LocalCommandElsewhere[] = [];
  private readonly held = new Map<string, { view: LocalCommandApprovalView; timer: ReturnType<typeof setTimeout> }>();
  /** Decided here: a read that began before the answer still lists them. */
  private readonly answered = new Set<string>();
  private reading?: Promise<void>;
  private again = false;
  /** Moves with the sign-in: a reply for an earlier one is dropped. */
  private epoch = 0;

  constructor(private readonly deps: {
    approvals: Pick<AppDeviceApprovals, "list" | "decide">;
    changed(added: LocalCommandApprovalView[]): void;
    sleep?(ms: number): Promise<void>;
  }) {}

  views(): LocalCommandApprovalView[] { return [...this.held.values()].map(({ view }) => view); }
  /** Commands that wait where this app may not answer. */
  elsewhere(): LocalCommandElsewhere[] { return this.away; }
  has(requestId: string): boolean { return this.held.has(requestId); }

  /** Zeros said the list changed. One read at a time, and one more when it changed meanwhile. */
  refresh(): Promise<void> {
    if (this.reading) { this.again = true; return this.reading; }
    const reading: Promise<void> = this.read(this.epoch).finally(() => { if (this.reading === reading) this.reading = undefined; });
    return this.reading = reading;
  }
  private async read(epoch: number): Promise<void> {
    for (let failed = 0; epoch === this.epoch;) {
      this.again = false;
      try {
        const listed = await this.deps.approvals.list();
        if (epoch !== this.epoch) return;
        this.accept(listed); failed = 0;
        if (!this.again) return;
      } catch {
        const delay = RETRY_MS[failed++];
        if (delay === undefined) return;
        await (this.deps.sleep?.(delay) ?? new Promise<void>(resolve => { setTimeout(resolve, delay).unref?.(); }));
      }
    }
  }
  private accept({ shown, workspaces, elsewhere }: Awaited<ReturnType<AppDeviceApprovals["list"]>>): void {
    const now = Date.now(), away = elsewhere.map(({ requestId, workspaceId, chatId, machine }) => ({ requestId, workspaceId, chatId, macName: machine.name }));
    const moved = JSON.stringify(away) !== JSON.stringify(this.away);
    this.away = away;
    const listed = [...shown.map(viewOf), ...workspaces.map(workspaceViewOf)];
    const waiting = listed.filter(item => Date.parse(item.approvalDeadline) > now && !this.answered.has(item.requestId)), added: LocalCommandApprovalView[] = [];
    const gone = [...this.held.keys()].filter(id => !waiting.some(item => item.requestId === id));
    for (const id of gone) this.drop(id);
    for (const view of waiting) {
      if (this.held.has(view.requestId)) continue;
      const timer = setTimeout(() => { this.drop(view.requestId); this.deps.changed([]); }, Date.parse(view.approvalDeadline) - now);
      timer.unref?.();
      this.held.set(view.requestId, { view, timer }); added.push(view);
    }
    if (moved || gone.length || added.length) this.deps.changed(added);
  }
  private drop(requestId: string): void { clearTimeout(this.held.get(requestId)?.timer); this.held.delete(requestId); }

  /** Throws when the answer couldn't be sent. One that somebody gave first, or that came too late, only takes the question away. */
  async decide(requestId: string, decision: LocalCommandDecision): Promise<void> {
    const epoch = this.epoch;
    try { await this.deps.approvals.decide(requestId, DECISIONS[decision]); }
    catch (error) {
      const settled = error instanceof DeviceControlError ? error.status === 404 || ["approval_decided", "local_command_not_pending"].includes(error.code)
        : error instanceof DeviceApprovalError && error.code === "unknown";
      if (!settled) throw error;
    }
    if (epoch !== this.epoch) return;
    this.answered.add(requestId);
    if (!this.held.has(requestId)) return;
    this.drop(requestId); this.deps.changed([]);
  }

  clear(): void {
    this.epoch++; this.reading = undefined; this.answered.clear();
    if (!this.held.size && !this.away.length) return;
    this.away = [];
    for (const id of [...this.held.keys()]) this.drop(id);
    this.deps.changed([]);
  }
}

/** Every field the signature covers, as it will be signed. */
function viewOf({ requestId, workspace, chat, machine, input, approvalDeadline }: DeviceApprovalShown): LocalCommandApprovalView {
  return { requestId, workspaceId: workspace.id, workspaceName: workspace.name, workspaceTitle: workspace.title, chatId: chat.id, chatTitle: chat.title,
    macName: machine.name, machine: { platform: machine.platform, shell: machine.shell }, command: input.command, timeoutMs: input.timeoutMs, approvalDeadline,
    ...(input.cwd === null ? {} : { cwd: input.cwd }), ...(input.description === null ? {} : { description: input.description }),
    ...(input.reason === null ? {} : { reason: input.reason }), ...(input.extendedTimeoutReason === null ? {} : { extendedTimeoutReason: input.extendedTimeoutReason }) };
}
function workspaceViewOf({ requestId, workspace, chat, target, input, approvalDeadline }: WorkspaceCommandApprovalView): LocalCommandApprovalView {
  return { requestId, workspaceId: workspace.id, workspaceName: workspace.name, workspaceTitle: workspace.title, chatId: chat.id, chatTitle: chat.title,
    macName: target.name, target: { id: target.id, title: target.title, asleep: target.asleep }, command: input.command,
    timeoutMs: input.timeoutMs ?? LOCAL_COMMAND_LIMITS.defaultTimeoutMs, approvalDeadline, ...(input.cwd === undefined ? {} : { cwd: target.cwd }),
    ...(input.description === undefined ? {} : { description: input.description }), ...(input.reason === undefined ? {} : { reason: input.reason }),
    ...(input.extendedTimeoutReason === undefined ? {} : { extendedTimeoutReason: input.extendedTimeoutReason }) };
}
