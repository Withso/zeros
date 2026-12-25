import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { builtPlace } from "../../../../../../scripts/internal-release/place.mjs";

const API = "https://api-alpha.zeros.build", preview = "zd-1234abcd/12345678abcd";
const RELAY = "https://zeros-relay-alpha.example.workers.dev";
const env = {
  ZEROS_PACKAGE_CHANNEL: "alpha", VITE_CONTROL_PLANE_URL: API, AUTH_AUDIENCE: API, AUTH_DESKTOP_CLIENT_ID: "client_desktop",
  AUTH_ISSUER: "https://api.workos.com/user_management/client_web", AUTH_JWKS_URL: "https://api.workos.com/sso/jwks/client_web",
};
const PRODUCTION = "https://api.zeros.build", OWN = "https://relay.zeros.build";
const SIGN_IN = "https://auth-api.zeros.build";
const production = { ...env, ZEROS_PACKAGE_CHANNEL: "production", VITE_CONTROL_PLANE_URL: PRODUCTION, AUTH_AUDIENCE: PRODUCTION,
  AUTH_ISSUER: SIGN_IN + "/user_management/client_web", AUTH_JWKS_URL: SIGN_IN + "/sso/jwks/client_web" };
if (process.platform === "win32") vi.setConfig({ testTimeout: 120_000 });
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });
/** The modules of a package for Alpha, for Production, or of a Dev one. */
function packaged(channel: "alpha" | "production" | null) {
  vi.resetModules();
  vi.stubGlobal("__ZEROS_CLI_PLACE__", channel && (channel === "alpha" ? builtPlace(env, RELAY) : builtPlace(production, OWN)));
}

it("builds a place in only for Alpha and Production, each with its own server and one sign-in application", () => {
  expect(builtPlace({})).toBeNull();
  expect(builtPlace(env, RELAY)).toEqual({ place: "alpha", title: "Zeros Alpha", api: API, auth: { clientId: "client_desktop", issuer: env.AUTH_ISSUER, jwksUrl: env.AUTH_JWKS_URL, audience: API }, relay: RELAY,
    packages: "https://github.com/Withso/zeros/releases/download/zeros-alpha/" });
  expect(builtPlace(production, OWN)).toEqual({ place: "production", title: "Zeros", api: PRODUCTION, auth: { clientId: "client_desktop", issuer: production.AUTH_ISSUER, jwksUrl: production.AUTH_JWKS_URL, audience: PRODUCTION }, relay: OWN,
    packages: "https://github.com/Withso/zeros/releases/download/zeros/" });
  // Neither takes anything of the other.
  for (const [mixed, relay] of [[{ ...production, VITE_CONTROL_PLANE_URL: API }, OWN], [{ ...production, AUTH_AUDIENCE: API }, OWN], [{ ...production, AUTH_ISSUER: env.AUTH_ISSUER, AUTH_JWKS_URL: env.AUTH_JWKS_URL }, OWN],
    [{ ...env, AUTH_ISSUER: production.AUTH_ISSUER, AUTH_JWKS_URL: production.AUTH_JWKS_URL }, RELAY], [{ ...production, AUTH_ISSUER: production.AUTH_ISSUER.replace("auth-api.", "auth-api-") }, OWN], [production, RELAY], [env, OWN],
    [production, OWN + "/"], [production, "https://relay.zeros.build.example.org"], [production, "http://relay.zeros.build"], [production, ""]] as const) expect(() => builtPlace(mixed, relay)).toThrow();
  for (const change of [{ ZEROS_PACKAGE_CHANNEL: "production" }, { ZEROS_PACKAGE_CHANNEL: "constructor" }, { VITE_CONTROL_PLANE_URL: "https://api.zeros.build" }, { AUTH_AUDIENCE: "https://dev-api.zeros.build" },
    { AUTH_DESKTOP_CLIENT_ID: "" }, { AUTH_ISSUER: "https://elsewhere.example/user_management/client_web" }, { AUTH_JWKS_URL: "https://api.workos.com/sso/jwks/client_other" },
  ]) expect(() => builtPlace({ ...env, ...change }, RELAY)).toThrow();
  for (const relay of ["", "https://zeros-relay-staging.example.workers.dev", RELAY + "/", RELAY.replace("https", "http")]) expect(() => builtPlace(env, relay)).toThrow("no address");
});

async function signsIn(machines: () => Response) {
  packaged("alpha");
  const { withLastPreview } = await import("../../../cli-last-preview"), { runCliAccount } = await import("../../../cli-account");
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "cli-place-")), account = randomUUID(), lines: string[] = [], asked: { url: string; body: string }[] = [];
  onTestFinished(() => rmSync(home, { force: true, recursive: true }));
  const session = { providerSubject: "fixture", email: "tester@example.invalid", sessionId: "synthetic", accessToken: randomUUID(), refreshToken: randomUUID(),
    expiresAt: Date.now() + 300_000, name: null, clientKind: "desktop" as const, authenticationMethod: null };
  const deps = { home, out: (line: string) => lines.push(line), secret: async () => "synthetic phrase for tests", wait: async () => {},
    client: { verifyIssuedSession: async () => session, refresh: vi.fn() },
    send: async (url: string, init: RequestInit) => {
      asked.push({ url, body: String(init.body ?? "") });
      if (url === API + "/v1/auth/sessions/end-current") return new Response(null, { status: 204 });
      if (url === API + "/v1/remote-hosts/machines") return machines();
      if (url === API + "/v1/me") return Response.json({ user: { id: account } });
      return url.endsWith("/authorize/device") ? Response.json({ device_code: randomUUID(), user_code: "ABCD-EFGH", verification_uri: "https://example.authkit.app/device", interval: 5, expires_in: 300 })
        : Response.json({ fixture: true });
    } };
  const run = (...args: string[]) => withLastPreview(args, given => runCliAccount(given, deps as never), { home, say: line => lines.push(line) });
  return { home, account, lines, asked, run, direct: (...args: string[]) => runCliAccount(args, deps as never), at: () => asked.flatMap(({ url }) => url.startsWith(API) ? [url.slice(API.length)] : []) };
}

it("signs a released program in at its own server, in a folder of its own, and never asks for a preview", async () => {
  const { home, account, lines, asked, run, direct, at } = await signsIn(() => Response.json({ machines: [] }));
  expect(await run("login")).toBe(0);
  expect(asked[0]).toEqual({ url: "https://api.workos.com/user_management/authorize/device", body: JSON.stringify({ client_id: "client_desktop" }) });
  expect(asked[1]!.body).toContain("client_id=client_desktop");
  expect(asked.every(({ url }) => url.startsWith(API + "/") || url.startsWith("https://api.workos.com/"))).toBe(true);
  expect(at()).toEqual(["/v1/me", "/v1/remote-hosts/machines"]);
  expect(existsSync(join(home, ".zeros-cli-alpha", "last-preview"))).toBe(false);
  expect(readdirSync(home)).toEqual([".zeros-cli-alpha"]);
  expect(existsSync(join(home, ".zeros-cli-alpha", "alpha.sealed"))).toBe(true);
  expect(await run("whoami")).toBe(0);
  expect(await run("logout")).toBe(0);
  expect(lines).toEqual(expect.arrayContaining(["Signed in to Zeros Alpha.", "Zeros Alpha account " + account, "Signed out of Zeros Alpha."]));
  // Nor can anybody point it to one, or to another server.
  const before = asked.length;
  for (const named of [["--preview", preview], ["--preview", "alpha"], ["--preview=" + preview]]) expect(await run("whoami", ...named)).toBe(2);
  expect(await direct("whoami", "--preview", preview)).toBe(2);
  expect(asked).toHaveLength(before);
  expect(lines.join("\n").replaceAll("Unknown option --preview.", "")).not.toMatch(/preview|\bDev\b/i);
});

it.each([[null, preview], ["alpha", "alpha"]] as const)("runs a mirror's service with the place it was enabled for (%s)", async (channel, lease) => {
  packaged(channel);
  const { mirrorServiceChildArgs } = await import("../mirror-service"), { withLastPreview } = await import("../../../cli-last-preview");
  const given = mirrorServiceChildArgs({ launcher: "/zeros.cjs", workspaceId: "w", folder: "/f", lease } as never), said: string[] = [];
  const run = vi.fn(async (_args: string[]) => 0);
  expect(await withLastPreview(given.slice(given.indexOf("connect")), run, { home: "/none", say: line => said.push(line) })).toBe(0);
  // In this order: `connect --cloud` reads its options by position.
  expect(run.mock.calls[0]![0].slice(0, 7)).toEqual(["connect", "--cloud", "w", "--preview", lease, "--folder", "/f"]);
  expect(said).toEqual([]);
});

it("signs somebody who may not connect computers out again, says so and keeps nothing", async () => {
  const refused = await signsIn(() => Response.json({ error: { code: "remote_machines_not_available", message: "no" } }, { status: 403 }));
  expect(await refused.run("login")).toBe(1);
  expect(refused.lines.at(-1)).toBe("Your account can't connect computers yet.");
  expect(refused.at().at(-1)).toBe("/v1/auth/sessions/end-current");
  expect(readdirSync(refused.home, { recursive: true, encoding: "utf8" }).filter(name => /sealed|key/.test(name))).toEqual([]);
  expect(await refused.run("whoami")).not.toBe(0);
  // Any other answer says nothing about the person.
  for (const answer of [() => new Response(null, { status: 503 }), () => Response.json({ error: { code: "forbidden" } }, { status: 403 })]) expect(await (await signsIn(answer)).run("login")).toBe(0);
});

it("asks for a login's phrase only while no key of it is stored", async () => {
  const { home, lines, run } = await signsIn(() => Response.json({ machines: [] }));
  const { runCliAccount } = await import("../../../cli-account"), store = process.platform === "win32" ? { platform: "win32" as const, dpapi: (_: "Protect" | "Unprotect", data: Buffer) => Buffer.from(data.map(byte => byte ^ 0x5a)) } : { platform: "linux" as const, exists: () => false }, phrase = "synthetic phrase for tests";
  const secret = vi.fn(async () => phrase), key = (verb: string) => runCliAccount(["login", "unlock-key", verb, "--preview", "alpha"], { home, store, secret, out: () => {} });
  expect(await run("login")).toBe(0);
  expect(await key("store")).toBe(0);
  secret.mockClear();
  const whoami = () => runCliAccount(["whoami", "--preview", "alpha"], { home, store, secret, out: line => lines.push(line), send: async () => new Response(null, { status: 503 }) });
  expect(await whoami()).toBe(1);
  expect(lines.at(-1)).toMatch(/temporarily unavailable/);
  expect(secret).not.toHaveBeenCalled();
  expect(await key("remove")).toBe(0);
  secret.mockClear();
  await whoami();
  expect(secret).toHaveBeenCalledOnce();
});

it("tells people of a released program nothing about previews, and a Dev one as before", async () => {
  const words = async () => {
    const [device, link, enrollment, relay, mirror, marker] = await Promise.all([import("../../../cli-device"), import("../../../cli-file-link"), import("../enrollment-cli"), import("../relay-host"), import("../mirror-service"), import("../service-marker")]);
    return [device.MACHINE_USAGE, link.FILE_LINK_USAGE, enrollment.ENROLLMENT_USAGE, relay.RELAY_HOST_USAGE, relay.RELAY_REMOVE_USAGE, mirror.MIRROR_SERVICE_USAGE,
      marker.serviceStopReason(relay.RELAY_ROOM_GONE_EXIT, "/p").clear];
  };
  packaged(null);
  const dev = await words();
  for (const text of dev) expect(text).toContain("--preview");
  packaged("alpha");
  const alpha = await words();
  const { SETUP_USAGE } = await import("../setup");
  expect(SETUP_USAGE).toBe("Usage: zeros setup [--profile <folder>]");
  for (const text of alpha) expect(text).not.toMatch(/preview|Dev\b|<lease>|--relay| {2}\]|\[\]/);
  expect(alpha[2]).toContain("zeros host release [--this-computer-only] --profile <dir>");
  expect(alpha[2].split("\n")).toHaveLength(dev[2].split("\n").length);
  expect(alpha[4]).toBe("Expected host remove-room --profile <folder> [--stored-unlock]");
  expect(alpha[6]).toContain("start the host once in a terminal to reserve a new room");
});

it("starts a released host over its own Relay, and takes no other", async () => {
  packaged("alpha");
  const { withLastPreview } = await import("../../../cli-last-preview"), { relayEndpoint } = await import("../../../../electron/remote-hosts/relay-target");
  const said: string[] = [], typed = async (...args: string[]) => {
    let got: string[] | undefined;
    const code = await withLastPreview(args, async given => { got = given; return 0; }, { say: line => said.push(line) });
    return got ?? code;
  };
  const relay = ["--relay", RELAY], here = ["--preview", "alpha"], at = ["--profile", "/p"];
  expect(await typed("host", "start", ...at, "--terminal")).toEqual(["host", "start", ...relay, ...at, "--terminal", ...here]);
  expect(await typed("host", "remove-room", ...at)).toEqual(["host", "remove-room", ...relay, ...at, ...here]);
  expect(await typed("host", "service", "enable", ...at)).toEqual(["host", "service", "enable", ...relay, ...at]);
  expect(await typed("setup")).toEqual(["setup", ...relay, ...here]);
  // As a service starts its host.
  expect(await typed("host", "start", ...relay, ...at, "--stored-unlock")).toEqual(["host", "start", ...relay, ...at, "--stored-unlock", ...here]);
  for (const args of [["host", "init", ...at], ["host", "status", ...at], ["host", "invite", ...at], ["host", "service", "status", ...at], ["--help"]]) expect(await typed(...args)).toEqual(args);
  for (const other of [["--relay", "https://zeros-relay-alpha.elsewhere.workers.dev"], ["--relay", "http://127.0.0.1:8787"], ["--relay=" + RELAY], ["--relay"]]) expect(await typed("host", "start", ...at, ...other)).toBe(2);
  expect(said).toEqual(Array(4).fill("Unknown option --relay."));
  expect(relayEndpoint({ account: { origin: RELAY } })).toEqual({ environment: "alpha", origin: RELAY });
  for (const target of [{ account: { origin: "https://zeros-relay-staging.example.workers.dev" } }, { account: { origin: "http://127.0.0.1:8787" } }, { port: 8787 }, {}]) expect(() => relayEndpoint(target)).toThrow("relay-unavailable");
  packaged(null);
  const dev = await import("../../../../electron/remote-hosts/relay-target");
  expect(dev.relayEndpoint({ account: { origin: "http://127.0.0.1:8787" } }).environment).toBe("staging");
  expect(() => dev.relayEndpoint({ account: { origin: RELAY } })).toThrow();
});

it("keeps what a released Production program holds apart from Alpha's, and meets its Relay as Production", async () => {
  packaged("production");
  const place = await import("../../../cli-place"), { relayEndpoint } = await import("../../../../electron/remote-hosts/relay-target");
  expect([place.SERVER_TITLE, place.ACCOUNT_RELAY, place.isPlace("production"), place.isPlace("alpha")]).toEqual(["Zeros", "production", true, false]);
  expect(relayEndpoint({ account: { origin: OWN } })).toEqual({ environment: "production", origin: OWN });
  expect(() => relayEndpoint({ account: { origin: RELAY } })).toThrow();
});

it.each([["production", ".local-zeros", ".zeros-cli"], ["alpha", ".local-zeros-alpha", ".zeros-cli-alpha"], [null, ".local-zeros-dev", ".zeros-cli-dev"]] as const)(
  "keeps the names of its folders for good (%s)", async (channel, install, cli) => {
    packaged(channel);
    const place = await import("../../../cli-place");
    expect([place.INSTALL_FOLDER, place.CLI_FOLDER]).toEqual([install, cli]);
  });

it.each([["production", "https://auth.zeros.build/device", "https://example.authkit.app/device"], ["alpha", "https://example.authkit.app/device", "https://auth.zeros.build/device"]] as const)(
  "signs a program of %s in at its own address, and names no other page for the code", async (channel, page, other) => {
    packaged(channel);
    const { runCliAccount } = await import("../../../cli-account"), signIn = channel === "production" ? SIGN_IN : "https://api.workos.com";
    const home = mkdtempSync(join(realpathSync.native(tmpdir()), "cli-place-"));
    onTestFinished(() => rmSync(home, { force: true, recursive: true }));
    const login = async (verification_uri: string) => {
      const asked: string[] = [], lines: string[] = [];
      await runCliAccount(["login", "--preview", channel], { home, out: (line: string) => lines.push(line), secret: async () => "synthetic phrase for tests", wait: async () => {},
        send: async (url: string) => { asked.push(url); return url.endsWith("/authorize/device")
          ? Response.json({ device_code: randomUUID(), user_code: "ABCD-EFGH", verification_uri, interval: 5, expires_in: 300 }) : new Response(null, { status: 400 }); } } as never).catch(() => {});
      return { asked, named: lines.some(line => line.includes(verification_uri)) };
    };
    expect(await login(page)).toMatchObject({ asked: [signIn + "/user_management/authorize/device", signIn + "/user_management/authenticate"], named: true });
    expect(await login(other)).toEqual({ asked: [signIn + "/user_management/authorize/device"], named: false });
  });
