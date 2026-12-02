import { expect, it, vi } from "vitest";
import { z } from "zod";
import { coalescedAuthorityCheck } from "./github-authority-checks.js";
import { CloudGithubHttp } from "./github-http.js";

it("runs one authority check between GitHub requests instead of one before and one after each", async () => {
  const check = vi.fn(async () => {});
  const authority = coalescedAuthorityCheck(check);
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ number: 7 }));
  const http = new CloudGithubHttp({ apiBaseUrl: "https://api.github.com", token: "synthetic-coalesce", fetch: fetcher,
    assertCurrent: () => authority.assertCurrent(), sent: () => authority.sent() });
  const pull = z.object({ number: z.number() });
  await http.json("/repositories/42/pulls/7", pull);
  await http.json("/repositories/42/pulls/7/commits", pull);
  // Before the first request, after it (which also covers the second request's start), after the second.
  expect(check).toHaveBeenCalledTimes(3);
  // The service's own check before returning data follows the last read's check: nothing to prove again.
  await authority.assertCurrent();
  expect(check).toHaveBeenCalledTimes(3);
});

it("checks again after any GitHub request, after a failed check, after a second, and inside a caller's transaction", async () => {
  vi.useFakeTimers();
  try {
    const check = vi.fn(async (_tx?: unknown) => {});
    const authority = coalescedAuthorityCheck(check);
    await authority.assertCurrent(); expect(check).toHaveBeenCalledTimes(1);
    authority.sent(); await authority.assertCurrent(); expect(check).toHaveBeenCalledTimes(2);
    check.mockRejectedValueOnce(new Error("revoked"));
    authority.sent(); await expect(authority.assertCurrent()).rejects.toThrow("revoked");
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
  authority.sent(); release(); await pending;
  check.mockImplementation(async () => {});
  await authority.assertCurrent(); expect(check).toHaveBeenCalledTimes(2);
});
