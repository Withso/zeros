import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { builtPlace } from "../../../../../../scripts/internal-release/place.mjs";

const API = "https://api-alpha.zeros.build", preview = "zd-1234abcd/12345678abcd";
const env = {
  ZEROS_PACKAGE_CHANNEL: "alpha", VITE_CONTROL_PLANE_URL: API, AUTH_AUDIENCE: API, AUTH_DESKTOP_CLIENT_ID: "client_desktop",
  AUTH_ISSUER: "https://api.workos.com/user_management/client_web", AUTH_JWKS_URL: "https://api.workos.com/sso/jwks/client_web",
};
if (process.platform === "win32") vi.setConfig({ testTimeout: 120_000 });
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });
/** The modules of a package for Alpha, or of a Dev one. */
function packaged(channel: "alpha" | null) {
  vi.resetModules();
  vi.stubGlobal("__ZEROS_CLI_PLACE__", channel && builtPlace(env));
}

it("builds a place in only for Alpha, with Alpha's own server and one sign-in application", () => {
  expect(builtPlace({})).toBeNull();
  expect(builtPlace(env)).toEqual({ place: "alpha", title: "Zeros Alpha", api: API, auth: { clientId: "client_desktop", issuer: env.AUTH_ISSUER, jwksUrl: env.AUTH_JWKS_URL, audience: API } });
  for (const change of [{ ZEROS_PACKAGE_CHANNEL: "production" }, { ZEROS_PACKAGE_CHANNEL: "constructor" }, { VITE_CONTROL_PLANE_URL: "https://api.zeros.build" }, { AUTH_AUDIENCE: "https://dev-api.zeros.build" },
    { AUTH_DESKTOP_CLIENT_ID: "" }, { AUTH_ISSUER: "https://elsewhere.example/user_management/client_web" }, { AUTH_JWKS_URL: "https://api.workos.com/sso/jwks/client_other" }])
    expect(() => builtPlace({ ...env, ...change })).toThrow();
});

it("signs a released program in at its own server, in a folder of its own, and never asks for a preview", async () => {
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
      if (url === API + "/v1/me") return Response.json({ user: { id: account } });
      return url.endsWith("/authorize/device") ? Response.json({ device_code: randomUUID(), user_code: "ABCD-EFGH", verification_uri: "https://example.authkit.app/device", interval: 5, expires_in: 300 })
        : Response.json({ fixture: true });
    } };
  const run = (...args: string[]) => withLastPreview(args, given => runCliAccount(given, deps as never), { home, say: line => lines.push(line) });
  expect(await run("login")).toBe(0);
  expect(asked[0]).toEqual({ url: "https://api.workos.com/user_management/authorize/device", body: JSON.stringify({ client_id: "client_desktop" }) });
  expect(asked[1]!.body).toContain("client_id=client_desktop");
  expect(asked.filter(({ url }) => !url.startsWith("https://api.workos.com/")).map(({ url }) => url)).toEqual([API + "/v1/me"]);
  expect(existsSync(join(home, ".zeros-cli-alpha", "last-preview"))).toBe(false);
  expect(readdirSync(home)).toEqual([".zeros-cli-alpha"]);
  expect(existsSync(join(home, ".zeros-cli-alpha", "alpha.sealed"))).toBe(true);
  expect(await run("whoami")).toBe(0);
  expect(await run("logout")).toBe(0);
  expect(lines).toEqual(expect.arrayContaining(["Signed in to Zeros Alpha.", "Zeros Alpha account " + account, "Signed out of Zeros Alpha."]));
  // Nor can anybody point it to one, or to another server.
  const before = asked.length;
  for (const named of [["--preview", preview], ["--preview", "alpha"], ["--preview=" + preview]]) expect(await run("whoami", ...named)).toBe(2);
  expect(await runCliAccount(["whoami", "--preview", preview], deps as never)).toBe(2);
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
  for (const text of alpha) expect(text).not.toMatch(/preview|Dev\b|<lease>| {2}\]|\[\]/);
  expect(alpha[2]).toContain("zeros host release [--this-computer-only] --profile <dir>");
  expect(alpha[2].split("\n")).toHaveLength(dev[2].split("\n").length);
  expect(alpha[4]).toBe("Expected host remove-room --relay <origin> --profile <folder> [--stored-unlock]");
  expect(alpha[6]).toContain("start the host once in a terminal to reserve a new room");
});
