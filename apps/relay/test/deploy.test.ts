import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { expect, it } from "vitest";
import { checkTarget, config, RELAYS, switchRelay, type Deps, type Place } from "../deploy/relay";
import { open, request, setup } from "./client";
import { id, key, mf, register, start, ticket } from "./harness";

const places = ["alpha", "production"] as const satisfies readonly Place[], NAME = RELAYS.alpha.name;
const signedFor = (environment: "dev" | "staging" | Place) => ticket(key(), id(), ed25519.keygen(), environment);
const restart = async (enabled: string, environment: string) => { await mf.dispose(); await start(enabled, environment); };

it.each(places)("counts a ticket only where it was signed for (%s)", async place => {
  await restart("1", place);
  for (const environment of ["dev", "staging", ...places] as const)
    expect(await register((await signedFor(environment)).headers)).toBe(environment === place ? 201 : 401);
  await restart("1", "dev");
  expect(await register((await signedFor(place)).headers)).toBe(401);
});

it.each(places)("turns everybody away while it is off, and has every room and device again when it is back on (%s)", async place => {
  await restart("1", place);
  const { connect, book, publish, headers } = await setup({ registration: await signedFor(place) });
  const pass = await publish(book.issue("session", Date.now()));
  await restart("0", place);
  expect((await request("/stream", pass)).status).toBe(503);
  expect(await register(headers)).toBe(503);
  // A room that is still open asks the directory, not the Worker's entry.
  const policy = async () => {
    const directory = await mf.getDurableObjectNamespace("DIRECTORY");
    return (directory.get(directory.idFromName(place)) as unknown as { policy(): Promise<{ enabled: boolean; budgetAvailable: boolean }> }).policy();
  };
  expect(await policy()).toMatchObject({ enabled: false, budgetAvailable: false });
  await restart("1", place);
  expect(await policy()).toMatchObject({ enabled: true, budgetAvailable: true });
  const { host } = await connect();
  const controller = await open("/stream", pass);
  expect(await controller.json()).toMatchObject({ kind: "stream" });
  expect(await host.json()).toMatchObject({ kind: "stream", passId: pass.passId });
});

const keys = { issuer: key(), ticket: key() };
it("is put up with public keys and no logs, and only with both keys", () => {
  expect(config("alpha", keys, true)).toMatchObject({
    name: "zeros-relay-alpha", preview_urls: false, observability: { enabled: false }, logpush: false, durable_objects: { code_update_strategy: { mode: "immediate" } },
    vars: { ENVIRONMENT: "alpha", ENABLED: "1", TICKET_PUBLIC_KEY: keys.ticket, ISSUER_KEY: keys.issuer },
  });
  expect(config("alpha", keys, false).vars.ENABLED).toBe("0");
  for (const wrong of [{ issuer: "", ticket: "" }, { ...keys, ticket: "" }, { issuer: keys.issuer, ticket: keys.issuer }])
    for (const place of places) expect(() => config(place, wrong, true)).toThrow(`${place}.json needs both public keys`);
});

it("has the next secret's halves beside the present ones, each of them once", () => {
  const next = { issuer: key(), ticket: key() };
  expect(config("alpha", { ...keys, next }, true).vars).toEqual({ ...config("alpha", keys, true).vars, NEXT_TICKET_PUBLIC_KEY: next.ticket, NEXT_ISSUER_KEY: next.issuer });
  for (const wrong of [{ issuer: "", ticket: next.ticket }, { ...next, ticket: keys.ticket }, { issuer: next.issuer, ticket: next.issuer }])
    expect(() => config("alpha", { ...keys, next: wrong }, true)).toThrow("needs both public keys");
});

it("shares nothing between Alpha's and Production's: not the name, the limits or the kind of address", () => {
  const [alpha, production] = places.map(place => config(place, keys, true));
  expect(production).toMatchObject({ name: "zeros-relay", workers_dev: false, preview_urls: false, observability: { enabled: false }, logpush: false, vars: { ENVIRONMENT: "production", ENABLED: "1" } });
  expect(alpha.workers_dev).toBe(true);
  expect(new Set([alpha, production].flatMap(({ ratelimits }) => ratelimits.map(limit => limit.namespace_id))).size).toBe(4);
  // Named, a domain would be asked for with a token that may change none.
  expect(Object.keys(production)).not.toContain("routes");
});

it("has the keys that Alpha's server answers with", () => {
  const { vars } = config("alpha", JSON.parse(readFileSync(new URL("../deploy/alpha.json", import.meta.url), "utf8")), false);
  expect([vars.ISSUER_KEY, vars.TICKET_PUBLIC_KEY].every(value => /^[\w-]{43}$/.test(value))).toBe(true);
});

const own = { bindings: [{ name: "ENVIRONMENT", type: "plain_text", text: "alpha" }, { name: "ROOMS", type: "durable_object_namespace" }] };
it("replaces only an empty Worker or itself", () => {
  checkTarget("alpha", {});
  checkTarget("alpha", { bindings: [], tail_consumers: null });
  checkTarget("alpha", own);
  // What it puts up itself is still its own the next time.
  for (const place of places)
    checkTarget(place, { bindings: Object.entries(config(place, { ...keys, next: { issuer: key(), ticket: key() } }, true).vars).map(([name, text]) => ({ name, type: "plain_text", text })) });
  expect(() => checkTarget("production", own)).toThrow("not Production's Relay");
  for (const other of [
    { bindings: [{ name: "ENVIRONMENT", type: "plain_text", text: "staging" }] },
    { bindings: [{ name: "ROOMS", type: "durable_object_namespace" }] },
    { bindings: [...own.bindings, { name: "DATABASE", type: "d1" }] },
    { bindings: [...own.bindings, { name: "ISSUER_KEY", type: "secret_text" }] },
    { ...own, tail_consumers: [{ service: "other" }] },
  ]) expect(() => checkTarget("alpha", other)).toThrow("not Alpha's Relay");
});

const origin = `https://${NAME}.example-name.workers.dev`, account = "a".repeat(32), token = "test-token";
/** Cloudflare and the Relay behind it, as this one Worker's token sees them. */
function cloudflare(changed: { accounts?: unknown[]; subdomain?: unknown; settings?: unknown; answers?: number[]; at?: string } = {}) {
  const deployed: { settings: ReturnType<typeof config>; env: NodeJS.ProcessEnv; bundle: string }[] = [], asked: string[] = [];
  const answers = [...changed.answers ?? []], at = changed.at ?? origin;
  const deps: Deps = {
    fetch: (async (url: string, init?: RequestInit) => {
      if (url.startsWith(at)) {
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return new Response(null, { status: answers.shift() ?? (deployed.at(-1)?.settings.vars.ENABLED === "1" ? 401 : 503) });
      }
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
      asked.push(url.replace("https://api.cloudflare.com/client/v4", ""));
      const result = url.endsWith("/accounts") ? changed.accounts ?? [{ id: account }]
        : url.endsWith("/settings") ? changed.settings ?? own : { subdomain: changed.subdomain ?? { enabled: true, url: origin } };
      return Response.json({ success: true, result });
    }) as unknown as typeof fetch,
    deploy: async (dir, env) => {
      deployed.push({ settings: JSON.parse(readFileSync(join(dir, "wrangler.json"), "utf8")), env, bundle: readFileSync(join(dir, "worker.mjs"), "utf8") });
    },
    pause: async () => {},
  };
  return { deps, deployed, asked };
}

it("deploys to that one Worker, waits until it answers everywhere, and gives the token to nothing else", async () => {
  // Some places still answer as before for a while.
  const { deps, deployed, asked } = cloudflare({ answers: [503, 401, 0, 401, 503] });
  expect(await switchRelay("alpha", true, keys, { RELAY_ALPHA_API_TOKEN: token, PATH: "/bin", GITHUB_TOKEN: "other" }, deps)).toBe(origin);
  expect(asked).toEqual(["/accounts", `/accounts/${account}/workers/workers/${NAME}`, `/accounts/${account}/workers/scripts/${NAME}/settings`]);
  const [{ settings, env, bundle }] = deployed;
  expect(settings).toEqual(config("alpha", keys, true));
  expect(env).toMatchObject({ CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, PATH: "/bin" });
  expect(env).not.toHaveProperty("GITHUB_TOKEN");
  expect(bundle + JSON.stringify(settings)).not.toContain(token);
  // The ordinary entry, which has no operator's routes.
  expect(bundle).not.toContain("x-argument");
  expect(await switchRelay("alpha", false, keys, { RELAY_ALPHA_API_TOKEN: token }, deps)).toBe(origin);
  expect(deployed[1].settings.vars.ENABLED).toBe("0");
});

it("deploys nothing for another Worker, another account or missing keys, and says when the Relay doesn't follow", async () => {
  const env = { RELAY_ALPHA_API_TOKEN: token };
  for (const [changed, said] of [
    [{ accounts: [] }, "one account"], [{ accounts: [{ id: account }, { id: account }] }, "one account"],
    [{ subdomain: { enabled: false, url: origin } }, "no workers.dev address"], [{ subdomain: { enabled: true, url: "https://relay.example.com" } }, "no workers.dev address"],
    [{ settings: { bindings: [{ name: "DATABASE", type: "d1" }] } }, "not Alpha's Relay"],
  ] as const) {
    const { deps, deployed } = cloudflare(changed as Parameters<typeof cloudflare>[0]);
    await expect(switchRelay("alpha", true, keys, env, deps)).rejects.toThrow(said);
    expect(deployed).toEqual([]);
  }
  // An address that the packages have wrongly stops the Relay from being put up, never from being switched off.
  const named = cloudflare(), wrong = { ...keys, origin: "https://zeros-relay-alpha.other-name.workers.dev" };
  await expect(switchRelay("alpha", true, wrong, env, named.deps)).rejects.toThrow("another address");
  expect(named.deployed).toEqual([]);
  expect(await switchRelay("alpha", false, wrong, env, named.deps)).toBe(origin);
  expect(await switchRelay("alpha", true, { ...keys, origin }, env, named.deps)).toBe(origin);
  const { deps, deployed, asked } = cloudflare({ answers: Array(200).fill(503) });
  await expect(switchRelay("alpha", true, { issuer: "", ticket: "" }, env, deps)).rejects.toThrow("both public keys");
  await expect(switchRelay("alpha", true, keys, {}, deps)).rejects.toThrow("RELAY_ALPHA_API_TOKEN is missing");
  expect([asked, deployed]).toEqual([[], []]);
  await expect(switchRelay("alpha", true, keys, env, deps)).rejects.toThrow("doesn't answer as on");
});

it("puts Production's up at the address its app has built in, and does nothing without one", async () => {
  const env = { RELAY_PRODUCTION_API_TOKEN: token }, address = "https://relay.zeros.build", settings = { bindings: [{ name: "ENVIRONMENT", type: "plain_text", text: "production" }] };
  const { deps, deployed, asked } = cloudflare({ settings, at: address });
  expect(await switchRelay("production", true, { ...keys, origin: address }, env, deps)).toBe(address);
  expect(asked).toEqual(["/accounts", `/accounts/${account}/workers/scripts/zeros-relay/settings`]);
  expect(deployed[0].settings).toEqual(config("production", keys, true));
  expect(await switchRelay("production", false, { ...keys, origin: address }, env, deps)).toBe(address);
  const other = cloudflare({ settings });
  for (const wrong of [undefined, "", origin, "https://relay.example.com", "http://relay.zeros.build", "https://relay.zeros.build/x"])
    await expect(switchRelay("production", true, { ...keys, origin: wrong }, env, other.deps)).rejects.toThrow("has no address of its Relay yet");
  await expect(switchRelay("production", true, { ...keys, origin: address }, { RELAY_ALPHA_API_TOKEN: token }, other.deps)).rejects.toThrow("RELAY_PRODUCTION_API_TOKEN is missing");
  expect([other.asked, other.deployed]).toEqual([[], []]);
  // As it is in the repository today.
  const file = JSON.parse(readFileSync(new URL("../deploy/production.json", import.meta.url), "utf8")) as { origin: string };
  if (!file.origin) await expect(switchRelay("production", true, file as never, env, other.deps)).rejects.toThrow("production.json");
});

it.each(places)("sets the outer room rate and keeps only the Relay switch in %s", place => {
  for (const enabled of [false, true]) {
    const deployed = config(place, keys, enabled);
    expect(deployed.vars).toEqual({
      ENVIRONMENT: place, ENABLED: enabled ? "1" : "0", TICKET_PUBLIC_KEY: keys.ticket, ISSUER_KEY: keys.issuer,
    });
    expect(deployed.ratelimits.find(binding => binding.name === "ROOM_LIMIT")?.simple).toEqual({ limit: 120, period: 60 });
  }
});

it.each(places)("recognizes a Relay that still has the previous settings in %s", place => {
  const bindings = Object.entries({
    ...config(place, keys, true).vars, SLOW_AFTER_DAILY: "0", MANY_DEVICES: "1", MANY_PASSES: "0",
  }).map(([name, text]) => ({ name, text, type: "plain_text" }));
  expect(() => checkTarget(place, { bindings })).not.toThrow();
});
