import { expect, it } from "vitest";
import { CloudRequestCensus, type CloudRequestWindow } from "../../shared/cloud-request-census";

it("counts workspace detail reads by reason and history reads by operation, one summary per active minute", () => {
  let now = 0; const windows: CloudRequestWindow[] = [];
  const census = new CloudRequestCensus(window => windows.push(window), () => now);
  census.detail("chat_cache"); census.detail("chat_cache"); census.detail("wake");
  census.history("messages.since"); census.history("messages.range"); census.history("messages.since");
  census.history("not an operation \u0000 with an id 22222222-2222-4222-8222-222222222222");
  now = 59_999; census.detail("events"); expect(windows).toEqual([]);
  now = 60_000; census.history("messages.window");
  expect(windows).toEqual([{ windowMs: 60_000, details: { chat_cache: 2, wake: 1, events: 1 },
    history: { "messages.since": 2, "messages.range": 1, other: 1 } }]);
  census.flush();
  expect(windows[1]).toEqual({ windowMs: 0, details: {}, history: { "messages.window": 1 } });
  census.flush(); expect(windows).toHaveLength(2);
});

it("formats a closed, identifier-free main.log line", () => {
  expect(CloudRequestCensus.line({ windowMs: 60_000, details: { chat_cache: 2 }, history: { "messages.since": 3 } }))
    .toBe("window ms=60000 details=chat_cache:2 history=messages.since:3");
});
