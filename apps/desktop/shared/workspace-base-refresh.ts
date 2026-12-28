export type BaseRefreshResult = { state: "quiet" | "pending" | "updated" | "has-work" }
  | { state: "failed"; days: number; branch: string; name: string };
