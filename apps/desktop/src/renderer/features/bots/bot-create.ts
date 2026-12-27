// Creating one Bot. When the answer is lost, the same request is asked again
// with the same key: the service then returns the Bot it already made, or
// makes it now. New Bot never sends another key until this one is settled.

import type { BotProfile } from "../../platform/cloud-bots";
import { ControlPlaneError } from "../team/control-plane";
import { outcomeUnknown } from "./bots-model";

export type BotCreation =
  | { kind: "created"; profile: BotProfile }
  /** The service said no, and no Bot was made. */
  | { kind: "refused"; error: unknown }
  /** New Bot closed before the answer was known. */
  | { kind: "stopped" };

export interface BotCreateDeps {
  /** The one request, always with the same key and body. */
  create: () => Promise<BotProfile>;
  /** The Bot this request made, read from the owner's list; null when it isn't there. */
  find: () => Promise<BotProfile | null>;
  onUnknown: () => void;
  signal: AbortSignal;
  /** An earlier ask went unanswered. */
  asked?: boolean;
}

const WAITS_MS = [1_000, 2_000, 4_000, 8_000];

export async function createOneBot({ create, find, onUnknown, signal, asked = false }: BotCreateDeps): Promise<BotCreation> {
  for (let attempt = 0; ; attempt++) {
    try {
      return { kind: "created", profile: await create() };
    } catch (error) {
      const busy = asked && error instanceof ControlPlaneError && error.status === 429;
      if (!busy && !outcomeUnknown(error)) {
        if (!asked) return { kind: "refused", error };
        // The service checks the model before the key, so this can be about now and not about the first ask.
        const found = await find().catch(() => undefined);
        if (found) return { kind: "created", profile: found };
        if (found === null) return { kind: "refused", error };
      }
      asked = true;
    }
    if (signal.aborted) return { kind: "stopped" };
    onUnknown();
    await pause(WAITS_MS[Math.min(attempt, WAITS_MS.length - 1)]!, signal);
    if (signal.aborted) return { kind: "stopped" };
  }
}

/** The next ask waits a little longer each time, and comes at once when the computer is online again. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener("online", done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    window.addEventListener("online", done);
    signal.addEventListener("abort", done);
  });
}
