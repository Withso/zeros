import { Hono, type Context } from "hono";
import { expect, it, vi } from "vitest";
import { HttpError } from "../authz.js";
import { admissionAddress, credentialAdmission, CREDENTIAL_FAILURES_PER_ADDRESS } from "./credential-admission.js";

const address = async (value?: string) => {
  let seen = "";
  const app = new Hono();
  app.get("/", c => { seen = admissionAddress(c as Context); return c.text("ok"); });
  await app.request("/", value === undefined ? {} : { headers: { "x-real-ip": value } });
  return seen;
};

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

it("reserves budget for unproven requests in flight, bounding concurrent lookups from one address", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const lookup = vi.fn(async () => { await held; });
  const app = new Hono();
  app.onError((error, c) => c.json({ error: { code: (error as HttpError).code } }, (error as HttpError).status as 401 | 429));
  app.use("*", credentialAdmission({ credential: c => c.req.header("authorization") ?? "", refused: response => response.status === 401, proves: () => true }, { warn: vi.fn() }));
  app.get("/", async () => { await lookup(); throw new HttpError(401, "unauthorized", "Unknown"); });
  const send = (index: number) => app.request("/", { headers: { authorization: `synthetic-${index}`, "x-real-ip": "203.0.113.7" } });
  const pending = Array.from({ length: CREDENTIAL_FAILURES_PER_ADDRESS + 40 }, (_, index) => send(index));
  await Promise.resolve();
  release();
  const statuses = (await Promise.all(pending)).map(response => response.status);
  expect(lookup).toHaveBeenCalledTimes(CREDENTIAL_FAILURES_PER_ADDRESS);
  expect(statuses.filter(status => status === 401)).toHaveLength(CREDENTIAL_FAILURES_PER_ADDRESS);
  expect(statuses.filter(status => status === 429)).toHaveLength(40);
});

it("counts nothing for a request that fails for another reason", async () => {
  const app = new Hono();
  app.onError((error, c) => c.json({}, (error as HttpError).status as 503 | 429));
  app.use("*", credentialAdmission({ credential: () => "synthetic", refused: response => response.status === 401, proves: () => true }, { warn: vi.fn() }));
  app.get("/", () => { throw new HttpError(503, "busy", "Busy"); });
  for (let index = 0; index < CREDENTIAL_FAILURES_PER_ADDRESS * 2; index++) expect((await app.request("/")).status).toBe(503);
});
