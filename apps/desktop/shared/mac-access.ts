import { REMOTE_PERSONAL_MACHINE_LIMIT } from "@zeros/protocol/remote-machines";

export type MacSelection = "all" | string[];
export type MacProject = { id: string; name: string };
/** Why this Mac isn't reachable while remote access is on, in the person's words. */
export const MAC_REFUSALS = {
  "ticket-limit": "This Mac isn't reachable yet. Zeros tries again within the hour.",
  "room-limit": "Three of your computers are already reachable. Turn remote access off on one, or remove one in Machines. Then turn it off and on here.",
  other: "This Mac isn't reachable yet. Zeros keeps trying.",
  "machine-limit": `Your account already has ${REMOTE_PERSONAL_MACHINE_LIMIT} computers, the most it can have. Remove one in Machines first.`,
} as const;
export type MacRefusal = keyof typeof MAC_REFUSALS;
/** `refused`: only in the answer to switching on, which it left off. */
export type MacAccessView = { enabled: boolean; selection: MacSelection; projects: MacProject[]; refused?: MacRefusal;
  /** This Mac as Zeros lists it. Null: it never had remote access on. Absent: not known now. */
  hostId?: string | null };
export const MAC_STAYS_OFF = ["machine-limit"] as const satisfies readonly MacRefusal[];
/** Remote access can't be switched on here, for a reason with words of its own. */
export class MacRefusedError extends Error {
  constructor(readonly refused: typeof MAC_STAYS_OFF[number]) { super(MAC_REFUSALS[refused]); }
}
export type MacAccessAction = { action: "read" | "enable" | "disable" | "outcome" } | { action: "select"; selection: MacSelection };

/** What an engine says about remote access, all of it main's to read. */
export const isMacMessage = ({ type }: { type?: unknown }) => typeof type === "string" && type.startsWith("engine.mac");
