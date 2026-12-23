import { afterEach, expect, it, vi } from "vitest";
import { waitForMacRelay } from "../mac-relay-ready";

vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number, _: unknown, { signal }: { signal: AbortSignal }) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  }),
}));

const origin = "https://zeros-relay-staging.example.workers.dev";
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("waits five seconds between single probes and requires three whole bursts after a partial deployment", async () => {
  vi.useFakeTimers({ now: 0 });
  const calls = new Map<number, number>();
  const request = vi.fn(async (url: string, config: RequestInit) => {
    expect(url).toBe(origin + "/issuer/reserve");
    expect(config).toMatchObject({ method: "POST", body: "{}", redirect: "error" });
    expect(new Headers(config.headers).has("authorization")).toBe(false);
    const ms = Date.now(), n = (calls.get(ms) ?? 0) + 1;
    calls.set(ms, n);
    return new Response(null, { status: ms === 0 || (ms === 8000 && n === 5) ? 503 : 401 });
  });
  vi.stubGlobal("fetch", request);
  let ready = false;
  const waiting = waitForMacRelay(origin, new AbortController().signal).then(() => { ready = true; });
  await vi.advanceTimersByTimeAsync(17499);
  expect(ready).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await waiting;
  expect([...calls]).toEqual([[0, 1], [5000, 1], [6500, 6], [8000, 6], [13000, 1], [14500, 6], [16000, 6], [17500, 6]]);
  expect(ready).toBe(true);
});

it("never sends the probes elsewhere, and stops immediately when access ends", async () => {
  const request = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", request);
  const stop = new AbortController();
  for (const bad of ["https://example.com", origin + "/other", "http://127.0.0.1:8765"])
    await expect(waitForMacRelay(bad, stop.signal)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  const waiting = waitForMacRelay(origin, stop.signal);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  stop.abort();
  await expect(waiting).rejects.toThrow();
  expect(request).toHaveBeenCalledOnce();
});
