import { describe, expect, it, vi } from "vitest";
import { PromotionError } from "./contracts";
import { jsonClient, ProviderUnavailableError } from "./io";

const asked = async (answer: () => Response, readOnly = true) => {
  const fetcher = vi.fn(async () => answer());
  const error: unknown = await jsonClient(fetcher, async () => {})("https://provider.example", {}, readOnly).catch(failed => failed);
  return { error, times: fetcher.mock.calls.length };
};

describe("a provider's refusal", () => {
  it.each([
    ["an hourly limit that is used up", () => new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } })],
    ["a pause it asks for", () => new Response("", { status: 403, headers: { "retry-after": "60" } })],
    ["too many requests", () => new Response("", { status: 429 })],
    ["a server that is down", () => new Response("", { status: 503 })],
    ["no answer", () => { throw new TypeError("fetch failed"); }],
  ])("is one for now after three tries: %s", async (_name, answer) => {
    const { error, times } = await asked(answer);
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(times).toBe(3);
  });

  it.each([
    ["a right that is missing", () => new Response("", { status: 403, headers: { "x-ratelimit-remaining": "4000" } })],
    ["nothing there", () => new Response("", { status: 404 })],
    ["an answer that can't be read", () => new Response("<html>")],
  ])("isn't one for now: %s", async (_name, answer) => {
    const { error } = await asked(answer);
    expect(error).toBeInstanceOf(PromotionError);
    expect(error).not.toBeInstanceOf(ProviderUnavailableError);
  });

  it("never lets a change count as one that didn't happen", async () => {
    const { error, times } = await asked(() => new Response("", { status: 503 }), false);
    expect(error).not.toBeInstanceOf(ProviderUnavailableError);
    expect(times).toBe(1);
  });
});
