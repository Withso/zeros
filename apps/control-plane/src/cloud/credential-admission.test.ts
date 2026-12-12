import { Hono, type Context } from "hono";
import { expect, it, vi } from "vitest";
import { HttpError } from "../authz.js";
import { admissionAddress, credentialAdmission, credentialVerified, CREDENTIAL_FAILURES_PER_ADDRESS, proxyCredentialAdmission,
  UnprovenRequests } from "./credential-admission.js";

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
    refused: response => response.status === 401 }, logger));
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

it("holds a slot until the credential is verified, then frees it while the request stays open", async () => {
  let verify!: () => void, finish!: () => void;
  const verified = new Promise<void>(resolve => { verify = resolve; }), held = new Promise<void>(resolve => { finish = resolve; });
  const app = new Hono();
  app.onError((error, c) => c.json({}, (error as HttpError).status as 429));
  app.use("*", credentialAdmission({ name: "test", slots: new UnprovenRequests(1), credential: c => c.req.header("authorization") ?? "",
    refused: response => response.status === 401 }, { warn: vi.fn() }));
  app.get("/", async c => { await verified; credentialVerified(c); await held; return c.text("ok"); });
  const send = (credential: string) => app.request("/", { headers: { authorization: credential } });
  const open = send("synthetic-1");
  await new Promise(resolve => setTimeout(resolve, 20));
  const busy = await send("synthetic-2");
  expect(busy.status).toBe(429);
  expect(busy.headers.get("retry-after")).toBe("1");
  verify();
  await new Promise(resolve => setTimeout(resolve, 20));
  const admitted = send("synthetic-3");
  finish();
  expect((await Promise.all([open, admitted])).map(response => response.status)).toEqual([200, 200]);
});

it("classifies a proxy refusal without reading the reply body", async () => {
  const app = new Hono();
  app.use("*", proxyCredentialAdmission(new UnprovenRequests(), { warn: vi.fn() }));
  app.all("*", () => new Response(new ReadableStream({ pull: () => new Promise<void>(() => {}) }), { status: 401 }));
  const reply = await Promise.race([app.request("/", { headers: { authorization: "Bearer synthetic" } }),
    new Promise<"timeout">(resolve => setTimeout(() => resolve("timeout"), 500))]);
  expect(reply).not.toBe("timeout");
  expect((reply as Response).status).toBe(401);
  await (reply as Response).body?.cancel();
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

it("spends an over-budget address's allowance only on a request that got a lookup", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const app = new Hono();
    app.onError((error, c) => c.json({}, (error as HttpError).status as 429));
    app.use("*", credentialAdmission({ name: "test", slots: new UnprovenRequests(1), credential: c => c.req.header("authorization") ?? "",
      refused: response => response.status === 401 }, { warn: vi.fn() }));
    app.get("/", async c => {
      const credential = c.req.header("authorization");
      if (credential === "synthetic-hold") { await held; return c.text("ok"); }
      return credential === "synthetic-valid" ? c.text("ok") : c.json({}, 401);
    });
    const send = (credential: string, ip: string) => app.request("/", { headers: { authorization: credential, "x-real-ip": ip } });
    for (let index = 0; index < CREDENTIAL_FAILURES_PER_ADDRESS; index++) expect((await send(`synthetic-${index}`, "203.0.113.7")).status).toBe(401);
    const open = send("synthetic-hold", "198.51.100.4");
    await new Promise(resolve => setImmediate(resolve));
    vi.setSystemTime(Date.now() + 1_500);
    expect((await send("synthetic-busy", "203.0.113.7")).status).toBe(429);
    release();
    expect((await open).status).toBe(200);
    expect((await send("synthetic-valid", "203.0.113.7")).status).toBe(200);
  } finally { vi.useRealTimers(); }
});
