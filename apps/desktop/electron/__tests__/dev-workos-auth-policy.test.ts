import { describe, expect, it } from "vitest";

import { devWorkOSConfigurationIssue, previewSignInAppBase } from "../dev-workos-auth-policy";
import type { DesktopAuthConfig } from "../workos-desktop-config";

const workos: DesktopAuthConfig = {
  provider: "workos",
  desktopClientId: "client_desktop_example",
  issuer: "https://api.workos.com/user_management/client_web_example",
  jwksUrl: "https://api.workos.com/sso/jwks/client_web_example",
  audience: "https://api-alpha.zeros.build",
};

describe("Zeros Dev WorkOS policy", () => {
  const owner = "a".repeat(24);
  const profile = {
    version: 1, owner, domain: "example.test", webClientId: "client_dev_web", desktopClientId: "client_dev_desktop",
    audience: "https://api-dev.example.test", appOrigin: `https://app-dev-${owner}.example.test`,
    apiOrigin: `https://api-dev-${owner}.example.test`, issuer: "https://api.workos.com/user_management/client_dev_web",
    jwksUrl: "https://api.workos.com/sso/jwks/client_dev_web",
  };
  // Zeros Dev no longer opens a desktop, so nothing may widen the Dev desktop
  // past Alpha: not a launcher-style profile, not an isolated instance.
  it("rejects a workspace Dev contract even when its former profile variables are present", () => {
    const workspace = {
      auth: { provider: "workos", desktopClientId: profile.desktopClientId, issuer: profile.issuer,
        jwksUrl: profile.jwksUrl, audience: profile.audience } as DesktopAuthConfig,
      appOrigin: profile.appOrigin, controlPlaneOrigin: profile.apiOrigin,
    };
    const env = { ZEROS_DEV_ENVIRONMENT: "local", ZEROS_DEV_AUTH_PROFILE: JSON.stringify(profile), ZEROS_ISOLATE: "1" };
    expect(devWorkOSConfigurationIssue({ ...workspace, ...({ localProfile: env.ZEROS_DEV_AUTH_PROFILE, isolated: true } as object) })).toBe("app_origin");
    expect(devWorkOSConfigurationIssue({ ...workspace, appOrigin: "https://app-alpha.zeros.build" })).toBe("control_plane_origin");
    expect(devWorkOSConfigurationIssue({ ...workspace, appOrigin: "https://app-alpha.zeros.build", controlPlaneOrigin: "https://api-alpha.zeros.build" })).toBe("audience");
  });

  it("accepts only the complete Alpha public-client boundary", () => {
    expect(
      devWorkOSConfigurationIssue({
        auth: workos,
        appOrigin: "https://app-alpha.zeros.build",
        controlPlaneOrigin: "https://api-alpha.zeros.build",
      }),
    ).toBeNull();
  });

  it("rejects a build without sign-in values", () => {
    expect(
      devWorkOSConfigurationIssue({
        auth: { provider: "none" },
        appOrigin: "https://app-alpha.zeros.build",
        controlPlaneOrigin: "https://api-alpha.zeros.build",
      }),
    ).toBe("provider");
  });

  it.each([
    ["production app", { appOrigin: "https://app.zeros.build" }, "app_origin"],
    [
      "production API",
      { controlPlaneOrigin: "https://api.zeros.build" },
      "control_plane_origin",
    ],
    [
      "production audience",
      { auth: { ...workos, audience: "https://api.zeros.build" } },
      "audience",
    ],
    [
      "mismatched WorkOS applications",
      {
        auth: {
          ...workos,
          jwksUrl: "https://api.workos.com/sso/jwks/client_other_web",
        },
      },
      "token_contract",
    ],
    [
      "a malformed Desktop Application id",
      { auth: { ...workos, desktopClientId: "desktop_example" } },
      "token_contract",
    ],
  ])("rejects %s", (_label, overrides, issue) => {
    expect(
      devWorkOSConfigurationIssue({
        auth: workos,
        appOrigin: "https://app-alpha.zeros.build",
        controlPlaneOrigin: "https://api-alpha.zeros.build",
        ...overrides,
      }),
    ).toBe(issue);
  });
});

describe("Zeros Dev preview WorkOS policy", () => {
  const devWeb = "client_01M8NWEJ557JGCGSVPW0PBSCK5";
  const devDesktop = "client_01M8NWR2XZFAHM8P6GFB08D96C";
  const auth: DesktopAuthConfig = {
    provider: "workos",
    desktopClientId: devDesktop,
    issuer: `https://api.workos.com/user_management/${devWeb}`,
    jwksUrl: `https://api.workos.com/sso/jwks/${devWeb}`,
    audience: "https://dev-api.zeros.build",
  };
  const preview = {
    auth,
    appOrigin: "https://dev-app.zeros.build",
    controlPlaneOrigin: "https://dev-api.zeros.build/p/zd-2/0123456789ab",
  };

  it.each([
    "https://dev-api.zeros.build/p/zd-1/0123456789ab",
    "https://dev-api.zeros.build/p/zd-99/0123456789ab",
    "https://dev-api.zeros.build/p/zd-ab12cd34/ffffffffffff",
  ])("accepts the pinned Dev clients behind preview base %s", (controlPlaneOrigin) => {
    expect(devWorkOSConfigurationIssue({ ...preview, controlPlaneOrigin })).toBeNull();
  });

  it.each([
    ["the bare preview router", { controlPlaneOrigin: "https://dev-api.zeros.build" }, "control_plane_origin"],
    ["a trailing slash", { controlPlaneOrigin: `${preview.controlPlaneOrigin}/` }, "control_plane_origin"],
    ["an extra path segment", { controlPlaneOrigin: `${preview.controlPlaneOrigin}/v1` }, "control_plane_origin"],
    ["a query", { controlPlaneOrigin: `${preview.controlPlaneOrigin}?lease=1` }, "control_plane_origin"],
    ["a slot numbered from zero", { controlPlaneOrigin: "https://dev-api.zeros.build/p/zd-0/0123456789ab" }, "control_plane_origin"],
    ["an upper-case lease", { controlPlaneOrigin: "https://dev-api.zeros.build/p/zd-2/0123456789AB" }, "control_plane_origin"],
    ["a short lease", { controlPlaneOrigin: "https://dev-api.zeros.build/p/zd-2/0123456789a" }, "control_plane_origin"],
    ["another host", { controlPlaneOrigin: "https://dev-api.example.test/p/zd-2/0123456789ab" }, "control_plane_origin"],
    ["a look-alike host", { controlPlaneOrigin: "https://dev-api.zeros.build.example.test/p/zd-2/0123456789ab" }, "control_plane_origin"],
    ["plain HTTP", { controlPlaneOrigin: "http://dev-api.zeros.build/p/zd-2/0123456789ab" }, "control_plane_origin"],
    ["credentials", { controlPlaneOrigin: "https://user@dev-api.zeros.build/p/zd-2/0123456789ab" }, "control_plane_origin"],
    ["the Alpha API", { controlPlaneOrigin: "https://api-alpha.zeros.build" }, "control_plane_origin"],
    ["a preview base with the Alpha app", { appOrigin: "https://app-alpha.zeros.build" }, "control_plane_origin"],
    ["another app host", { appOrigin: "https://dev-app.example.test" }, "app_origin"],
    ["the Alpha audience", { auth: { ...auth, audience: "https://api-alpha.zeros.build" } }, "audience"],
    ["a preview-base audience", { auth: { ...auth, audience: preview.controlPlaneOrigin } }, "audience"],
    ["Alpha's WorkOS clients with the Dev origins", { auth: { ...auth, desktopClientId: "client_desktop_example", issuer: "https://api.workos.com/user_management/client_web_example", jwksUrl: "https://api.workos.com/sso/jwks/client_web_example" } }, "token_contract"],
    ["another desktop client", { auth: { ...auth, desktopClientId: "client_desktop_example" } }, "token_contract"],
    ["another web client", { auth: { ...auth, issuer: "https://api.workos.com/user_management/client_web_example", jwksUrl: "https://api.workos.com/sso/jwks/client_web_example" } }, "token_contract"],
    ["a mismatched JWKS client", { auth: { ...auth, jwksUrl: "https://api.workos.com/sso/jwks/client_web_example" } }, "token_contract"],
    ["swapped Dev clients", { auth: { ...auth, desktopClientId: devWeb, issuer: `https://api.workos.com/user_management/${devDesktop}`, jwksUrl: `https://api.workos.com/sso/jwks/${devDesktop}` } }, "token_contract"],
    ["an issuer outside WorkOS", { auth: { ...auth, issuer: `https://identity.example.test/user_management/${devWeb}` } }, "token_contract"],
  ])("rejects %s", (_label, overrides, issue) => {
    expect(devWorkOSConfigurationIssue({ ...preview, ...overrides })).toBe(issue);
  });

  it("keeps the Alpha boundary when the Dev clients arrive with Alpha origins", () => {
    expect(devWorkOSConfigurationIssue({
      auth: { ...auth, audience: "https://api-alpha.zeros.build" },
      appOrigin: "https://app-alpha.zeros.build",
      controlPlaneOrigin: "https://dev-api.zeros.build/p/zd-2/0123456789ab",
    })).toBe("control_plane_origin");
  });
});

describe("Zeros Dev preview sign-in app base", () => {
  it("names only the validated preview's own lease on the Dev app host", () => {
    expect(previewSignInAppBase("https://dev-app.zeros.build", "https://dev-api.zeros.build/p/zd-2/0123456789ab"))
      .toBe("https://dev-app.zeros.build/p/zd-2/0123456789ab");
    for (const [app, api] of [
      ["https://app-alpha.zeros.build", "https://dev-api.zeros.build/p/zd-2/0123456789ab"],
      ["https://dev-app.zeros.build", "https://api-alpha.zeros.build"],
      ["https://dev-app.zeros.build", "https://dev-api.zeros.build/p/zd-2/0123456789ab/"],
      ["https://dev-app.zeros.build", "https://dev-api.example.test/p/zd-2/0123456789ab"],
      ["https://dev-app.zeros.build/", "https://dev-api.zeros.build/p/zd-2/0123456789ab"],
    ]) expect(previewSignInAppBase(app!, api!)).toBeNull();
  });
});
