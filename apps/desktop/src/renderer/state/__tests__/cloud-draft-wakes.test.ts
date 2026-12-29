import { afterEach, expect, it, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it("remembers a wake across reloads, separately for each chat and workspace, until send or an hour", async () => {
  let saved: string | null = null;
  vi.stubGlobal("localStorage", {
    getItem: () => saved, setItem: (_: string, value: string) => { saved = value; }, removeItem: () => { saved = null; },
  });
  const before = await import("../cloud-draft-wakes");
  const now = Date.now();
  expect(before.claimDraftWake("a", "chat", now)).toBe(true);
  vi.resetModules();
  const after = await import("../cloud-draft-wakes");
  expect(after.claimDraftWake("a", "chat", now + 59 * 60_000)).toBe(false);
  expect(after.claimDraftWake("b", "chat", now)).toBe(true);
  expect(after.claimDraftWake("a", "other", now)).toBe(true);
  after.sentCloudDraft("a", "chat");
  expect(after.claimDraftWake("a", "chat", now)).toBe(true);
  expect(after.claimDraftWake("b", "chat", now)).toBe(false);
  expect(after.claimDraftWake("a", "other", now + 60 * 60_000)).toBe(true);
  expect(JSON.parse(saved!)).toEqual({ [JSON.stringify(["a", "other"])]: now + 60 * 60_000 });
});

it("a full draft store still limits a refused wake in this window", async () => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw Error("full"); } });
  const { claimDraftWake } = await import("../cloud-draft-wakes");
  expect(claimDraftWake("a", "chat", 1)).toBe(true);
  expect(claimDraftWake("a", "chat", 2)).toBe(false);
});
