import type { HandoutStanding } from "../../../shared/agent-handout";

/** What became of work that agents elsewhere handed to this host, by its number. Whoever calls checks first who may ask. */
export interface HandedWork {
  standing(handoverId: string): HandoutStanding | null;
  /** Hears the number of work whose standing changed, and nothing else of it. */
  watch(changed: (handoverId: string) => void): () => void;
}

/** Answers once the state is no longer `known`, or after `waitMs`. */
export function standingOnce(work: HandedWork, handoverId: string, known: string | null, waitMs: number): Promise<HandoutStanding | null> {
  return new Promise(resolve => {
    const end = () => { stop(); clearTimeout(timer); resolve(work.standing(handoverId)); };
    const stop = work.watch(id => { if (id === handoverId && work.standing(id)?.state !== known) end(); }), timer = setTimeout(end, waitMs);
    timer.unref?.();
    if (!waitMs || work.standing(handoverId)?.state !== known) end();
  });
}
