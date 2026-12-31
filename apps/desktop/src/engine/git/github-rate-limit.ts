import { AsyncLocalStorage } from "node:async_hooks";

export interface GithubRateLimit {
  limit: number;
  remaining: number;
  resetAt: number;
}
/** GitHub counts REST requests and GraphQL points apart. */
export type GithubRateLimits = Partial<Record<"core" | "graphql", GithubRateLimit>>;
export interface GithubRequestCounter {
  requests: number;
  /** Called before each request with what is left for it. What it throws stops the request. */
  before?(left: GithubRateLimit | undefined): void;
}

/** GitHub doesn't count this question. */
const RATE_LIMIT_PATH = "/rate_limit";
/** Two answers about the same hour can give its end a few seconds apart. */
const SAME_HOUR_MS = 60_000;

let limits: GithubRateLimits = {};
let clock: { time: number; at: number } | null = null;
const counters = new AsyncLocalStorage<GithubRequestCounter>();

/** What GitHub last said is left for the current credential, less what was asked since, from any request of this process. */
export function githubRateLimits(): GithubRateLimits {
  return Object.fromEntries(Object.entries(limits).map(([resource, row]) =>
    [resource, row.resetAt <= githubNow() ? { ...row, remaining: row.limit } : row]));
}
/** GitHub's time, which a check's time can be compared with. It goes on evenly while this computer's clock is corrected. */
export const githubNow = (): number => clock ? clock.time + performance.now() - clock.at : Date.now();
export function forgetGithubRateLimits(): void { limits = {}; }

/** Counts every GitHub request `run` makes, also when it fails. */
export function countGithubRequests<T>(counter: GithubRequestCounter, run: () => Promise<T>): Promise<T> {
  return counters.run(counter, run);
}

export function noteGithubRequest(url: string): void {
  if (url === RATE_LIMIT_PATH) return;
  const resource = url === "/graphql" ? "graphql" : "core", left = githubRateLimits()[resource];
  const counter = counters.getStore();
  if (counter) {
    counter.before?.(left);
    counter.requests += 1;
  }
  if (left) limits = { ...limits, [resource]: { ...left, remaining: left.remaining - 1 } };
}

export function noteGithubResponse(headers: Record<string, string | number | string[] | undefined> | undefined): void {
  if (!headers) return;
  const date = typeof headers.date === "string" ? Date.parse(headers.date) : NaN;
  if (Number.isFinite(date)) clock = { time: date, at: performance.now() };
  const resource = headers["x-ratelimit-resource"];
  const [limit, remaining, reset] = ["limit", "remaining", "reset"].map((name) => {
    const value = headers[`x-ratelimit-${name}`];
    return value === undefined ? NaN : Number(value);
  });
  if ((resource !== "core" && resource !== "graphql") || ![limit, remaining, reset].every(Number.isFinite) || !(limit! > 0)) return;
  const known = limits[resource], resetAt = reset! * 1_000;
  // Answers arrive in any order, and none of them knows what is still on its way.
  const sameHour = known !== undefined && Math.abs(known.resetAt - resetAt) < SAME_HOUR_MS;
  limits = { ...limits, [resource]: { limit: limit!, remaining: sameHour ? Math.min(known.remaining, remaining!) : remaining!, resetAt } };
}

/** GitHub's own count, asked for. */
export function noteGithubRateLimits(resources: Partial<Record<string, { limit: number; remaining: number; reset: number }>>): void {
  const next: GithubRateLimits = {};
  for (const resource of ["core", "graphql"] as const) {
    const row = resources[resource];
    if (row && row.limit > 0) next[resource] = { limit: row.limit, remaining: row.remaining, resetAt: row.reset * 1_000 };
  }
  limits = next;
}
