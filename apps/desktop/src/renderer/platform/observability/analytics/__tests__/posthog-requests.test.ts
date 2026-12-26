// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://app.invalid/Users/a-person/Applications/Zeros.app/dist/index.html" }
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/renderer/config/release-channel", () => ({ CHANNEL: "stable" }));
vi.mock("@/renderer/platform/runtime", () => ({
  isLocalDevelopment: () => false,
  isElectron: () => true,
  nativeInvoke: async () => ({ runtimeMode: "prod", version: "1.2.3", platform: "darwin", arch: "arm64" }),
}));
vi.mock("../consent", () => ({ isAnalyticsOptedOut: () => false, setAnalyticsOptedOut: vi.fn() }));
vi.mock("@/renderer/platform/personal-preferences", () => ({ subscribePreferenceCache: vi.fn() }));

const KEY = "phc_synthetic_project";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
  localStorage.clear();
});

function readable(body: unknown): string {
  if (typeof body !== "string") return "";
  if (!body.startsWith("data=")) return body;
  return atob(decodeURIComponent(body.slice("data=".length)));
}

describe("what the usage library sends by itself", () => {
  it.each([
    ["a new install", undefined],
    ["an install that kept its first address", { $initial_person_info: { r: "$direct", u: location.href } }],
  ])("doesn't say where the app lies on this computer, on %s", async (_case, kept) => {
    if (kept) localStorage.setItem(`ph_${KEY}_posthog`, JSON.stringify({ distinct_id: "someone", ...kept }));
    vi.stubEnv("VITE_POSTHOG_KEY_PROD", KEY);
    const sent: { url: string; body: string }[] = [];
    vi.stubGlobal("fetch", async (url: string, options?: RequestInit) => {
      sent.push({ url: String(url), body: readable(options?.body) });
      return new Response("{}");
    });
    const { initAnalytics, capture, captureException } = await import("../posthog");
    await initAnalytics();
    capture("workspace_opened", { is_worktree: true });
    captureException(new Error("Something failed"));
    const bodies = (part: string) => sent.filter(({ url }) => url.includes(part)).map(({ body }) => body).join("\n");
    await vi.waitFor(() => {
      expect(bodies("/flags/")).toContain(KEY);
      expect(bodies("/e/")).toContain("workspace_opened");
      expect(bodies("/e/")).toContain("Something failed");
    }, { timeout: 10_000 });
    if (kept) expect(bodies("/flags/")).toContain("someone");
    expect(sent.map(({ url, body }) => url + body).join("\n")).not.toMatch(/a-person|Zeros\.app/);
  }, 15_000);
});
