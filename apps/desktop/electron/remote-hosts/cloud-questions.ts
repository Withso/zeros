import { createHash, randomUUID } from "node:crypto";
import { agentHandoverMessage, type AgentHandover } from "@zeros/protocol/agent-handover";
import {
  AGENT_HANDOVER_GO_ON_QUERY, AGENT_HANDOVER_SERVER_PATHS, AgentHandoverQuestionsReplySchema, type AgentGoOn, type AgentHandoverAnswer, type AgentHandoverAnswerRefusal, type AgentHandoverQuestion,
  type AgentHandoverQuestionsReply,
} from "@zeros/protocol/agent-handover-server";
import { handoutComputer, type HandoutCard, type HandoutElsewhere, type HandoutGoOn, type HandoutPressed } from "../../shared/agent-handout";
import { pause, type MachineRequest } from "./device-registration";

/** Whom an answer is signed as, and the computers that this app is paired with, by its own names for them. */
export interface CloudSeat {
  account: string;
  session: string;
  computers: readonly { hostId: string; name: string; labels: Readonly<Record<string, string>>; deviceKey: string }[];
}
export interface CloudQuestionsDeps {
  /** Null while no window has the feature on. */
  seat(): CloudSeat | null;
  request: MachineRequest;
  /** With the key of the pairing with the computer that the document names, and only while `still`. Null when it can't. */
  sign(handover: AgentHandover, said: Pick<AgentHandoverAnswer, "decision" | "challenge">, still: () => boolean): Promise<AgentHandoverAnswer | null>;
  /** What "Always allow" would keep for this work on the computer it is for, or null where the card doesn't offer it. */
  always(handover: AgentHandover): Promise<{ name: string; save(): Promise<void> } | null>;
  changed(): void;
  now?(): number;
  wait?(ms: number, signal: AbortSignal): Promise<void>;
}

const RETRY_MS: readonly number[] = [1_000, 3_000, 9_000, 30_000];
/** A pause that was short changed nothing that the stream could tell of. A computer that is back ends the wait sooner. After half an hour nothing from before it waits any more. */
const PAUSED_MS: readonly number[] = Array.from({ length: 6 }, () => 5 * 60_000);
const SEND_AGAIN_MS: readonly number[] = [1_000, 3_000];
/** A question waits this long at most for what its card can offer, and a yes for that to be kept. The computer may be away. */
const ALWAYS_MS = 3_000;
const soon = <T>(work: Promise<T>): Promise<T | null> => {
  let ends: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<null>(resolve => { ends = setTimeout(resolve, ALWAYS_MS, null); })]).catch(() => null).finally(() => clearTimeout(ends));
};
const NOTHING: AgentHandoverQuestionsReply = { questions: [], elsewhere: [] };

/** `key`: the document and the challenge together, so that nothing else can take this one's place. */
type Asked = Pick<AgentHandoverQuestion, "handover" | "challenge" | "refused" | "comesBack"> & {
  askId: string; key: string; until: number; ends: NodeJS.Timeout; sending: boolean; said?: AgentHandoverAnswer;
  /** The project that a yes can stand for from now on. Null: not offered. Undefined until that computer has answered. */
  always: string | null | undefined;
};

/**
 * What the person's computers ask them through Zeros about work that an agent in Cloud wants to hand over. Nothing of it is
 * taken on the server's word: a card shows the document that is signed, the window gets a number that is made here for exactly
 * that document and challenge, and only the pairing with the computer that the document names can sign it.
 */
export class CloudQuestions {
  /** By the handover's number, in the server's order. */
  private open = new Map<string, Asked>();
  private away: HandoutElsewhere[] = [];
  /** Chats that ask whether they may go on, by the question. */
  private goOn = new Map<string, AgentGoOn & { askId: string; sending: boolean }>();
  /** Answers that Zeros took, with the last read that began before it did: that one can still list the question. */
  private readonly answered = new Map<string, number>();
  private reads = 0;
  private reading?: Promise<void>;
  private again = false;
  private nap = new AbortController();
  /** Ends with the sign-in or the window: a reply for an earlier one is dropped. */
  private stop = new AbortController();
  private who = "";
  private keys = "";
  private told = false;
  /** Zeros had paused connections when it was last asked. */
  private inPause = false;

  constructor(private readonly deps: CloudQuestionsDeps) {}

  cards(): HandoutCard[] {
    const computers = this.deps.seat()?.computers ?? [];
    return [...this.open.values()].flatMap(({ askId, handover: { from: { chat, title, depth, mode }, to, text }, until, refused, always, comesBack }) => {
      // Another choice must not come under the pointer of somebody who is about to press.
      const there = always !== undefined && computers.find(row => row.hostId === handoutComputer({ to }));
      return there ? [{ askId, hostId: null, draft: { from: { workspaceId: chat.workspaceId, chatId: chat.chatId, title, depth, mode }, to, text }, computer: there.name,
        repository: to.kind === "chat" ? null : there.labels[to.projectId] ?? to.projectId, until, ...(refused && { refused }), ...(always && { always }), ...(comesBack && { goesOn: "cloud" }) }] : [];
    });
  }
  elsewhere(): readonly HandoutElsewhere[] { return this.away; }
  goesOn(): HandoutGoOn[] { return this.deps.seat() ? [...this.goOn.values()].map(({ askId, workspaceId, chatId, times }) => ({ askId, workspaceId, chatId, times })) : []; }
  has(askId: string): boolean { return [...this.cards(), ...this.goesOn()].some(card => card.askId === askId); }

  /** The app's stream to Zeros said that what waits has changed, or it opened (again): Zeros then says at once if something waits. */
  heard(opened: boolean): void {
    if (!opened) this.told = true;
    if (!opened || this.open.size || this.away.length || this.goOn.size) void this.refresh();
  }

  /** The window, the sign-in or the paired computers may have changed. */
  seated(): void {
    const seat = this.deps.seat(), who = seat ? `${seat.account}:${seat.session}` : "", keys = seat ? seat.computers.map(({ deviceKey }) => deviceKey).join() : "";
    if (who === this.who && keys === this.keys) return;
    if (who !== this.who) this.clear();
    this.who = who;
    this.keys = keys;
    if (this.told) void this.refresh();
  }

  /** Zeros has just listed this device for a computer: what waited there for another device can be answered here now. */
  listed(): void { if (this.told) void this.refresh(); }

  /** A computer is connected again. After a pause for everyone that comes long before the next read would. */
  computerBack(): void { if (this.inPause) void this.refresh(); }

  /** What the person pressed on the card. `always`: and for this project from now on. */
  async press(askId: string, yes: boolean, always = false): Promise<HandoutPressed> {
    const asked = [...this.open.values()].find(row => row.askId === askId), { signal } = this.stop;
    if (!this.has(askId)) return "over";
    if (!asked) return this.sayGoOn(askId, yes, signal);
    if (asked.sending) return "taken";
    const { handover, challenge } = asked, { handoverId } = handover, decision = yes ? "yes" as const : "no" as const;
    const still = () => !signal.aborted && this.open.get(handoverId) === asked && this.now() < asked.until;
    asked.sending = true;
    try {
      // Before the work: the next piece may follow at once. If it can't be kept, that computer asks again.
      if (yes && always && asked.always) await soon(this.deps.always(handover).then(async found => { if (found && found.name === asked.always && still()) await found.save(); }));
      // The one that was sent before without an answer from Zeros may have arrived: signed anew it would come second.
      const answer = asked.said?.decision === decision ? asked.said : await this.deps.sign(handover, { decision, challenge }, still).catch(() => null);
      if (!still()) { this.drop(asked); return "over"; }
      if (!answer) return "again";
      asked.said = answer;
      return await this.send(asked, answer, signal);
    } finally { asked.sending = false; }
  }

  private async sayGoOn(askId: string, yes: boolean, signal: AbortSignal): Promise<HandoutPressed> {
    const [key, asked] = [...this.goOn].find(([, row]) => row.askId === askId)!, { workspaceId, chatId, since } = asked;
    if (asked.sending) return "taken";
    asked.sending = true;
    try {
      const reply = await this.deps.request("POST", AGENT_HANDOVER_SERVER_PATHS.goOn, { workspaceId, chatId, since, yes }).catch(() => null);
      if (signal.aborted) return "over";
      if (paused(reply)) { this.accept(NOTHING); void this.refresh(); return "paused"; }
      if (!reply || ![204, 400, 403, 404].includes(reply.status)) { void this.refresh(); return "again"; }
      this.answered.set(key, this.reads);
      if (this.goOn.delete(key)) this.deps.changed();
      return reply.status === 204 ? "taken" : "over";
    } finally { asked.sending = false; }
  }

  private async send(asked: Asked, answer: AgentHandoverAnswer, signal: AbortSignal): Promise<HandoutPressed> {
    let lost = false;
    for (const wait of [0, ...SEND_AGAIN_MS]) {
      if (wait) await (this.deps.wait ?? pause)(wait, signal);
      if (signal.aborted) return "over";
      const reply = await this.deps.request("POST", AGENT_HANDOVER_SERVER_PATHS.answer, { handoverId: asked.handover.handoverId, answer }).catch(() => null);
      if (signal.aborted) return "over";
      if (reply?.status === 204) {
        this.answered.set(asked.key, this.reads);
        this.drop(asked);
        return "taken";
      }
      if (paused(reply)) {
        this.accept(NOTHING);
        void this.refresh();
        return "paused";
      }
      if (reply?.code === "machine_clock_wrong") return this.refuse(asked, "time");
      if (reply?.code === "approver_proof_invalid") return this.refuse(asked, "app");
      if (reply && [400, 403, 404, 409].includes(reply.status)) {
        this.drop(asked);
        // After a lost reply this can be the end that their own answer made.
        return lost ? "taken" : "over";
      }
      lost = true;
    }
    void this.refresh();
    return this.open.get(asked.handover.handoverId) === asked ? "again" : "taken";
  }

  /** One read at a time, and one more when something changed meanwhile. */
  private refresh(): Promise<void> {
    this.again = true;
    this.nap.abort();
    if (this.reading || !this.deps.seat()) return this.reading ?? Promise.resolve();
    const reading: Promise<void> = this.read(this.stop.signal).finally(() => { if (this.reading === reading) this.reading = undefined; });
    return this.reading = reading;
  }
  private async read(signal: AbortSignal): Promise<void> {
    let waits = RETRY_MS, tried = 0;
    while (this.again && !signal.aborted) {
      this.again = false;
      const number = ++this.reads, asked = this.deps.request("POST", `${AGENT_HANDOVER_SERVER_PATHS.questions}?${AGENT_HANDOVER_GO_ON_QUERY}`, { deviceKeys: this.keys ? this.keys.split(",") : [] });
      const reply = await asked.catch(() => null), listed = reply?.status === 200 ? AgentHandoverQuestionsReplySchema.safeParse(reply.data).data : undefined;
      if (signal.aborted) return;
      if (listed) { this.inPause = false; this.accept(listed, number); tried = 0; continue; }
      const now = paused(reply) ? PAUSED_MS : RETRY_MS;
      if (now === PAUSED_MS) this.inPause = true;
      if (now !== waits) tried = 0;
      waits = now;
      // An older server, or the role is gone.
      if (waits === PAUSED_MS || [403, 404].includes(reply?.status ?? 0)) this.accept(NOTHING);
      const wait = reply && [403, 404].includes(reply.status) ? undefined : waits[tried++];
      if (wait === undefined || this.again) continue;
      this.nap = new AbortController();
      await (this.deps.wait ?? pause)(wait, AbortSignal.any([signal, this.nap.signal]));
      this.again = true;
    }
  }

  private accept({ questions, goOn = [], elsewhere }: AgentHandoverQuestionsReply, number = 0): void {
    const account = this.deps.seat()?.account, before = this.shown(), open = new Map<string, Asked>(), listed = new Set<string>();
    for (const { handover, challenge, leftMs, refused, comesBack } of questions) {
      const { handoverId } = handover, key = `${createHash("sha256").update(agentHandoverMessage(handover)).digest("base64url")}.${challenge}`, held = this.open.get(handoverId);
      listed.add(key);
      if (handover.from.chat.at !== "cloud" || handover.startedBy.accountId !== account || open.has(handoverId) || (this.answered.get(key) ?? 0) >= number) continue;
      const same = held?.key === key && (!refused || held.sending || refused === held.refused);
      open.set(handoverId, same ? held : this.asked({ handover, challenge, refused, comesBack, key, until: this.now() + leftMs, always: held?.key === key ? held.always : undefined }));
    }
    const chats: typeof this.goOn = new Map();
    for (const chat of goOn) {
      const key = `${chat.workspaceId}/${chat.chatId}/${chat.since}`;
      listed.add(key);
      if ((this.answered.get(key) ?? 0) < number) chats.set(key, this.goOn.get(key) ?? { ...chat, askId: randomUUID(), sending: false });
    }
    for (const [handoverId, asked] of this.open) if (open.get(handoverId) !== asked) clearTimeout(asked.ends);
    for (const [key, last] of this.answered) if (last < number && !listed.has(key)) this.answered.delete(key);
    this.open = open;
    this.away = [...elsewhere];
    this.goOn = chats;
    if (this.shown() !== before) this.deps.changed();
  }
  private shown(): string { return JSON.stringify([[...this.open.values()].map(({ askId }) => askId), this.away, [...this.goOn.keys()]]); }

  private asked(question: Pick<Asked, "handover" | "challenge" | "refused" | "comesBack" | "key" | "until" | "always">): Asked {
    const asked: Asked = { ...question, askId: randomUUID(), sending: false, ends: setTimeout(() => this.drop(asked), question.until - this.now()) };
    asked.ends.unref?.();
    if (asked.always === undefined) void soon(this.deps.always(asked.handover)).then(found => {
      asked.always = found?.name ?? null;
      if (this.open.get(asked.handover.handoverId) === asked) this.deps.changed();
    });
    return asked;
  }
  /** Zeros itself didn't take it, for the same reason as that computer would have. */
  private refuse(asked: Asked, refused: AgentHandoverAnswerRefusal): HandoutPressed {
    const { handover, challenge, comesBack, key, until, always } = asked;
    if (this.open.get(handover.handoverId) !== asked) return "over";
    clearTimeout(asked.ends);
    this.open.set(handover.handoverId, this.asked({ handover, challenge, comesBack, key, until, refused, always }));
    this.deps.changed();
    return "taken";
  }
  private drop(asked: Asked): void {
    clearTimeout(asked.ends);
    if (this.open.get(asked.handover.handoverId) !== asked) return;
    this.open.delete(asked.handover.handoverId);
    this.deps.changed();
  }
  private clear(): void {
    this.stop.abort();
    this.stop = new AbortController();
    this.reading = undefined;
    this.again = false;
    this.inPause = false;
    this.answered.clear();
    this.accept(NOTHING);
  }
  private now(): number { return (this.deps.now ?? Date.now)(); }
}

const paused = (reply: Awaited<ReturnType<MachineRequest>> | null) => reply?.status === 503 && reply.code === "remote-access-paused";
