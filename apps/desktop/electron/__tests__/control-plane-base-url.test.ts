import { afterEach, describe, expect, it, vi } from "vitest";

const mode = vi.hoisted(() => ({ IS_DEV: true }));
vi.mock("../runtime-mode", () => mode);

const { controlPlaneBaseUrl, resolveWorkOSDesktopAccountId } = await import("../workos-desktop-account");

const prior = { control: process.env.ZEROS_CONTROL_PLANE_URL, vite: process.env.VITE_CONTROL_PLANE_URL };
const preview = "https://dev-api.zeros.build/p/zd-2/0123456789ab";

afterEach(() => {
  mode.IS_DEV = true;
  vi.unstubAllGlobals();
  for (const [name, value] of [["ZEROS_CONTROL_PLANE_URL", prior.control], ["VITE_CONTROL_PLANE_URL", prior.vite]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function base(value: string): string {
  process.env.ZEROS_CONTROL_PLANE_URL = value;
  return controlPlaneBaseUrl();
}

describe("the desktop control-plane base", () => {
  it.each([
    ["https://api-alpha.zeros.build", "https://api-alpha.zeros.build"],
    ["https://api-alpha.zeros.build/", "https://api-alpha.zeros.build"],
    ["http://127.0.0.1:8080/", "http://127.0.0.1:8080"],
  ])("keeps the origin %s exactly as before", (value, expected) => {
    expect(base(value)).toBe(expected);
  });

  it.each([preview, `${preview}/`, "https://dev-api.zeros.build/p/zd-ab12cd34/ffffffffffff"])(
    "accepts a Dev desktop's Zeros Dev preview router base %s without a trailing slash",
    (value) => {
      expect(base(value)).toBe(value.replace(/\/$/, ""));
    },
  );

  it.each([
    `${preview}/v1`,
    `${preview}?lease=1`,
    `${preview}#lease`,
    "https://user@dev-api.zeros.build/p/zd-2/0123456789ab",
    "http://dev-api.zeros.build/p/zd-2/0123456789ab",
    "https://dev-api.zeros.build/p/zd-0/0123456789ab",
    "https://dev-api.zeros.build/p/zd-2/0123456789AB",
    "https://dev-api.example.test/p/zd-2/0123456789ab",
    "https://dev-api.zeros.build.example.test/p/zd-2/0123456789ab",
    "https://api-alpha.zeros.build/p/zd-2/0123456789ab",
    "https://api.zeros.build/prefix",
  ])("still refuses %s", (value) => {
    expect(() => base(value)).toThrow("The control-plane URL is invalid");
  });

  it("refuses a preview base outside a Dev desktop", () => {
    mode.IS_DEV = false;
    expect(() => base(preview)).toThrow("The control-plane URL is invalid");
    expect(base("https://api.zeros.build/")).toBe("https://api.zeros.build");
  });

  it("resolves the account under the preview's router path", async () => {
    process.env.ZEROS_CONTROL_PLANE_URL = preview;
    const fetcher = vi.fn(async (_url: string) => Response.json({ user: { id: "00000000-0000-4000-8000-000000000001" } }));
    await resolveWorkOSDesktopAccountId("access-token", fetcher as unknown as typeof fetch).catch(() => undefined);
    expect(fetcher.mock.calls[0]?.[0]).toBe(`${preview}/v1/me`);
  });
});
