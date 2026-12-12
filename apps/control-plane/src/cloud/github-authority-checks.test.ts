import { expect, it, vi } from "vitest";
import { z } from "zod";
import { coalescedAuthorityCheck } from "./github-authority-checks.js";
import { CloudGithubHttp } from "./github-http.js";

it("runs one authority check between GitHub requests instead of one before and one after each", async () => {
  const check = vi.fn(async () => {});
  const authority = coalescedAuthorityCheck(check);
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ number: 7 }));
  const http = new CloudGithubHttp({ apiBaseUrl: "https://api.github.com", token: "synthetic-coalesce", fetch: fetcher,
    assertCurrent: () => authority.assertCurrent(), exchanged: () => authority.exchanged() });
  const pull = z.object({ number: z.number() });
  await http.json("/repositories/42/pulls/7", pull);
  await http.json("/repositories/42/pulls/7/commits", pull);
  // Before the first request, after it (which also covers the second request's start), after the second.
  expect(check).toHaveBeenCalledTimes(3);
  // The service's own check before returning data follows the last read's check: nothing to prove again.
  await authority.assertCurrent();
  expect(check).toHaveBeenCalledTimes(3);
});

it("lets the owner's own check, just passed, cover the first request's but nothing after an exchange or a second", async () => {
  vi.useFakeTimers();
  try {
    const check = vi.fn(async () => {});
    const covered = coalescedAuthorityCheck(check, { checked: true });
    await covered.assertCurrent(); expect(check).not.toHaveBeenCalled();
    covered.exchanged(); await covered.assertCurrent(); expect(check).toHaveBeenCalledTimes(1);
    const late = coalescedAuthorityCheck(check, { checked: true });
    vi.advanceTimersByTime(2_000); await late.assertCurrent(); expect(check).toHaveBeenCalledTimes(2);
    const exchanged = coalescedAuthorityCheck(check, { checked: true });
    exchanged.exchanged(); await exchanged.assertCurrent(); expect(check).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it("checks again after any GitHub request, after a failed check, after a second, and inside a caller's transaction", async () => {
  vi.useFakeTimers();
  try {
    const check = vi.fn(async (_tx?: unknown) => {});
    const authority = coalescedAuthorityCheck(check);
    await authority.assertCurrent(); expect(check).toHaveBeenCalledTimes(1);
    authority.exchanged(); await authority.assertCurrent(); expect(check).toHaveBeenCalledTimes(2);
    check.mockRejectedValueOnce(new Error("revoked"));
    authority.exchanged(); await expect(authority.assertCurrent()).rejects.toThrow("revoked");
    await authority.assertCurrent(); expect(check).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(2_000); await authority.assertCurrent(); expect(check).toHaveBeenCalledTimes(5);
    const tx = {} as never;
    await authority.assertCurrent(tx); expect(check).toHaveBeenLastCalledWith(tx); expect(check).toHaveBeenCalledTimes(6);
  } finally { vi.useRealTimers(); }
});

it("does not let a check that overlapped a GitHub request cover the next one", async () => {
  let release!: () => void;
  const check = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
  const authority = coalescedAuthorityCheck(check);
  const pending = authority.assertCurrent();
  authority.exchanged(); release(); await pending;
  check.mockImplementation(async () => {});
  await authority.assertCurrent(); expect(check).toHaveBeenCalledTimes(2);
});

it("checks a response that arrives after a parallel read's check before its data is released", async () => {
  const check = vi.fn(async () => {});
  const authority = coalescedAuthorityCheck(check);
  let releaseSummary!: (response: Response) => void;
  const fetcher = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/graphql")
    ? new Promise<Response>(resolve => { releaseSummary = resolve; }) : Response.json({ number: 7 }));
  const http = new CloudGithubHttp({ apiBaseUrl: "https://api.github.com", token: "synthetic-parallel", fetch: fetcher,
    assertCurrent: () => authority.assertCurrent(), exchanged: () => authority.exchanged() });
  const pull = z.object({ number: z.number() });
  const summary = http.json("/graphql", pull, { method: "POST", mutation: false });
  const commits = await http.json("/repositories/42/pulls/7/commits", pull);
  expect(commits).toEqual({ number: 7 });
  const before = check.mock.calls.length;
  releaseSummary(Response.json({ number: 8 }));
  await summary;
  // The late response is checked after it arrived, and the service's final check runs again too.
  expect(check.mock.calls.length).toBe(before + 1);
  await authority.assertCurrent();
  expect(check.mock.calls.length).toBe(before + 1);
});

it("ends a check's cover at the admission deadline it observed", async () => {
  vi.useFakeTimers();
  try {
    const check = vi.fn(async () => Date.now() + 200);
    const authority = coalescedAuthorityCheck(check);
    await authority.assertCurrent(); expect(check).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100); await authority.assertCurrent(); expect(check).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(150); await authority.assertCurrent(); expect(check).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it("checks again after a GitHub read fails late, and after a check inside a transaction", async () => {
  const check = vi.fn(async (_tx?: unknown) => {});
  const authority = coalescedAuthorityCheck(check);
  const fetcher = vi.fn<typeof fetch>(async () => new Response("denied", { status: 403 }));
  const http = new CloudGithubHttp({ apiBaseUrl: "https://api.github.com", token: "synthetic-late-error", fetch: fetcher,
    assertCurrent: () => authority.assertCurrent(), exchanged: () => authority.exchanged() });
  await authority.assertCurrent();
  await expect(http.json("/repositories/42/rules/branches/main", z.object({}))).rejects.toBeDefined();
  const before = check.mock.calls.length;
  await authority.assertCurrent();
  expect(check.mock.calls.length).toBe(before + 1);
  // A transaction's check never lets the next standalone check be skipped.
  await authority.assertCurrent(); expect(check.mock.calls.length).toBe(before + 1);
  await authority.assertCurrent({} as never);
  await authority.assertCurrent(); expect(check.mock.calls.length).toBe(before + 3);
});
