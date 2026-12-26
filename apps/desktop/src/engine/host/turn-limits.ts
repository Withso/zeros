import { totalmem } from "node:os";

export interface TurnLimits { running: number; open: number }
/** `who`: a person, or an app on a host that knows none. `waits`: for a person's answer, so it needs nothing but its memory. */
export interface OpenTurn { who: string; waits: boolean }

/**
 * One running agent for each GB of this computer's memory: neither Local nor Cloud has a limit, and memory is what they
 * would fill here. `allowed`: what a container may use of it, where `totalmem` says what the whole machine has. 0: no limit.
 */
export function hostTurnLimits(memory = totalmem(), allowed = process.constrainedMemory?.() ?? 0): TurnLimits {
  const running = Math.min(64, Math.max(8, Math.round(Math.min(memory, allowed || memory) / 2 ** 30)));
  return { running, open: 2 * running };
}

/** Whether one more turn may start. Whoever has nothing running gets one, so that nobody's agents keep all others waiting. */
export function hasRoom(turns: readonly OpenTurn[], who: string, limits: TurnLimits): boolean {
  const running = turns.filter(turn => !turn.waits);
  return turns.length < limits.open && (running.length < limits.running || !running.some(turn => turn.who === who));
}
