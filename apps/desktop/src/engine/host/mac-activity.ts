import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { remoteDecisionOption } from "@zeros/protocol/remote-agents";
import type { RemoteSender } from "@zeros/protocol/remote-authority";
import { cardKind } from "../local-orchestration/cards";
import type { LocalEnginePorts } from "../local-orchestration/engine-ports";
import { storedMessageChanged } from "../db/messages";
import type { LocalPendingCardRecord } from "../local-orchestration/types";
import type { HostAgentEvent, HostEnginePort } from "./adapter";
import { REMOTE_PROMPT_LIMITS } from "./operation-params";
import { permissionText } from "./permission-text";
import { questionResponse, questionTexts, shownQuestion } from "./remote-questions";
import type { HistoryProtection, RunningTurn } from "./stored-history-row";

type SharedChat = { native: string; workspaceId: string; chatId: string; folder: string };
type Live = SharedChat & {
  local: string; execution: string; operation: string; startedAt: number; turnId: string; fromMac: boolean; sender?: RemoteSender;
};
type Ask = Extract<HostAgentEvent, { kind: "permission" | "question" }>;
type Offer = { turn: Live; card: LocalPendingCardRecord; event: Ask };
export type MacActivityView = {
  turns: ReadonlyArray<Pick<Live, "chatId" | "workspaceId" | "turnId" | "startedAt" | "fromMac">>;
  asks: Ask[];
};

function sameCard(a: LocalPendingCardRecord, b: LocalPendingCardRecord) {
  return a.id === b.id && a.turnId === b.turnId && a.type === b.type && a.chatId === b.chatId && a.executionId === b.executionId &&
    a.permission === b.permission && a.question === b.question;
}

/** A wire id names one live incarnation. Neither provider ids nor a chat id
 * alone can authorize answering or stopping a subsequent turn. */
export class MacActivity {
  private turns = new Map<string, Live>();
  private offers = new Map<string, Offer>();

  constructor(private readonly ports: LocalEnginePorts, private readonly protection: HistoryProtection,
    private readonly shared: (local: string) => SharedChat | null,
    private readonly remote: (local: string, operation: string) => Pick<RunningTurn, "turnId" | "sender"> | undefined) {}

  view(): MacActivityView {
    const turns = new Map<string, Live>();
    for (const local of this.ports.activeChatIds()) {
      const { executionId, activeTurn } = this.ports.liveChat(local);
      const shared = activeTurn && executionId && this.shared(local);
      if (!shared || !activeTurn || !executionId) continue;
      const previous = this.turns.get(local);
      if (previous && previous.execution === executionId && previous.operation === activeTurn.turnId &&
          previous.startedAt === activeTurn.startedAt && previous.chatId === shared.chatId && previous.native === shared.native) {
        turns.set(local, previous);
      } else {
        const remote = this.remote(local, activeTurn.turnId);
        turns.set(local, { ...shared, local, execution: executionId, operation: activeTurn.turnId,
          startedAt: activeTurn.startedAt, turnId: remote?.turnId ?? randomUUID(), fromMac: !remote, sender: remote?.sender });
      }
    }
    const begun = [...turns.values()].filter(turn => this.turns.get(turn.local) !== turn);
    this.turns = turns;
    // Its prompt may have been read before the turn had this id.
    for (const { local, operation } of begun) storedMessageChanged(local, operation);
    const offers = new Map<string, Offer>();
    for (const card of this.ports.pendingCards()) {
      const turn = card.chatId && turns.get(card.chatId);
      if (!turn || card.turnId !== turn.operation || turn.execution !== card.executionId || !this.current(turn)) continue;
      const prior = [...this.offers.values()].find(item => item.turn === turn && sameCard(item.card, card));
      const event = prior?.event ?? this.project(turn, card);
      if (event) offers.set(event.providerRequestId, { turn, card, event });
    }
    this.offers = offers;
    return { turns: [...turns.values()], asks: [...offers.values()].map(item => item.event) };
  }

  private project(turn: Live, card: LocalPendingCardRecord): Ask | null {
    const base = { turnId: turn.turnId, providerRequestId: randomUUID() };
    const { permission, question } = card;
    this.protection.refresh();
    if (permission && !permission.autoResolution && cardKind(card) === "permission") {
      const title = permissionText(permission, { checkout: turn.folder, home: homedir() }, REMOTE_PROMPT_LIMITS.title);
      if (this.protection.scan(title) || this.protection.scan(JSON.stringify(permission))) return null;
      return { ...base, kind: "permission", title, deadline: card.expiresAt };
    }
    if (question?.blocking && cardKind(card) !== "external") {
      const shown = shownQuestion(question);
      if (typeof shown !== "string" && ![shown.prompt, ...questionTexts(question)].some(text => this.protection.scan(text)))
        return { ...base, kind: "question", ...shown, deadline: question.expiresAt };
    }
    return null;
  }

  private current(turn: Live) {
    const live = this.ports.liveChat(turn.local);
    const scope = this.shared(turn.local);
    return scope?.native === turn.native && scope.chatId === turn.chatId && scope.folder === turn.folder &&
      live.executionId === turn.execution && live.activeTurn?.turnId === turn.operation &&
      live.activeTurn.startedAt === turn.startedAt && !live.activeTurn.cancelled;
  }

  running(local: string): RunningTurn | undefined { return this.turns.get(local); }

  localFor(turnId: string) {
    for (const turn of this.turns.values()) if (turn.turnId === turnId && this.current(turn)) return turn.local;
    return null;
  }

  answer({ providerRequestId, kind, response }: Parameters<HostEnginePort["answer"]>[0]): boolean {
    const offered = this.offers.get(providerRequestId);
    if (!offered || offered.event.kind !== kind || !this.current(offered.turn) ||
        (offered.event.deadline ?? Infinity) <= Date.now() ||
        !this.ports.pendingCards().some(card => sameCard(card, offered.card))) return false;
    const { card } = offered;
    this.offers.delete(providerRequestId);
    if (card.permission && "decision" in response) {
      const optionId = remoteDecisionOption(card.permission.options, response.decision);
      return this.ports.answerPermission(card, optionId
        ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } });
    }
    return !!card.question && !("decision" in response) && this.ports.answerQuestion(card, questionResponse(card.question, response));
  }
}
