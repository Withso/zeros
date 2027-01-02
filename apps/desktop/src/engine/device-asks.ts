import type { BackgroundTasksUpdate } from "@zeros/protocol/agent-events";
import { localModeForLevel, localModeLevel } from "@zeros/protocol/local-orchestration";
import type { AgentEachStepCapabilityPort } from "./agents/types";
import { getChat, updateChatPermissionMode } from "./db/chats";
import { localModeForAuto, postureOf } from "./local-orchestration/service";
import { chatModeOf } from "./local-orchestration/spawn-settings";

export interface SessionPermissions {
  modeId: string | null;
  /** Only for agents that keep it apart from their mode. */
  permissionPosture?: string;
}

/** What the engine lends. Each call goes to the running session. */
export interface DeviceAsksHost {
  permissions(executionId: string): SessionPermissions;
  /** An accepted turn is still going on. */
  working(executionId: string): boolean;
  setMode(agentId: string, executionId: string, modeId: string): Promise<unknown>;
  setPosture(agentId: string, executionId: string, posture: string): Promise<unknown>;
  eachStep(agentId: string, executionId: string): AgentEachStepCapabilityPort | undefined;
  wouldEndBackground(agentId: string, executionId: string, modeId: string): boolean;
  /** Tells the windows which mode the chat is in. The session stays as it is. */
  show(agentId: string, executionId: string, modeId: string): void;
  chatsChanged(chatIds: string[]): void;
}

interface Note {
  agentId: string;
  chatId: string;
  /** The newest turn that asks. */
  turnId: string;
  /** What the session ran in before, and what the chat had saved then. */
  before: SessionPermissions;
  saved: string;
  over: boolean;
  /** The agent has run since that turn, which is how it goes on with what it left. */
  ran: boolean;
}

const ASKING = ["plan", "ask"];
const asks = (agentId: string, { modeId, permissionPosture }: SessionPermissions) =>
  ASKING.includes(localModeLevel(agentId, modeId) ?? "") && permissionPosture !== "bypass";
const isPlan = (agentId: string, modeId: string | null) => localModeLevel(agentId, modeId) === "plan";

function savedMode(chatId: string): string {
  const chat = getChat(chatId);
  return JSON.stringify([chat?.lastModeId, chat?.permissionMode]);
}

/** Chats that ask before each step because a device that may not act freely wrote there. The session is switched for that
 * turn and goes back once nothing of it is left. When that can't be known it stays as it is: asking is the safe side. */
export class DeviceAsks {
  private readonly notes = new Map<string, Note>();
  /** One step at a time for each session. */
  private readonly steps = new Map<string, Promise<void>>();
  /** Chats whose last written message came from such a device. It lives with the engine. */
  private readonly wrote = new Set<string>();

  constructor(private readonly host: DeviceAsksHost) {}

  get size(): number { return this.notes.size; }

  has(executionId: string): boolean { return this.notes.has(executionId); }

  chatAsks(chatId: string): boolean { return [...this.notes.values()].some((note) => note.chatId === chatId); }

  /** Whether a turn that no person wrote has to ask in this chat. */
  lastWrote(chatId: string): boolean { return this.wrote.has(chatId); }

  /** A message was taken. `device`: from one that may not act freely, or from a chat that asks because of one. */
  written(chatId: string, device: boolean): void {
    if (device) this.wrote.add(chatId);
    else this.wrote.delete(chatId);
  }

  /** Switches the session before the message goes out. `waits`: that would end what runs there in the background. */
  begin(to: { agentId: string; chatId: string; executionId: string; turnId: string }): Promise<"asks" | "busy" | "waits" | "failed"> {
    const { agentId, chatId, executionId, turnId } = to;
    return this.inTurn(executionId, async () => {
      if (this.host.working(executionId)) return "busy";
      const live = this.host.permissions(executionId), known = this.notes.get(executionId);
      // Otherwise a person gave the chat more meanwhile, in a way that isn't a mode: it starts again from there.
      if (known && asks(agentId, live)) {
        Object.assign(known, { turnId, over: false, ran: false });
        if (live.modeId) this.host.show(agentId, executionId, live.modeId);
        return "asks";
      }
      const modeId = asks(agentId, { modeId: live.modeId }) ? live.modeId : localModeForLevel(agentId, "ask");
      if (!modeId) return "failed";
      if (this.host.wouldEndBackground(agentId, executionId, modeId)) return "waits";
      const note: Note = { agentId, chatId, turnId, before: live, saved: savedMode(chatId), over: false, ran: false };
      const mine = () => this.notes.get(executionId) === note;
      this.notes.set(executionId, note);
      try {
        await this.host.eachStep(agentId, executionId)?.begin({ sessionId: executionId });
        if (mine() && live.modeId !== modeId) await this.host.setMode(agentId, executionId, modeId);
        if (mine() && live.permissionPosture === "bypass") await this.host.setPosture(agentId, executionId, "ask");
      } catch (error) {
        console.warn("[agents] a chat could not be set to ask before each step", error);
      }
      return this.holds(executionId, turnId) ? "asks" : "failed";
    });
  }

  /** Read right before the message goes out. Nothing else says that it will ask. */
  holds(executionId: string, turnId: string): boolean {
    const note = this.notes.get(executionId), live = this.host.permissions(executionId);
    return !!note && note.turnId === turnId && !note.over && asks(note.agentId, live);
  }

  /** The turn ended, or never began. */
  turnOver(executionId: string, turnId: string): void {
    const note = this.notes.get(executionId);
    if (note?.turnId !== turnId) return;
    note.over = true;
    this.look(executionId);
  }

  /** Background work alone ending says nothing: the agent goes on with its result right after. */
  reported(executionId: string, { activity }: Pick<BackgroundTasksUpdate, "activity">): void {
    const note = this.notes.get(executionId);
    if (!note?.over) return;
    if (activity && activity.state !== "idle") note.ran = true;
    // The adapter settles its own account of the run after it has told us.
    else if (!activity || note.ran) setImmediate(() => this.look(executionId));
  }

  /** Goes back if nothing of the turn is left. */
  look(executionId: string): void {
    if (!this.notes.get(executionId)?.over) return;
    void this.inTurn(executionId, async () => {
      const note = this.notes.get(executionId);
      if (!note?.over || this.host.working(executionId)) return;
      const left = this.left(executionId, note), own = this.own(executionId, note).modeId;
      note.ran = left.running;
      if (!left.running && left.work === "none") await this.goBack(executionId, note);
      else if (own) this.host.show(note.agentId, executionId, own);
    }).catch((error: unknown) => console.warn("[agents] a chat still asks before each step", error));
  }

  /** Before a message that doesn't have to ask. `now`: the person said so, whatever is left. */
  release(executionId: string, now = false): Promise<"free" | "waits"> {
    return this.inTurn(executionId, async () => {
      const note = this.notes.get(executionId);
      if (!note || this.host.working(executionId)) return "free";
      const own = this.own(executionId, note).modeId, left = this.left(executionId, note);
      if (!now && (left.running || left.work === "agent" || !!own && this.host.wouldEndBackground(note.agentId, executionId, own))) return "waits";
      await this.goBack(executionId, note);
      return "free";
    });
  }

  /** Only a person's own pick changes the mode of a chat that asks. Anything else hears the one that's there. */
  change(executionId: string, modeId: string, picked: boolean, apply: () => Promise<string>): Promise<string> {
    if (!this.notes.has(executionId)) return apply();
    return this.inTurn(executionId, async () => {
      const note = this.notes.get(executionId);
      const shown = this.shown(executionId) ?? this.host.permissions(executionId).modeId;
      if (note && !picked && shown) return shown;
      const ask = note && localModeForLevel(note.agentId, "ask");
      if (note && ask && !note.over && isPlan(note.agentId, note.before.modeId) && !isPlan(note.agentId, modeId)) {
        // A window leaves Plan with a pick when somebody there approves the plan. The turn goes on with it, and goes on asking.
        note.before = { ...note.before, modeId };
        if (shown !== ask) await this.host.setMode(note.agentId, executionId, ask);
        return this.host.permissions(executionId).modeId ?? ask;
      }
      const applied = await apply();
      if (note && this.notes.get(executionId) === note) this.end(executionId, note);
      return applied;
    });
  }

  /** The chat's own mode, once only the rest of a turn still asks: its next message runs in that. Undefined: the live one. */
  shown(executionId: string): string | undefined {
    const note = this.notes.get(executionId);
    return note?.over ? this.own(executionId, note).modeId ?? undefined : undefined;
  }

  forget(executionId: string): void { this.notes.delete(executionId); }

  private left(executionId: string, note: Note) {
    return this.host.eachStep(note.agentId, executionId)?.since?.({ sessionId: executionId }) ?? { running: false, work: "none" as const };
  }

  private own(executionId: string, { agentId, chatId, before, saved }: Note): SessionPermissions & { leftPlan?: true } {
    const chat = getChat(chatId);
    if (chat && savedMode(chatId) !== saved) {
      const { modeId, level } = chatModeOf(chat);
      return { modeId, permissionPosture: level === "full" ? "bypass" : level === "plan" ? before.permissionPosture : "ask" };
    }
    if (!isPlan(agentId, before.modeId) || isPlan(agentId, this.host.permissions(executionId).modeId)) return before;
    // A plan that was approved meanwhile leaves Plan, as an approval at this computer does.
    return { ...before, modeId: chat?.prePlanModeId ?? localModeForAuto(agentId) ?? localModeForLevel(agentId, "auto"), leftPlan: true };
  }

  private async goBack(executionId: string, note: Note): Promise<void> {
    const { agentId, chatId } = note, live = this.host.permissions(executionId), own = this.own(executionId, note);
    const mine = () => this.notes.get(executionId) === note;
    if (own.modeId && own.modeId !== live.modeId) await this.host.setMode(agentId, executionId, own.modeId);
    if (mine() && live.permissionPosture && own.permissionPosture && own.permissionPosture !== live.permissionPosture) {
      await this.host.setPosture(agentId, executionId, own.permissionPosture);
    }
    if (!mine()) return;
    this.end(executionId, note);
    if (own.leftPlan && own.modeId) {
      updateChatPermissionMode(chatId, { lastModeId: own.modeId, prePlanModeId: null,
        permissionMode: own.permissionPosture === "bypass" ? "danger" : postureOf(agentId, own.modeId) });
      this.host.chatsChanged([chatId]);
    }
    if (own.modeId) this.host.show(agentId, executionId, own.modeId);
  }

  private end(executionId: string, { agentId }: Note): void {
    this.notes.delete(executionId);
    this.host.eachStep(agentId, executionId)?.end({ sessionId: executionId });
  }

  private async inTurn<T>(executionId: string, step: () => Promise<T>): Promise<T> {
    const before = this.steps.get(executionId);
    let over!: () => void;
    const mine = new Promise<void>(resolve => { over = resolve; });
    this.steps.set(executionId, mine);
    try {
      if (before) await before;
      return await step();
    } finally {
      if (this.steps.get(executionId) === mine) this.steps.delete(executionId);
      over();
    }
  }
}
