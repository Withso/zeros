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

it("counts the Mac PR lookups handed to the control plane, by reason, only in windows that have them", () => {
  const now = 0, windows: CloudRequestWindow[] = [];
  const census = new CloudRequestCensus(window => windows.push(window), () => now);
  census.prLookup("declined"); census.prLookup("declined_recently"); census.prLookup("declined_recently"); census.prLookup("not_readable");
  census.flush();
  expect(windows).toEqual([{ windowMs: 0, details: {}, history: {}, prLookups: { declined: 1, declined_recently: 2, not_readable: 1 } }]);
  expect(CloudRequestCensus.line(windows[0]!)).toBe("window ms=0 details=- history=- pr=declined:1,declined_recently:2,not_readable:1");
});

it("counts cloud GitHub operations sent through the control plane, by closed operation name, only in windows that have them", () => {
  const now = 0, windows: CloudRequestWindow[] = [];
  const census = new CloudRequestCensus(window => windows.push(window), () => now);
  census.github("gh.prReviewDiff"); census.github("gh.prReviewDiff"); census.github("gh.prGet");
  census.github("gh.prGet 22222222-2222-4222-8222-222222222222");
  census.flush();
  expect(windows).toEqual([{ windowMs: 0, details: {}, history: {}, github: { "gh.prReviewDiff": 2, "gh.prGet": 1, other: 1 } }]);
  expect(CloudRequestCensus.line(windows[0]!)).toBe("window ms=0 details=- history=- github=gh.prReviewDiff:2,gh.prGet:1,other:1");
  census.detail("wake"); census.flush();
  expect(windows[1]).toEqual({ windowMs: 0, details: { wake: 1 }, history: {} });
});

it("counts Mac-first PR reads that went to the control plane, by part and reason, only in windows that have them", () => {
  const now = 0, windows: CloudRequestWindow[] = [];
  const census = new CloudRequestCensus(window => windows.push(window), () => now);
  census.github("gh.prGet"); census.prRead("status", "declined"); census.prRead("status", "declined");
  census.github("gh.prInlineReview"); census.prRead("inline", "not_readable");
  census.flush();
  expect(windows).toEqual([{ windowMs: 0, details: {}, history: {}, github: { "gh.prGet": 1, "gh.prInlineReview": 1 },
    prReads: { "status.declined": 2, "inline.not_readable": 1 } }]);
  expect(CloudRequestCensus.line(windows[0]!))
    .toBe("window ms=0 details=- history=- github=gh.prGet:1,gh.prInlineReview:1 reads=status.declined:2,inline.not_readable:1");
  census.detail("wake"); census.flush();
  expect(windows[1]).toEqual({ windowMs: 0, details: { wake: 1 }, history: {} });
});

it("counts main's declines by closed reason, only in windows that have them", () => {
  const now = 0, windows: CloudRequestWindow[] = [];
  const census = new CloudRequestCensus(window => windows.push(window), () => now);
  census.prDecline("no_credential"); census.prDecline("no_credential"); census.prDecline("not_app_connection");
  census.flush();
  expect(windows).toEqual([{ windowMs: 0, details: {}, history: {}, prDeclines: { no_credential: 2, not_app_connection: 1 } }]);
  expect(CloudRequestCensus.line(windows[0]!)).toBe("window ms=0 details=- history=- declines=no_credential:2,not_app_connection:1");
  census.detail("wake"); census.flush();
  expect(windows[1]).toEqual({ windowMs: 0, details: { wake: 1 }, history: {} });
});

it("counts cloud terminal opens by transport and closed relay reason, only in windows that have them", () => {
  const now = 0, windows: CloudRequestWindow[] = [];
  const census = new CloudRequestCensus(window => windows.push(window), () => now);
  census.terminal("direct"); census.terminal("direct"); census.terminal("relay.route_missing");
  census.terminal("relay.https://worker.example.test/?grant=x");
  census.flush();
  expect(windows).toEqual([{ windowMs: 0, details: {}, history: {}, terminals: { direct: 2, "relay.route_missing": 1, other: 1 } }]);
  expect(CloudRequestCensus.line(windows[0]!)).toBe("window ms=0 details=- history=- terminals=direct:2,relay.route_missing:1,other:1");
});

it("counts main's other control-plane requests by closed route name, only in windows that have them", () => {
  const now = 0, windows: CloudRequestWindow[] = [];
  const census = new CloudRequestCensus(window => windows.push(window), () => now);
  census.route("device_connections"); census.route("device_connections"); census.route("read_grant");
  census.flush();
  expect(windows).toEqual([{ windowMs: 0, details: {}, history: {}, routes: { device_connections: 2, read_grant: 1 } }]);
  expect(CloudRequestCensus.line(windows[0]!)).toBe("window ms=0 details=- history=- routes=device_connections:2,read_grant:1");
  census.detail("wake"); census.flush();
  expect(windows[1]).toEqual({ windowMs: 0, details: { wake: 1 }, history: {} });
});
