import { AsyncLocalStorage } from "node:async_hooks";

export interface GithubRateLimit {
  limit: number;
  remaining: number;
  resetAt: number;
}
/** GitHub counts REST requests and GraphQL points apart. */
export type GithubRateLimits = Partial<Record<"core" | "graphql", GithubRateLimit>>;
export interface GithubRequestCounter { requests: number }

let limits: GithubRateLimits = {};
let clockOffset = 0;
const counters = new AsyncLocalStorage<GithubRequestCounter>();

/** What GitHub last said is left for the current credential, from any request of this process. */
export const githubRateLimits = (): GithubRateLimits => ({ ...limits });
/** GitHub's clock minus this computer's, so a check's time can be compared with ours. */
export const githubClockOffset = (): number => clockOffset;
export function forgetGithubRateLimits(): void { limits = {}; }

/** Counts every GitHub request `run` makes, also when it fails. */
export function countGithubRequests<T>(counter: GithubRequestCounter, run: () => Promise<T>): Promise<T> {
  return counters.run(counter, run);
}

export function noteGithubRequest(): void {
  const counter = counters.getStore();
  if (counter) counter.requests += 1;
}

export function noteGithubResponse(headers: Record<string, string | number | string[] | undefined> | undefined): void {
  if (!headers) return;
  const resource = headers["x-ratelimit-resource"];
  const [limit, remaining, reset] = ["limit", "remaining", "reset"].map((name) => {
    const value = headers[`x-ratelimit-${name}`];
    return value === undefined ? NaN : Number(value);
  });
  if ((resource === "core" || resource === "graphql") && [limit, remaining, reset].every(Number.isFinite) && limit! > 0)
    limits = { ...limits, [resource]: { limit: limit!, remaining: remaining!, resetAt: reset! * 1_000 } };
  const date = typeof headers.date === "string" ? Date.parse(headers.date) : NaN;
  if (Number.isFinite(date)) clockOffset = date - Date.now();
}
