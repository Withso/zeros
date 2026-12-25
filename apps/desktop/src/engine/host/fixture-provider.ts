/**
 * The offline agent the gate 1 host proof runs instead of a real provider. It
 * is deterministic, keeps no state outside this object, and never reads the
 * network, HOME or any provider configuration. Host-only: the desktop's
 * provider list never registers it.
 */

export type FixtureStep =
  | { kind: "text"; text: string }
  /** `needs` names the capability the permission asks for, carried explicitly and never read from the title. */
  | { kind: "permission"; title: string; needs?: "edit" }
  | { kind: "question"; prompt: string }
  /** The one controlled write: a tracked file in the workspace, only after the
   * turn's last permission was allowed. The host decides whether it happens. */
  | { kind: "edit"; path: string; content: string };

export type FixtureEvent =
  | { kind: "text"; sessionId: string; turnId: string; text: string }
  | { kind: "permission"; sessionId: string; turnId: string; requestId: string; title: string; needs?: "edit" }
  | { kind: "question"; sessionId: string; turnId: string; requestId: string; prompt: string }
  | { kind: "edit"; sessionId: string; turnId: string; requestId: string; path: string; content: string }
  | { kind: "done"; sessionId: string; turnId: string; stopReason: "end_turn" | "cancelled" };

export type FixtureAnswer = { decision: "allow" | "deny" } | { optionId: string } | { text: string } | { answers: readonly object[] } | { unanswerable: true };

export const DEFAULT_FIXTURE_SCRIPT: readonly FixtureStep[] = Object.freeze([
  { kind: "text", text: "Looking at the workspace." },
  { kind: "permission", title: "Edit README.md" },
  { kind: "question", prompt: "Which heading?" },
  { kind: "text", text: "Done." },
]);

/** The gate 2 proof: the permission names the edit, and an allowed edit writes one tracked fixture file. */
export const FIXTURE_EDIT_PATH = "README.md";
export const FIXTURE_EDIT_CONTENT = "Edited by the Zeros fixture agent.\n";
export const EDIT_FIXTURE_SCRIPT: readonly FixtureStep[] = Object.freeze([
  { kind: "text", text: "Looking at the workspace." },
  { kind: "permission", title: `Edit ${FIXTURE_EDIT_PATH}`, needs: "edit" },
  { kind: "edit", path: FIXTURE_EDIT_PATH, content: FIXTURE_EDIT_CONTENT },
  { kind: "text", text: "Done." },
]);

type Turn = {
  sessionId: string;
  turnId: string;
  step: number;
  waiting?: { requestId: string; kind: "permission" | "question" | "edit" };
  /** The last permission's decision; an edit step runs only after an allow. */
  allowed: boolean;
  finished: boolean;
};

export class FixtureProviderError extends Error {
  readonly code = "FIXTURE_PROVIDER";
}

export class FixtureProvider {
  /** Times a turn was started; a retried operation must never raise it. */
  invocations = 0;
  /** Every answer the provider received, exactly as delivered. */
  readonly received: Array<{ turnId: string; kind: "permission" | "question"; answer: FixtureAnswer }> = [];
  private readonly turns = new Map<string, Turn>();
  private requests = 0;

  constructor(
    private readonly emit: (event: FixtureEvent) => void,
    private readonly script: readonly FixtureStep[] = DEFAULT_FIXTURE_SCRIPT,
  ) {}

  /** One turn per session at a time, as real providers behave. */
  start(input: { sessionId: string; turnId: string; prompt: string }): void {
    const running = this.turns.get(input.sessionId);
    if (running && !running.finished) throw new FixtureProviderError("A turn is already running in this session.");
    this.invocations += 1;
    const turn: Turn = { sessionId: input.sessionId, turnId: input.turnId, step: 0, allowed: false, finished: false };
    this.turns.set(input.sessionId, turn);
    this.advance(turn);
  }

  answer(requestId: string, kind: "permission" | "question", answer: FixtureAnswer): boolean {
    for (const turn of this.turns.values()) {
      if (turn.finished || turn.waiting?.requestId !== requestId) continue;
      if (turn.waiting.kind !== kind || ("decision" in answer) !== (kind === "permission")) return false;
      turn.waiting = undefined;
      if ("decision" in answer) turn.allowed = answer.decision === "allow";
      this.received.push({ turnId: turn.turnId, kind, answer });
      this.emit({
        kind: "text", sessionId: turn.sessionId, turnId: turn.turnId,
        text: "decision" in answer ? `Permission ${answer.decision === "allow" ? "allowed" : "denied"}.` : `Answer: ${"text" in answer ? answer.text : "answers" in answer ? "chosen" : "none"}`,
      });
      turn.step += 1;
      this.advance(turn);
      return true;
    }
    return false;
  }

  /**
   * The host never offered this permission because its owner lacks the
   * capability it needs: it counts as denied, and the edit it guards is
   * skipped, without either being reported as agent text.
   */
  refuseForCapability(requestId: string): boolean {
    for (const turn of this.turns.values()) {
      if (turn.finished || turn.waiting?.requestId !== requestId || turn.waiting.kind !== "permission") continue;
      turn.waiting = undefined;
      turn.allowed = false;
      turn.step += 1;
      if (this.script[turn.step]?.kind === "edit") turn.step += 1;
      this.advance(turn);
      return true;
    }
    return false;
  }

  /** The host finished (or refused) the edit the turn asked for. */
  completeEdit(requestId: string, outcome: "written" | "refused" | "uncertain"): boolean {
    for (const turn of this.turns.values()) {
      if (turn.finished || turn.waiting?.requestId !== requestId || turn.waiting.kind !== "edit") continue;
      turn.waiting = undefined;
      const step = this.script[turn.step] as Extract<FixtureStep, { kind: "edit" }>;
      this.emit({
        kind: "text", sessionId: turn.sessionId, turnId: turn.turnId,
        text: outcome === "written" ? `Edited ${step.path}.`
          : outcome === "uncertain" ? `The host could not confirm whether ${step.path} was edited.`
          : `The host did not allow editing ${step.path}.`,
      });
      turn.step += 1;
      this.advance(turn);
      return true;
    }
    return false;
  }

  /** Cancels only the named turn: a late Stop never ends a newer turn in the same session. */
  cancel(sessionId: string, turnId: string): boolean {
    const turn = this.turns.get(sessionId);
    if (!turn || turn.finished || turn.turnId !== turnId) return false;
    turn.finished = true;
    turn.waiting = undefined;
    this.emit({ kind: "done", sessionId, turnId: turn.turnId, stopReason: "cancelled" });
    return true;
  }

  running(sessionId: string): boolean {
    const turn = this.turns.get(sessionId);
    return Boolean(turn && !turn.finished);
  }

  private advance(turn: Turn): void {
    while (turn.step < this.script.length) {
      const step = this.script[turn.step];
      if (step.kind === "text") {
        this.emit({ kind: "text", sessionId: turn.sessionId, turnId: turn.turnId, text: step.text });
        turn.step += 1;
        continue;
      }
      if (step.kind === "edit" && !turn.allowed) {
        this.emit({ kind: "text", sessionId: turn.sessionId, turnId: turn.turnId, text: `Skipped editing ${step.path}.` });
        turn.step += 1;
        continue;
      }
      this.requests += 1;
      const requestId = `fixture-request-${this.requests}`;
      turn.waiting = { requestId, kind: step.kind };
      if (step.kind === "edit") {
        this.emit({ kind: "edit", sessionId: turn.sessionId, turnId: turn.turnId, requestId, path: step.path, content: step.content });
        return;
      }
      this.emit(step.kind === "permission"
        ? { kind: "permission", sessionId: turn.sessionId, turnId: turn.turnId, requestId, title: step.title, ...(step.needs ? { needs: step.needs } : {}) }
        : { kind: "question", sessionId: turn.sessionId, turnId: turn.turnId, requestId, prompt: step.prompt });
      return;
    }
    turn.finished = true;
    this.emit({ kind: "done", sessionId: turn.sessionId, turnId: turn.turnId, stopReason: "end_turn" });
  }
}
