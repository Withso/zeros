export type MacSelection = "all" | string[];
export type MacProject = { id: string; name: string };
/** Why Relay or Zeros gives this Mac no room, in the person's words. */
export const MAC_REFUSALS = {
  "ticket-limit": "This Mac isn't reachable yet. Zeros tries again within the hour.",
  "room-limit": "Three of your computers are already reachable. Turn remote access off on one, then turn it on here.",
  other: "Couldn’t update remote access for this Mac.",
} as const;
export type MacRefusal = keyof typeof MAC_REFUSALS;
export type MacAccessView = { enabled: boolean; selection: MacSelection; projects: MacProject[] };
export type MacAccessAction = { action: "read" | "enable" | "disable" | "outcome" } | { action: "select"; selection: MacSelection };
