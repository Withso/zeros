import { createHash } from "node:crypto";
import { AGENT_HANDOVER_REFUSALS } from "@zeros/protocol/agent-handover";
import type { LocalErrorCode } from "@zeros/protocol/local-orchestration";
import { WORKSPACE_CHAIN_LIMITS } from "@zeros/protocol/workspace-tools";
import type { HandoverSent } from "../../../shared/agent-handover";

/** What holds for work that an agent hands on, wherever it runs, and what the agent hears. */
export interface HandedOverFailure { code: LocalErrorCode; message: string; retryable?: boolean }
type Begun = Extract<HandoverSent, { chatId: string }>;

const HOUR_MS = 60 * 60_000, PER_HOUR = 300;
/** Useless rounds take seconds and honest work takes minutes, so the time that has passed allows more. */
const allowed = (minutes: number) => Math.min(500, 20 + minutes);
const times = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const within = (minutes: number) => minutes ? `in ${times(minutes, "minute")}` : "within a minute";
const unavailable = (message: string): HandedOverFailure => ({ code: "UNAVAILABLE", message });

/** For a new chat that an agent of this one would make. */
export const tooDeep = (depth: number) => depth < WORKSPACE_CHAIN_LIMITS.depth ? null
  : unavailable("Zeros didn't make this chat: agents may make chats three below the one where a person wrote, and this chat is the third. " +
    "Do the work here, or say what is open and end your turn.");

const minutesSince = (personAt: number, now: number) => Math.max(0, Math.floor((now - personAt) / 60_000));
/** How often agents have handed work on since a person wrote. */
export const roundsSince = (count: number, personAt: number, now: number) => `${times(count, "time")} ${within(minutesSince(personAt, now))}`;
/** The same, once it is too often for that time. */
export const roundsPast = (count: number, personAt: number, now: number) => count + 1 <= allowed(minutesSince(personAt, now)) ? null : roundsSince(count, personAt, now);
/** For the next message of an agent, after `count` without a person. */
export function tooManyRounds(count: number, personAt: number, now: number): HandedOverFailure | null {
  const passed = roundsPast(count, personAt, now);
  return passed ? unavailable(`Zeros stopped this message: agents have handed work on ${passed} without a person. Say what is open and end your turn. It goes on when the person writes.`) : null;
}

/** For the next message from this computer. `sent`: when each of the last hour went out, the oldest first. */
export function tooManyAnHour(sent: readonly number[], now: number): HandedOverFailure | null {
  return sent.length < PER_HOUR ? null : unavailable(`Zeros stopped this message: agents on this computer have sent ${PER_HOUR} messages within an hour. ` +
    `Say what is open and end your turn. The next one can go out in ${times(Math.ceil((sent[0]! + HOUR_MS - now) / 60_000), "minute")}.`);
}
export const withinTheHour = (now: number) => (at: number) => at > now - HOUR_MS;

/** One number for one request of one chat, so that asking again never begins it twice. */
export function handoverId(chatId: string, requestId: string): string {
  const hex = createHash("sha256").update(JSON.stringify(["agent-handover", chatId, requestId])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The person said no. */
export const notAgreed = (computer: string) => unavailable(`The user didn't agree to this work on ${computer}. Do it here, or say what is open and end your turn.`);

/** Why it didn't begin there. Null: it did. `computer`: its name, once it is known. */
export function notBegun(sent: Exclude<HandoverSent, Begun | { state: "ask" }> | { state: "ask" } | { state: Begun["state"] }, computer: string): HandedOverFailure | null {
  switch (sent.state) {
    case "ask": return { code: "STALE", message: `${computer} asks again. Send this work once more under a new requestId.`, retryable: true };
    case "refused": return { code: sent.reason === "busy" ? "BUSY" : sent.reason === "stopped-by-person" ? "STOPPED_BY_USER" : "UNAVAILABLE", message: AGENT_HANDOVER_REFUSALS[sent.reason], retryable: sent.reason === "busy" };
    case "failed": return unavailable(sent.message);
    case "unknown": return { code: "OUTCOME_UNKNOWN", message: "No answer came from the other computer, so this work may have started there. Tell the user; don't send it again." };
    case "dropped": return unavailable("The other computer took this work and then dropped it. Nothing runs there.");
    default: return null;
  }
}
