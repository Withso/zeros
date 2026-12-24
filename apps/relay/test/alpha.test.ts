import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { expect, it } from "vitest";
import { checkTarget, config, NAME, switchAlpha, type Deps } from "../deploy/alpha";
import { open, request, setup } from "./client";
import { id, key, mf, register, start, ticket } from "./harness";

const forAlpha = () => ticket(key(), id(), ed25519.keygen(), "alpha");
const restart = async (enabled: string, environment = "alpha") => { await mf.dispose(); await start(enabled, environment); };

it("counts a ticket only where it was signed for", async () => {
  await restart("1");
  for (const environment of ["dev", "staging", "production"] as const)
    expect(await register((await ticket(key(), id(), ed25519.keygen(), environment)).headers)).toBe(401);
  expect(await register((await forAlpha()).headers)).toBe(201);
  await restart("1", "dev");
  expect(await register((await forAlpha()).headers)).toBe(401);
});

it("turns everybody away while it is off, and has every room and device again when it is back on", async () => {
  await restart("1");
  const { connect, book, publish, headers } = await setup({ registration: await forAlpha() });
  const pass = await publish(book.issue("session", Date.now()));
  await restart("0");
  expect((await request("/stream", pass)).status).toBe(503);
  expect(await register(headers)).toBe(503);
  // A room that is still open asks the directory, not the Worker's entry.
  const policy = async () => {
    const directory = await mf.getDurableObjectNamespace("DIRECTORY");
    return (directory.get(directory.idFromName("alpha")) as unknown as { policy(): Promise<{ enabled: boolean; budgetAvailable: boolean }> }).policy();
  };
  expect(await policy()).toMatchObject({ enabled: false, budgetAvailable: false });
  await restart("1");
  expect(await policy()).toMatchObject({ enabled: true, budgetAvailable: true });
  const { host } = await connect();
  const controller = await open("/stream", pass);
  expect(await controller.json()).toMatchObject({ kind: "stream" });
  expect(await host.json()).toMatchObject({ kind: "stream", passId: pass.passId });
});

const keys = { issuer: key(), ticket: key() };
it("is put up with public keys and no logs, and only with both keys", () => {
  expect(config(keys, true)).toMatchObject({
    name: "zeros-relay-alpha", preview_urls: false, observability: { enabled: false }, logpush: false, durable_objects: { code_update_strategy: { mode: "immediate" } },
    vars: { ENVIRONMENT: "alpha", ENABLED: "1", TICKET_PUBLIC_KEY: keys.ticket, ISSUER_KEY: keys.issuer },
  });
  expect(config(keys, false).vars.ENABLED).toBe("0");
  for (const wrong of [{ issuer: "", ticket: "" }, { ...keys, ticket: "" }, { issuer: keys.issuer, ticket: keys.issuer }])
    expect(() => config(wrong, true)).toThrow("needs both public keys");
});

it("has the keys that Alpha's server answers with", () => {
  const { vars } = config(JSON.parse(readFileSync(new URL("../deploy/alpha.json", import.meta.url), "utf8")), false);
  expect([vars.ISSUER_KEY, vars.TICKET_PUBLIC_KEY].every(value => /^[\w-]{43}$/.test(value))).toBe(true);
});

const own = { bindings: [{ name: "ENVIRONMENT", type: "plain_text", text: "alpha" }, { name: "ROOMS", type: "durable_object_namespace" }] };
it("replaces only an empty Worker or itself", () => {
  checkTarget({});
  checkTarget({ bindings: [], tail_consumers: null });
  checkTarget(own);
  for (const other of [
    { bindings: [{ name: "ENVIRONMENT", type: "plain_text", text: "staging" }] },
    { bindings: [{ name: "ROOMS", type: "durable_object_namespace" }] },
    { bindings: [...own.bindings, { name: "DATABASE", type: "d1" }] },
    { bindings: [...own.bindings, { name: "ISSUER_KEY", type: "secret_text" }] },
    { ...own, tail_consumers: [{ service: "other" }] },
  ]) expect(() => checkTarget(other)).toThrow("not Alpha's Relay");
});

const origin = `https://${NAME}.example-name.workers.dev`, account = "a".repeat(32), token = "test-token";
/** Cloudflare and the Relay behind it, as this one Worker's token sees them. */
function cloudflare(changed: { accounts?: unknown[]; subdomain?: unknown; settings?: unknown; answers?: number[] } = {}) {
  const deployed: { settings: ReturnType<typeof config>; env: NodeJS.ProcessEnv; bundle: string }[] = [], asked: string[] = [];
  const answers = [...changed.answers ?? []];
  const deps: Deps = {
    fetch: (async (url: string, init?: RequestInit) => {
      if (url.startsWith(origin)) {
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
  expect(await switchAlpha(true, keys, { RELAY_ALPHA_API_TOKEN: token, PATH: "/bin", GITHUB_TOKEN: "other" }, deps)).toBe(origin);
  expect(asked).toEqual(["/accounts", `/accounts/${account}/workers/workers/${NAME}`, `/accounts/${account}/workers/scripts/${NAME}/settings`]);
  const [{ settings, env, bundle }] = deployed;
  expect(settings).toEqual(config(keys, true));
  expect(env).toMatchObject({ CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, PATH: "/bin" });
  expect(env).not.toHaveProperty("GITHUB_TOKEN");
  expect(bundle + JSON.stringify(settings)).not.toContain(token);
  // The ordinary entry, which has no operator's routes.
  expect(bundle).not.toContain("x-argument");
  expect(await switchAlpha(false, keys, { RELAY_ALPHA_API_TOKEN: token }, deps)).toBe(origin);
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
    await expect(switchAlpha(true, keys, env, deps)).rejects.toThrow(said);
    expect(deployed).toEqual([]);
  }
  // An address that the packages have wrongly stops the Relay from being put up, never from being switched off.
  const named = cloudflare(), wrong = { ...keys, origin: "https://zeros-relay-alpha.other-name.workers.dev" };
  await expect(switchAlpha(true, wrong, env, named.deps)).rejects.toThrow("another address");
  expect(named.deployed).toEqual([]);
  expect(await switchAlpha(false, wrong, env, named.deps)).toBe(origin);
  expect(await switchAlpha(true, { ...keys, origin }, env, named.deps)).toBe(origin);
  const { deps, deployed, asked } = cloudflare({ answers: Array(200).fill(503) });
  await expect(switchAlpha(true, { issuer: "", ticket: "" }, env, deps)).rejects.toThrow("both public keys");
  await expect(switchAlpha(true, keys, {}, deps)).rejects.toThrow("RELAY_ALPHA_API_TOKEN is missing");
  expect([asked, deployed]).toEqual([[], []]);
  await expect(switchAlpha(true, keys, env, deps)).rejects.toThrow("doesn't answer as on");
});
