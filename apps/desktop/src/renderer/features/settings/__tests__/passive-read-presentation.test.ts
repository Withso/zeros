import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { CloudGithubConnectionStatus } from "@zeros/protocol/cloud-github-connection";
import { cloudGithubRepositoryPageCache } from "../../../platform/cloud-github-connection";

const cloud = vi.hoisted(() => ({ data: undefined as CloudGithubConnectionStatus | undefined }));

vi.mock("react", async original => ({ ...await original<typeof import("react")>(), useLayoutEffect: () => {} }));
vi.mock("../../../platform/runtime", async original => ({ ...await original<typeof import("../../../platform/runtime")>(), useNativeRuntime: () => ({ ready: true }), isNativeRuntime: () => true }));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridgeStatus: () => "connected" }));
vi.mock("../../../state/store", async original => ({
  ...await original<typeof import("../../../state/store")>(), useWorkspaceDispatch: () => vi.fn(),
}));
vi.mock("../../../shared/ui/primitives/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => children,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => children,
  PopoverContent: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../../../state/use-cached-read", () => ({
  useCachedRead: (cache: unknown) => {
    const data = cache === cloudGithubRepositoryPageCache ? { repositories: [] } : cloud.data;
    return { data, error: data ? undefined : new Error("temporary read failure"),
      loading: false, refreshing: false, refresh: () => {} };
  },
}));
import { ProviderInformation } from "../provider-information";
import { CloudGithubSection } from "../cloud-github-section";
import { CloudRepositoryPicker } from "../cloud-repository-picker";
import { GitHubSection } from "../github-section";

it.each(["claude", "codex", "cursor"] as const)("keeps the first %s usage failure quiet while recovery is pending", provider => {
  const html = renderToStaticMarkup(createElement(ProviderInformation, {
    provider, connected: true, method: "account", status: undefined, surfaceActive: true,
  }));
  expect(html).not.toContain("Usage is unavailable right now");
  expect(html).toContain("Loading usage limits");
});
it("does not flash a GitHub integration error for an organization's first failed refresh", () => {
  const html = renderToStaticMarkup(createElement(CloudGithubSection, {
    userId: "member", organizationId: "organization", surfaceActive: true,
  }));
  expect(html).not.toContain("temporary read failure");
  expect(html).not.toContain('role="alert"');
});
it("does not flash a Local GitHub connection error on the first failed refresh", () => {
  const html = renderToStaticMarkup(createElement(GitHubSection));
  expect(html).not.toContain("Couldn’t load GitHub authentication settings");
});
it.each([undefined, true] as const)("shows only eligible Cloud GitHub controls (fixtureOnly=%s)", fixtureOnly => {
  cloud.data = {
    generation: "a".repeat(64), selectedMethod: "github-app", appAvailable: true, fixtureOnly, installUrl: null,
    methods: { "github-app": { configured: true, health: "connected", login: "fixture" },
      pat: { configured: false, health: "not-connected" } },
  };
  try {
    const html = renderToStaticMarkup(createElement(CloudGithubSection, {
      userId: "member", organizationId: "organization", surfaceActive: true,
    }));
    expect(html).toContain("Reconnect");
    expect(html).toContain("Disconnect");
    expect(html.includes("Personal Access Token")).toBe(!fixtureOnly);
    expect(html.includes("Grant Zeros access in GitHub")).toBe(!fixtureOnly);
  } finally {
    cloud.data = undefined;
  }
});

it.each([
  { fixtureOnly: undefined, requiresRepositoryConfiguration: true, showsRepositories: true },
  { fixtureOnly: true, requiresRepositoryConfiguration: true, showsRepositories: false },
  { fixtureOnly: true, requiresRepositoryConfiguration: false, showsRepositories: true },
] as const)("shows eligible Cloud repositories (%o)", ({ fixtureOnly, requiresRepositoryConfiguration, showsRepositories }) => {
  cloud.data = {
    generation: "a".repeat(64), selectedMethod: "github-app", appAvailable: true, fixtureOnly, installUrl: null,
    methods: { "github-app": { configured: true, health: "connected", login: "fixture" },
      pat: { configured: false, health: "not-connected" } },
  };
  try {
    const html = renderToStaticMarkup(createElement(CloudRepositoryPicker, {
      userId: "member", organizationId: "organization",
      requiresRepositoryConfiguration,
    }));
    expect(html.includes("Cloud Environment settings")).toBe(!showsRepositories);
    expect(html.includes("Search repositories on this page")).toBe(showsRepositories);
  } finally {
    cloud.data = undefined;
  }
});
