import { Hono, type Context } from "hono";
import { expect, it, vi } from "vitest";
import { HttpError } from "../authz.js";
import { admissionAddress, credentialAdmission, CREDENTIAL_FAILURES_PER_ADDRESS, UnprovenRequests } from "./credential-admission.js";

const address = async (value?: string) => {
  let seen = "";
  const app = new Hono();
  app.get("/", c => { seen = admissionAddress(c as Context); return c.text("ok"); });
  await app.request("/", value === undefined ? {} : { headers: { "x-real-ip": value } });
  return seen;
};

function guarded(slots: UnprovenRequests, handler: () => Promise<Response>, logger = { warn: vi.fn() }) {
  const app = new Hono();
  app.onError((error, c) => c.json({ error: { code: (error as HttpError).code } }, (error as HttpError).status as 401 | 429 | 503));
  app.use("*", credentialAdmission({ name: "test", slots, credential: c => c.req.header("authorization") ?? "",
    refused: response => response.status === 401, proves: () => true }, logger));
  app.get("/", handler);
  return { logger, send: (credential: string, ip = "203.0.113.7") => app.request("/", { headers: { authorization: credential, "x-real-ip": ip } }) };
}

it("derives the client address from X-Real-IP, grouping IPv6 by its /64", async () => {
  expect(await address("203.0.113.7")).toBe("203.0.113.7");
  expect(await address(" 203.0.113.7 ")).toBe("203.0.113.7");
  expect(await address("::ffff:203.0.113.7")).toBe("203.0.113.7");
  expect(await address("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
  expect(await address("2001:0db8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
  expect(await address("2001:db8::1")).toBe("2001:db8:0:0::/64");
  expect(await address("::1")).toBe("0:0:0:0::/64");
  for (const invalid of [undefined, "", "not-an-address", "203.0.113.7, 198.51.100.4"]) expect(await address(invalid)).toBe("unknown");
});

it("frees a slot held by a request still open after the slot time, bounding how fast unproven reads start", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const lookup = vi.fn(async () => { await held; return new Response("ok"); });
  const f = guarded(new UnprovenRequests(2, 50), lookup);
  const open = [f.send("synthetic-1"), f.send("synthetic-2")];
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
  const busy = await f.send("synthetic-3");
  expect(busy.status).toBe(429);
  expect(busy.headers.get("retry-after")).toBe("1");
  await new Promise(resolve => setTimeout(resolve, 80));
  const later = f.send("synthetic-4");
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(3));
  release();
  expect((await Promise.all([...open, later])).map(response => response.status)).toEqual([200, 200, 200]);
});

it("counts nothing for a request that fails for another reason", async () => {
  const f = guarded(new UnprovenRequests(), async () => { throw new HttpError(503, "busy", "Busy"); });
  for (let index = 0; index < CREDENTIAL_FAILURES_PER_ADDRESS + 10; index++) expect((await f.send(`synthetic-${index}`)).status).toBe(503);
});

it("logs requests it turns away once per window, as counts without any address or credential", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const f = guarded(new UnprovenRequests(1), async () => { await held; return new Response("ok"); });
    const open = f.send("synthetic-open");
    await new Promise(resolve => setImmediate(resolve));
    for (let index = 0; index < 5; index++) expect((await f.send(`synthetic-${index}`)).status).toBe(429);
    expect(f.logger.warn).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 61_000);
    expect((await f.send("synthetic-late")).status).toBe(429);
    expect(f.logger.warn).toHaveBeenCalledTimes(2);
    expect(f.logger.warn.mock.calls[1]![0]).toBe("[cloud-v2] test admission turned away busy=5 budget=0");
    for (const [line] of f.logger.warn.mock.calls) expect(line).not.toMatch(/203\.0|synthetic/);
    release();
    await open;
  } finally { vi.useRealTimers(); }
});
