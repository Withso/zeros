import { remoteScopedId } from "@zeros/protocol/remote-host";
import type { AgentNotificationKind } from "../../shared/notify-user";
import type { ComputerHandoutCard, HandoutGoOn } from "../../shared/agent-handout";
import type { RemoteHostEventView, RemoteHostPrompt, RemoteHostSnapshot } from "./controller";

/** All an alert may say. Nothing an agent or a person wrote in the chat has a place here. */
export interface RemoteNotice {
  chatId: string;
  workspaceName: string;
  kind: AgentNotificationKind | "interrupted";
  /** The request, or the turn that ended: each alerts once. */
  about: string;
}
export interface RemoteNoticeSink {
  show(notice: RemoteNotice): void;
  /** An exact chat ID, or a host or workspace prefix ending in a colon when access ends. */
  close(chatIdOrPrefix: string, about?: string): void;
}
/** Whom this Mac speaks for on one host. */
export interface RemoteNoticeReader { account: string; controllerId: string | undefined }

const MAX_TURNS = 256;
const ALERTS = { permission: "approval", question: "answer" } as const;
type Place = { workspaceId: string; chatId: string };
interface Host {
  /** Stands for a workspace without a title: its chat's own words may not show on a locked screen. */
  computer: string;
  names: Map<string, string>;
  /** Turns this person's own message began, while they run. */
  mine: Map<string, Place>;
  /** Requests alerted for, with when each runs out. */
  asked: Map<string, Place & { turnId: string; ends: NodeJS.Timeout }>;
  /** The host says who sent what. One from before that has one person. */
  namesSenders: boolean;
}

/**
 * When an agent on another computer finishes or needs this person. Only for
 * turns they started, as in a workspace on this Mac, and only what the host
 * itself still sends them: it checks their access before every event.
 */
export class RemoteNotices {
  private readonly hosts = new Map<string, Host>();
  /** Such a question can wait for a day, so a new connection finds it again. */
  private readonly wentOn = new Set<string>();

  constructor(private readonly sink: RemoteNoticeSink, private readonly now: () => number = Date.now) {}

  sync(hostId: string, reader: RemoteNoticeReader, computer: string, snapshot: Pick<RemoteHostSnapshot, "workspaces" | "transcripts"> | null, requests: readonly RemoteHostPrompt[]): void {
    const host = this.hosts.get(hostId) ?? { computer, names: new Map(), mine: new Map(), asked: new Map(), namesSenders: false };
    host.computer = computer;
    this.hosts.set(hostId, host);
    if (snapshot) {
      host.names = new Map(snapshot.workspaces.map(row => [row.workspaceId, row.title?.trim() || computer]));
      for (const { workspaceId, chatId, entries } of snapshot.transcripts) {
        const ended = new Map(entries.flatMap(entry => entry.kind === "done" ? [[entry.turnId, entry] as const] : []));
        // One that ended while this Mac was away is news only when this Mac knew it ran.
        for (const [turnId, end] of ended) if (host.mine.has(turnId)) this.done(hostId, host, turnId, { workspaceId, chatId }, end);
        for (const entry of entries) if (entry.kind === "user" && entry.sender && !ended.has(entry.turnId)) this.sent(host, reader, entry.turnId, { workspaceId, chatId }, entry.sender);
      }
    }
    const waiting = new Set(requests.map(request => request.requestId));
    for (const id of host.asked.keys()) if (!waiting.has(id)) this.settle(hostId, host, id);
    for (const request of requests) this.ask(hostId, host, request);
  }

  event(hostId: string, reader: RemoteNoticeReader, event: RemoteHostEventView): void {
    const host = this.hosts.get(hostId);
    if (!host) return;
    if (event.kind === "message") {
      host.namesSenders = true;
      if (event.state === "running" && event.turnId) this.sent(host, reader, event.turnId, event, event.sender);
    } else if (event.kind === "permission" || event.kind === "question") this.ask(hostId, host, event);
    else if (event.kind === "done") this.done(hostId, host, event.turnId, event, event);
  }

  /** It no longer waits for this person, wherever it was answered. */
  answered(hostId: string, requestId: string): void {
    const host = this.hosts.get(hostId);
    if (host) this.settle(hostId, host, requestId);
  }

  /** An agent there wants to hand work on. That belongs to no turn that this Mac is told of. */
  handout({ askId, hostId, draft: { from: { workspaceId, chatId } }, until }: ComputerHandoutCard): void {
    const host = this.hosts.get(hostId);
    if (host) this.wait(hostId, host, { requestId: askId, turnId: askId, workspaceId, chatId, expiresAt: until }, "approval");
  }

  /** Agents there wait for this person's word whether they may go on. */
  goOn({ askId, hostId, workspaceId, chatId }: HandoutGoOn & { hostId: string }): void {
    const host = this.hosts.get(hostId);
    if (!host || this.wentOn.has(askId)) return;
    this.wentOn.add(askId);
    this.wait(hostId, host, { requestId: askId, turnId: askId, workspaceId, chatId, expiresAt: Infinity }, "approval");
  }

  /** Workspaces they can no longer see. Without a list, the whole host. */
  lost(hostId: string, workspaceIds?: readonly string[]): void {
    const host = this.hosts.get(hostId);
    if (!workspaceIds) {
      for (const { ends } of host?.asked.values() ?? []) clearTimeout(ends);
      this.hosts.delete(hostId);
      return this.sink.close(`remote:${hostId}:`);
    }
    const gone = new Set(workspaceIds);
    for (const [id, { workspaceId, ends }] of host?.asked ?? []) if (gone.has(workspaceId)) { clearTimeout(ends); host!.asked.delete(id); }
    for (const [turnId, { workspaceId }] of host?.mine ?? []) if (gone.has(workspaceId)) host!.mine.delete(turnId);
    for (const workspaceId of gone) {
      host?.names.delete(workspaceId);
      this.sink.close(`remote:${hostId}:${workspaceId}:`);
    }
  }

  running(hostId: string): boolean {
    const host = this.hosts.get(hostId);
    return !!host && [...host.mine.keys()].some(id => ![...host.asked.values()].some(ask => ask.turnId === id));
  }

  clear(): void {
    for (const hostId of [...this.hosts.keys()]) this.lost(hostId);
  }

  private sent(host: Host, reader: RemoteNoticeReader, turnId: string, { workspaceId, chatId }: Place, sender: { accountId: string | null; controllerId: string }): void {
    host.namesSenders = true;
    if (sender.accountId === null ? sender.controllerId !== reader.controllerId : sender.accountId !== reader.account) return;
    host.mine.set(turnId, { workspaceId, chatId });
    if (host.mine.size > MAX_TURNS) host.mine.delete(host.mine.keys().next().value!);
  }

  private ask(hostId: string, host: Host, request: RemoteHostPrompt): void {
    // The host asks only whoever sent the turn's message.
    if (this.wait(hostId, host, request, ALERTS[request.kind])) host.mine.set(request.turnId, { workspaceId: request.workspaceId, chatId: request.chatId });
  }

  private wait(hostId: string, host: Host, { requestId, workspaceId, chatId, turnId, expiresAt }: Pick<RemoteHostPrompt, "requestId" | "workspaceId" | "chatId" | "turnId" | "expiresAt">, kind: AgentNotificationKind): boolean {
    if (host.asked.has(requestId)) return false;
    const left = expiresAt - this.now();
    if (left <= 0) return false;
    const ends = setTimeout(() => this.settle(hostId, host, requestId), Math.min(left, 2 ** 31 - 1));
    ends.unref?.();
    host.asked.set(requestId, { workspaceId, chatId, turnId, ends });
    this.show(hostId, host, { workspaceId, chatId }, kind, requestId);
    return true;
  }

  private settle(hostId: string, host: Host, requestId: string): void {
    const asked = host.asked.get(requestId);
    if (!asked) return;
    clearTimeout(asked.ends);
    host.asked.delete(requestId);
    this.sink.close(remoteScopedId({ hostId, workspaceId: asked.workspaceId }, asked.chatId), requestId);
  }

  private done(hostId: string, host: Host, turnId: string, { workspaceId, chatId }: Place, { stopReason, interruption }: { stopReason: string; interruption?: string }): void {
    const own = host.mine.delete(turnId) || !host.namesSenders;
    for (const [id, asked] of host.asked) if (asked.turnId === turnId) this.settle(hostId, host, id);
    if (!own || stopReason === "cancelled") return;
    const kind = stopReason === "interrupted" && interruption ? "interrupted" : stopReason === "end_turn" ? "finished" : "failed";
    this.show(hostId, host, { workspaceId, chatId }, kind, turnId);
  }

  private show(hostId: string, host: Host, { workspaceId, chatId }: Place, kind: RemoteNotice["kind"], about: string): void {
    this.sink.show({ chatId: remoteScopedId({ hostId, workspaceId }, chatId), workspaceName: host.names.get(workspaceId) ?? host.computer, kind, about });
  }
}
