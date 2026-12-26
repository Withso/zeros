/** Whose rooms, tickets, invitations and handshakes these are. Written into each, so none works in another environment. */
export const RELAY_ENVIRONMENTS = ["dev", "staging", "alpha", "production"] as const;
export type RelayEnvironment = (typeof RELAY_ENVIRONMENTS)[number];

/** Where a host or an app serves today. The host's database has its own copy of this list (host-db.ts), so a new one needs a migration. */
export const HOST_RELAY_ENVIRONMENTS = ["dev", "staging", "alpha", "production"] as const satisfies readonly RelayEnvironment[];
export type HostRelayEnvironment = (typeof HOST_RELAY_ENVIRONMENTS)[number];
export const isHostRelayEnvironment = (value: string): value is HostRelayEnvironment => (HOST_RELAY_ENVIRONMENTS as readonly string[]).includes(value);
