export type MacSelection = "all" | string[];
export type MacProject = { id: string; name: string };
/** Why this Mac isn't reachable while remote access is on, in the person's words. */
export const MAC_REFUSALS = {
  "ticket-limit": "This Mac isn't reachable yet. Zeros tries again within the hour.",
  "room-limit": "Three of your computers are already reachable. Turn remote access off on one, then off and on here.",
  other: "This Mac isn't reachable yet. Zeros keeps trying.",
} as const;
export type MacRefusal = keyof typeof MAC_REFUSALS;
export type MacAccessView = { enabled: boolean; selection: MacSelection; projects: MacProject[] };
export type MacAccessAction = { action: "read" | "enable" | "disable" | "outcome" } | { action: "select"; selection: MacSelection };
