// @vitest-environment jsdom
// Repository views on the Customize page: the Used in switch on each row
// (D83), a checkout on this Mac matched to its GitHub repository (D84) and
// Used in for your own servers (D85).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openUsedIn } from "./mcp-drawer-helpers";

const ORG = "11111111-1111-4111-8111-111111111111";
const NOTION = "66666666-6666-4666-8666-666666666666", SENTRY = "77777777-7777-4777-8777-777777777777";
const LINEAR = "88888888-8888-4888-8888-888888888888", REPO = "99999999-9999-4999-8999-999999999999";

const fixture = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  role: "admin",
  personal: false,
  repositories: (async () => []) as (key: string) => Promise<{ value: string; label: string }[]>,
  choices: [] as unknown[][],
  failUsedIn: false,
  projects: [] as Record<string, unknown>[],
  /** This computer Used in, as the Local engine reads it (null: not in zeros.db). */
  localOff: null as Map<string, Set<string>> | null,
  localSets: [] as Array<{ name: string; repoRoots: readonly string[]; used: boolean }>,
  /** This computer's servers, as settings list them. */
  localServers: [{ name: "postgres", command: "pg" }] as Record<string, unknown>[],
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));
vi.mock("../../../config/release-channel", async (original) => ({
  ...await original<typeof import("../../../config/release-channel")>(),
  isFeatureEnabled: () => false,
}));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridge: () => null, useBridgeStatus: () => "connected" }));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({ ...await original<object>(), toast: fixture.toast }));
vi.mock("../../settings/use-settings", async (original) => ({
  ...await original<typeof import("../../settings/use-settings")>(),
  useSettingsLayer: () => ({ layer: { doc: { mcp: { servers: fixture.localServers } } }, loading: false, error: null }),
}));
vi.mock("../../../state/use-projects", async (original) => ({
  ...await original<typeof import("../../../state/use-projects")>(),
  useProjects: () => ({ projects: fixture.projects }),
}));
vi.mock("../customize-extensions", () => ({ CustomizeExtensionsSection: () => null }));
vi.mock("../customize/mcp-view-sources", async (original) => ({
  ...await original<typeof import("../customize/mcp-view-sources")>(),
  // As the real one: the change is read back before it resolves.
  useLocalUsedIn: () => fixture.localOff ? {
    off: fixture.localOff,
    set: async (input: { name: string; repoRoots: readonly string[]; used: boolean }) => {
      fixture.localSets.push(input);
      const next = new Map(fixture.localOff);
      for (const root of input.repoRoots) {
        const names = new Set(next.get(root) ?? []);
        if (input.used) names.delete(input.name.toLowerCase()); else names.add(input.name.toLowerCase());
        next.set(root, names);
      }
      fixture.localOff = next;
    },
  } : null,
}));
vi.mock("../customize/mcp-logo-file", async (original) => {
  const { pngLogo } = await import("./mcp-custom-logo-fixture");
  return { ...await original<object>(), mcpLogoFromFile: async () => pngLogo() };
});
vi.mock("../../auth/use-auth", () => ({ useAuth: () => ({ status: "authenticated", startBrowserSignIn: async () => ({ ok: true }) }) }));
vi.mock("../../team/team-store", async (original) => ({
  ...await original<typeof import("../../team/team-store")>(),
  useActiveOrganization: () => fixture.personal
    ? { id: "local-personal", name: "Local", slug: "local", role: "owner", isPersonal: true, logo: null }
    : { id: ORG, name: "Acme", slug: "acme", role: fixture.role, isPersonal: false, logo: null },
  useTeams: () => ({ me: null, presentation: null, status: "ready", error: null, reload: async () => null }),
}));
vi.mock("../../agent/cloud-failure-navigation", () => ({
  cloudMcpRecoverySnapshot: () => null,
  subscribeCloudMcpRecovery: () => () => {},
  consumeCloudMcpRecovery: () => {},
}));
vi.mock("../mcp-cloud-api", async () => {
  const { KeyedAsyncCache } = await import("../../../shared/lib/keyed-async-cache");
  const cache = new KeyedAsyncCache<Record<string, unknown>[]>(8);
  return {
    cloudMcpCache: cache,
    cloudMcpKey: (organizationId: string, placement = "local") => `key:${organizationId}:${placement}`,
    readCloudMcp: async () => fixture.rows,
    readCloudMcpRepositories: (key: string) => fixture.repositories(key),
    probeCloudMcp: () => new Promise(() => {}),
    startCloudMcpAuth: () => new Promise(() => {}),
    cancelCloudMcpAuth: async () => {},
    cloudMcpAuthStatus: async () => ({ status: "pending" }),
    saveCloudMcp: vi.fn(),
    setCloudMcpLogo: vi.fn(async () => null),
    removeCloudMcp: vi.fn(),
    setCloudMcpUse: async (...args: unknown[]) => { fixture.choices.push(["use", ...args]); return {}; },
    // As the real one: the saved choices go into the cached list.
    setCloudMcpUsedIn: async (key: string, id: string, repository: string, used: boolean) => {
      fixture.choices.push(["used-in", key, id, repository, used]);
      if (fixture.failUsedIn) throw new Error("Couldn’t reach Zeros.");
      fixture.rows = fixture.rows.map((row) => {
        if (row.id !== id) return row;
        const excluded = ((row.usedIn as { excluded: string[] }).excluded).filter((name) => name !== repository.toLowerCase());
        return { ...row, usedIn: { excluded: used ? excluded : [...excluded, repository.toLowerCase()] } };
      });
      for (const listKey of [`key:${ORG}:local`, `key:${ORG}:cloud`]) if (cache.getSnapshot(listKey).data) cache.setData(listKey, fixture.rows);
      return {};
    },
    setCloudMcpAccountRepository: async () => ({}),
    signOutCloudMcp: vi.fn(async () => {}),
  };
});

const { CustomizeRedesign } = await import("../customize/customize-redesign");
const { setSetting } = await import("../../../platform/settings");
const { cloudMcpCache } = await import("../mcp-cloud-api");
const { cloudRepositoriesCache } = await import("../customize/mcp-view-sources");
const KEY = `key:${ORG}:local`;

let host: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const render = async () => {
  await act(async () => root.render(createElement(CustomizeRedesign, { surfaceActive: true })));
  await flush();
  await act(async () => root.render(createElement(CustomizeRedesign, { surfaceActive: true })));
  await flush();
};
const remount = async () => {
  await act(async () => root.unmount());
  root = createRoot(host);
  await render();
};
const server = (id: string, owner: string, name: string, extra: object = {}) => ({
  id, kind: "mcp", owner, repository: null, revision: 1, config: { name, transport: "http", url: `https://${name}.example/mcp` },
  secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: owner === "user" || fixture.role === "admin", updatedAt: "2026-01-01T00:00:00Z",
  use: true, usedIn: { excluded: [] }, accountRepositories: [], ...extra,
});
const group = (title: string) => host.querySelector(`[aria-label='${title}']`)!;
/** A row's text without the logo's letter tile. */
const label = (element: Element) => {
  const copy = element.cloneNode(true) as Element;
  copy.querySelectorAll("[data-mcp-letter-tile]").forEach((tile) => tile.remove());
  return copy.textContent ?? "";
};
/** Each row of a group as [name · origin · status, its switch's state or null]. */
const rowsOf = (title: string) => [...group(title).querySelectorAll(":scope > div > div")].map((row) => {
  const toggle = row.querySelector<HTMLButtonElement>('[role="switch"]');
  return [label(row.querySelector("button[aria-haspopup='dialog']")!), toggle ? toggle.getAttribute("aria-checked") === "true" : null];
});
const switchFor = (name: string) => host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label^="Use ${name} in"]`)!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1200);
  setSetting("customize:selection", { category: "mcp", provider: "zeros" });
  cloudMcpCache.clear();
  cloudRepositoriesCache.clear();
  fixture.role = "admin";
  fixture.personal = false;
  fixture.choices = [];
  fixture.failUsedIn = false;
  fixture.toast.mockReset(); fixture.toast.success.mockReset(); fixture.toast.error.mockReset();
  fixture.repositories = async () => [{ value: "acme/app", label: "acme/app" }, { value: "acme/web", label: "acme/web" }];
  fixture.projects = [];
  fixture.localOff = null;
  fixture.localSets = [];
  fixture.localServers = [{ name: "postgres", command: "pg" }];
  fixture.rows = [
    server(REPO, "user", "repo-docs", { repository: "acme/app" }),
    server(NOTION, "organization", "notion"),
    server(SENTRY, "organization", "sentry", { usedIn: { excluded: ["acme/app"] } }),
    server(LINEAR, "user", "linear"),
  ];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("D83: the Used in switch on a repository's rows", () => {
  it("an admin turns a shared server off here, the row stays in place, and Undo turns it back on", async () => {
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    expect(rowsOf("From your views")).toEqual([
      // Myself, This computer, then the organization; off here last (Cust-MCP-Repo-view #2).
      ["linearMyself · Needs connection", true], ["postgresThis computer · Starts with each chat", null], ["notionAcme · Needs connection", true], ["sentryAcme · off in this repository", false],
    ]);
    // The repository's own server has its Use switch, which turns it on or off here (Cust-MCP-Repo-view #2).
    expect(rowsOf("Only in this repository")).toEqual([["repo-docsMyself · Needs connection", true]]);

    await act(async () => switchFor("notion").click());
    await flush();
    expect(fixture.choices).toEqual([["used-in", KEY, NOTION, "acme/app", false]]);
    expect(rowsOf("From your views")).toEqual([
      ["linearMyself · Needs connection", true], ["postgresThis computer · Starts with each chat", null], ["notionAcme · off in this repository", false], ["sentryAcme · off in this repository", false],
    ]);
    expect(fixture.toast).toHaveBeenCalledExactlyOnceWith("notion is off in acme/app.",
      expect.objectContaining({ duration: 6000, action: expect.objectContaining({ label: "Undo" }) }));
    const [, options] = fixture.toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
    await act(async () => options.action.onClick());
    await flush();
    expect(fixture.choices.at(-1)).toEqual(["used-in", KEY, NOTION, "acme/app", true]);
    expect(rowsOf("From your views")[2]).toEqual(["notionAcme · Needs connection", true]);
  });

  it("Undo waits for the connection and makes no change offline", async () => {
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    await act(async () => switchFor("notion").click());
    await flush();
    const [, options] = fixture.toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await act(async () => options.action.onClick());
    await flush();
    expect(fixture.choices).toEqual([["used-in", KEY, NOTION, "acme/app", false]]);
    expect(fixture.toast.error).toHaveBeenCalledWith("Offline · using saved settings");
  });

  it("a server turned on here stays at the end until the view opens again", async () => {
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    await act(async () => switchFor("sentry").click());
    await flush();
    expect(fixture.toast.mock.calls[0]![0]).toBe("sentry is on in acme/app.");
    expect(rowsOf("From your views").map(([text]) => text)).toEqual([
      "linearMyself · Needs connection", "postgresThis computer · Starts with each chat", "notionAcme · Needs connection", "sentryAcme · Needs connection",
    ]);
    await remount();
    expect(rowsOf("From your views").map(([text]) => String(text).split(" · ")[0])).toEqual(["linearMyself", "postgresThis computer", "notionAcme", "sentryAcme"]);
  });

  it("a member gets the switch only on their own servers", async () => {
    fixture.role = "member";
    fixture.rows = fixture.rows.map((row) => ({ ...row, canEdit: row.owner === "user" }));
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    expect(rowsOf("From your views").map(([, toggle]) => toggle)).toEqual([true, null, null, null]);
  });

  it("a failed change keeps the row as it was and says so", async () => {
    fixture.failUsedIn = true;
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    await act(async () => switchFor("notion").click());
    await flush();
    expect(fixture.toast).not.toHaveBeenCalled();
    expect(fixture.toast.error).toHaveBeenCalledWith("Couldn’t reach Zeros.");
    expect(rowsOf("From your views")[2]).toEqual(["notionAcme · Needs connection", true]);
  });

  it("offline keeps the saved list and disables the switches", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    expect(switchFor("notion").disabled).toBe(true);
    expect(switchFor("linear").disabled).toBe(true);
  });
});

describe("signing out of a Zeros server (Cust-MCP-Accounts #2)", () => {
  const signedIn = (id: string, owner: string, name: string) => server(id, owner, name, {
    config: { name, transport: "http", url: `https://${name}.example/mcp`, auth: "oauth" }, oauth: { status: "connected" },
  });
  const openDrawer = async (name: string) => {
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button[aria-haspopup='dialog']")].find((node) => label(node).startsWith(name))!.click());
  };
  const confirmSignOut = async () => {
    const drawer = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => [...drawer.querySelectorAll("button")].find((node) => node.textContent === "Sign out")!.click());
    expect(drawer.textContent).toContain("only account. Agents lose its tools until you sign in again.");
    await act(async () => [...drawer.querySelectorAll<HTMLButtonElement>("[role='group'] button")].find((node) => node.textContent === "Sign out")!.click());
    await flush();
  };

  it("signs out of your own sign-in to a Myself server after the confirm", async () => {
    fixture.rows = [signedIn(LINEAR, "user", "linear")];
    setSetting(`customize:view:${ORG}`, "user");
    await render();
    await openDrawer("linear");
    await confirmSignOut();
    const { signOutCloudMcp } = await import("../mcp-cloud-api");
    expect(signOutCloudMcp).toHaveBeenLastCalledWith(KEY, LINEAR);
    expect(fixture.toast.success).toHaveBeenCalledWith("Signed out of linear");
  });

  it("lets a member sign out of their own sign-in to a shared server", async () => {
    fixture.role = "member";
    fixture.rows = [{ ...signedIn(NOTION, "organization", "notion"), canEdit: false }];
    setSetting(`customize:view:${ORG}`, "org");
    await render();
    await openDrawer("notion");
    await confirmSignOut();
    const { signOutCloudMcp } = await import("../mcp-cloud-api");
    expect(signOutCloudMcp).toHaveBeenLastCalledWith(KEY, NOTION);
  });
});

describe("a repository's own servers (Cust-MCP-Repo-view #2)", () => {
  it("turns one off with its Use switch, as only this repository has it", async () => {
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    const toggle = group("Only in this repository").querySelector<HTMLButtonElement>('[role="switch"][aria-label="Use repo-docs"]')!;
    expect(toggle.disabled).toBe(false);
    await act(async () => toggle.click());
    await flush();
    const { saveCloudMcp } = await import("../mcp-cloud-api");
    expect(saveCloudMcp).toHaveBeenLastCalledWith(KEY, expect.objectContaining({
      id: REPO, owner: "user", repository: "acme/app", config: expect.objectContaining({ name: "repo-docs", enabled: false }),
    }));
  });

  it("gives a member the switch on their own repository server, and their own Use on a shared one", async () => {
    fixture.role = "member";
    fixture.rows = [
      server(REPO, "user", "repo-docs", { repository: "acme/app", canEdit: true }),
      server(NOTION, "organization", "app-notion", { repository: "acme/app", canEdit: false }),
    ];
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    expect(rowsOf("Only in this repository")).toEqual([["repo-docsMyself · Needs connection", true], ["app-notionAcme · Needs connection", true]]);
    await act(async () => group("Only in this repository").querySelector<HTMLButtonElement>('[role="switch"][aria-label="Use app-notion"]')!.click());
    await flush();
    expect(fixture.choices).toEqual([["use", KEY, NOTION, false]]);
  });
});

describe("what a repository gets (D42, Cust-MCP-Repo-view #2)", () => {
  it("leaves out a server that is off everywhere", async () => {
    fixture.rows = [...fixture.rows, server("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "user", "playwright", {
      config: { name: "playwright", transport: "http", url: "https://playwright.example/mcp", enabled: false },
    })];
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    expect(rowsOf("From your views").map(([text]) => String(text).split(" · ")[0])).toEqual(["linearMyself", "postgresThis computer", "notionAcme", "sentryAcme"]);
  });

  it.each([
    ["an organization", false, `customize:view:${ORG}`],
    ["the Local owner", true, "customize:view:local"],
  ])("a checkout leaves out a This computer server that is off everywhere, and keeps one off only here, for %s", async (_owner, personal, key) => {
    fixture.personal = personal;
    fixture.localServers = [{ name: "postgres", command: "pg", enabled: false }, { name: "docs", command: "docs-mcp" }];
    fixture.localOff = new Map([["/Users/me/app", new Set(["docs"])]]);
    fixture.projects = [{ id: "p1", name: "app", repoRoot: "/Users/me/app", repoSlug: "app", originUrl: null, addedAt: 0 }];
    setSetting(key, "repo:p1");
    await render();
    expect(rowsOf("From your views")).toEqual([["docsOff in this repository", false]]);
  });
});

describe("a repository you lost access to (Cust-MCP-Repo-view #5)", () => {
  it("shows its own servers not running, with their switch greyed", async () => {
    fixture.repositories = async () => [{ value: "acme/web", label: "acme/web" }];
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    expect(rowsOf("Only in this repository")).toEqual([["repo-docsMyself · not running", true]]);
    expect(group("Only in this repository").querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(true);
  });

  it("opens such a server not running, its Use switch greyed", async () => {
    fixture.repositories = async () => [{ value: "acme/web", label: "acme/web" }];
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    await act(async () => group("Only in this repository").querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!.click());
    await flush();
    const drawer = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find((node) => node.querySelector('[role="switch"][aria-label="Use repo-docs"]'))!;
    expect(drawer.textContent).toContain("not running");
    expect(drawer.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Use repo-docs"]')!.disabled).toBe(true);
  });


  it("says so, a title and a line, and keeps only its own servers", async () => {
    fixture.repositories = async () => [{ value: "acme/web", label: "acme/web" }];
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    const notice = host.querySelector("[data-customize-lost-access]")!;
    expect(notice.querySelector("[data-notice-title]")!.textContent).toBe("You no longer have access to acme/app on GitHub");
    expect(notice.querySelector("[data-notice-detail]")!.textContent).toBe("Its servers are kept but don’t run in cloud chats until access comes back.");
    expect([...notice.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["GitHub settings"]);
    expect(group("Only in this repository")).not.toBeNull();
    // Nothing else runs there in cloud chats now (Cust-MCP-Repo-view #5).
    expect(group("From your views")).toBeNull();
    // Nothing can be added there either.
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Add server")).toBe(false);
  });

  it("says nothing while the repository is still listed", async () => {
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    expect(host.textContent).not.toContain("no longer have access");
  });

  it("says so in a checkout view still matched through a repository server", async () => {
    fixture.repositories = async () => [{ value: "acme/web", label: "acme/web" }];
    fixture.projects = [{ id: "p1", name: "app", repoRoot: "/Users/me/app", repoSlug: "acme-app", originUrl: "git@github.com:acme/app.git", addedAt: 0 }];
    setSetting(`customize:view:${ORG}`, "repo:p1");
    await render();
    expect(host.querySelector("[data-customize-lost-access]")!.textContent).toContain("You no longer have access to acme/app on GitHub");
    // The checkout on this Mac still takes a server.
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Add server")).toBe(true);
  });
});

describe("D84: a checkout on this Mac lists what its GitHub repository gets", () => {
  const checkout = (originUrl: string | null) => ({ id: "p1", name: "app", repoRoot: "/Users/me/app", repoSlug: "acme-app", originUrl, addedAt: 0 });
  const names = (title: string) => rowsOf(title).map(([text]) => text);

  it("matches the origin to the organization's repository and lists its servers after This computer", async () => {
    fixture.projects = [checkout("git@github.com:Acme/App.git")];
    setSetting(`customize:view:${ORG}`, "repo:p1");
    await render();
    // The repository's own servers, here and in the organization, come first.
    expect([...group("Only in this repository").querySelectorAll("button[aria-haspopup='dialog']")].map((row) => label(row))).toEqual(["postgresThis computer · Starts with each chat", "repo-docsMyself · Needs connection"]);
    expect(rowsOf("From your views")).toEqual([
      ["postgresThis computer · Starts with each chat", null],
      ["linearMyself · Needs connection", true],
      ["notionAcme · Needs connection", true],
      ["sentryAcme · off in this repository", false],
    ]);
    // Its switch changes Used in for the matched repository.
    await act(async () => switchFor("notion").click());
    await flush();
    expect(fixture.choices).toEqual([["used-in", KEY, NOTION, "acme/app", false]]);
    expect(fixture.toast.mock.calls[0]![0]).toBe("notion is off in acme/app.");
  });

  it("matches through a repository server when the catalog can't load", async () => {
    fixture.repositories = async () => { throw new Error("offline"); };
    fixture.projects = [checkout("https://github.com/acme/app.git")];
    setSetting(`customize:view:${ORG}`, "repo:p1");
    await render();
    expect(names("From your views").map((text) => String(text).split(" · ")[0])).toEqual(["postgresThis computer", "linearMyself", "notionAcme", "sentryAcme"]);
  });

  it.each([
    ["a repository the organization doesn't know", "git@github.com:someone/fork.git"],
    ["another host", "git@gitlab.com:acme/app.git"],
    ["no origin", null],
  ])("keeps This computer only for %s", async (_case, originUrl) => {
    fixture.rows = fixture.rows.filter((row) => row.id !== REPO);
    fixture.projects = [checkout(originUrl)];
    setSetting(`customize:view:${ORG}`, "repo:p1");
    await render();
    expect(rowsOf("From your views")).toEqual([["postgresStarts with each chat", null]]);
  });

  it("Q10: Add in a matched checkout adds for the repository as Myself, or keeps it in the checkout", async () => {
    const { saveCloudMcp } = await import("../mcp-cloud-api");
    const save = vi.mocked(saveCloudMcp);
    save.mockReset();
    save.mockResolvedValue({} as never);
    fixture.projects = [checkout("git@github.com:acme/app.git")];
    setSetting(`customize:view:${ORG}`, "repo:p1");
    await render();
    const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim().startsWith(name));
    const typeInto = async (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    await act(async () => button("Add server")!.click());
    await flush();
    await act(async () => button("Custom server")!.click());
    await flush();
    await typeInto(document.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "https://docs.example.dev/mcp");
    const nameLabel = [...document.querySelectorAll("label")].find((node) => node.textContent === "Name")!;
    await typeInto(document.getElementById(nameLabel.htmlFor) as HTMLInputElement, "docs");
    // The checkout offers This computer only, which would keep it in the checkout.
    expect(document.body.textContent).toContain("This computer only");
    await act(async () => button("Add and sign in")!.click());
    await flush();
    expect(save).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ owner: "user", repository: "acme/app" }));
  });

  it("adds a Myself server with the logo picked in the form (Cust-MCP-Add-flows #2)", async () => {
    const { saveCloudMcp, setCloudMcpLogo } = await import("../mcp-cloud-api");
    const { pngLogo } = await import("./mcp-custom-logo-fixture");
    vi.mocked(saveCloudMcp).mockReset();
    vi.mocked(saveCloudMcp).mockResolvedValue({ id: "new-server" } as never);
    vi.mocked(setCloudMcpLogo).mockClear();
    setSetting(`customize:view:${ORG}`, "user");
    await render();
    const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim().startsWith(name));
    const typeInto = async (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    await act(async () => button("Add server")!.click());
    await flush();
    await act(async () => button("Custom server")!.click());
    await flush();
    await typeInto(document.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "https://mcp.acme.dev/mcp");
    const nameLabel = [...document.querySelectorAll("label")].find((node) => node.textContent === "Name")!;
    await typeInto(document.getElementById(nameLabel.htmlFor) as HTMLInputElement, "acme-tools");
    expect(document.body.textContent).toContain("Logo from mcp.acme.dev. You can change it.");
    const input = document.querySelector<HTMLInputElement>("input[type='file']")!;
    Object.defineProperty(input, "files", { value: [new File(["x"], "logo.png", { type: "image/png" })], configurable: true });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    expect(document.body.textContent).toContain("Your own logo.");
    await act(async () => button("Add and sign in")!.click());
    await flush();
    expect(saveCloudMcp).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ owner: "user" }));
    expect(setCloudMcpLogo).toHaveBeenCalledWith(expect.any(String), "new-server", pngLogo());
  });

  it("keeps This computer only for the Local owner", async () => {
    fixture.personal = true;
    fixture.projects = [checkout("git@github.com:acme/app.git")];
    setSetting("customize:view:local", "repo:p1");
    await render();
    expect(rowsOf("From your views")).toEqual([["postgresStarts with each chat", null]]);
  });
});

describe("D85: Used in for your own servers", () => {
  it("you choose the repositories your own server is used in", async () => {
    setSetting(`customize:view:${ORG}`, "user");
    await render();
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button[aria-haspopup='dialog']")].find((button) => label(button).startsWith("linear"))!.click());
    await flush();
    const boxes = await openUsedIn(host);
    expect(boxes.map((box) => [box.checked, box.disabled])).toEqual([[true, false], [true, false]]);
    await act(async () => boxes[1]!.click());
    await flush();
    expect(fixture.choices).toEqual([["used-in", KEY, LINEAR, "acme/web", false]]);
  });
});

describe("D45, D85: Used in for This computer servers", () => {
  const checkout = (id: string, name: string, originUrl: string | null) => ({ id, name, repoRoot: `/Users/me/${name}`, repoSlug: name, originUrl, addedAt: 0 });

  it.each([
    ["an organization", false, `customize:view:${ORG}`],
    ["the Local owner", true, "customize:view:local"],
  ])("a checkout's view switches a This computer server for that checkout only, with Undo, for %s", async (_owner, personal, key) => {
    fixture.personal = personal;
    fixture.localOff = new Map();
    fixture.projects = [checkout("p1", "app", null), checkout("p2", "web", null)];
    setSetting(key, "repo:p1");
    await render();
    expect(rowsOf("From your views")).toEqual([["postgresStarts with each chat", true]]);
    expect(host.textContent).toContain("Switches here only change this repository.");

    await act(async () => switchFor("postgres").click());
    await flush();
    expect(fixture.localSets).toEqual([{ name: "postgres", repoRoots: ["/Users/me/app"], used: false }]);
    expect(rowsOf("From your views")).toEqual([["postgresOff in this repository", false]]);
    expect(fixture.toast).toHaveBeenCalledExactlyOnceWith("postgres is off in app.",
      expect.objectContaining({ duration: 6000, action: expect.objectContaining({ label: "Undo" }) }));
    // This computer needs no network: Undo works offline.
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const [, options] = fixture.toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
    await act(async () => options.action.onClick());
    await flush();
    expect(fixture.localSets.at(-1)).toEqual({ name: "postgres", repoRoots: ["/Users/me/app"], used: true });
    expect(rowsOf("From your views")).toEqual([["postgresStarts with each chat", true]]);
  });

  it("a GitHub repository's view switches its checkouts on this Mac, and lists one off there after the rest", async () => {
    fixture.localOff = new Map([["/Users/me/app", new Set(["postgres"])]]);
    fixture.projects = [checkout("p1", "app", "git@github.com:Acme/App.git"), checkout("p2", "web", null)];
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    expect(rowsOf("From your views")).toEqual([
      ["linearMyself · Needs connection", true], ["notionAcme · Needs connection", true],
      ["sentryAcme · off in this repository", false], ["postgresThis computer · off in this repository", false],
    ]);
    expect(switchFor("postgres").getAttribute("aria-label")).toBe("Use postgres in acme/app");
    await act(async () => switchFor("postgres").click());
    await flush();
    expect(fixture.localSets).toEqual([{ name: "postgres", repoRoots: ["/Users/me/app"], used: true }]);
    expect(fixture.toast.mock.calls[0]![0]).toBe("postgres is on in acme/app.");
  });

  it("has nothing to switch in a GitHub repository with no checkout on this Mac, or before This computer servers are in zeros.db", async () => {
    fixture.localOff = new Map();
    setSetting(`customize:view:${ORG}`, "gh:acme/app");
    await render();
    expect(rowsOf("From your views")[1]).toEqual(["postgresThis computer · Starts with each chat", null]);
    fixture.localOff = null;
    fixture.projects = [checkout("p1", "app", null)];
    setSetting(`customize:view:${ORG}`, "repo:p1");
    await remount();
    expect(rowsOf("From your views")).toEqual([["postgresStarts with each chat", null]]);
  });
});
