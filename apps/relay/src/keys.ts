import type { Bindings } from "./index";

// The public halves that count: the one in use and, while Zeros' server changes to it, the next.
const present = (...keys: (string | undefined)[]) => keys.filter((key): key is string => key !== undefined);
export const ticketKeys = (env: Bindings) => present(env.TICKET_PUBLIC_KEY, env.NEXT_TICKET_PUBLIC_KEY);
export const requestKeys = (env: Bindings) => present(env.ISSUER_KEY, env.NEXT_ISSUER_KEY);
