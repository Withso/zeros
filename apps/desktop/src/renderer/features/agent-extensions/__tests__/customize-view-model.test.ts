import { describe, expect, it } from "vitest";

import {
  availableToLabel,
  checkoutRepository,
  customizeOwnerSettingKeys,
  customizeViewKey,
  customizeViewOwner,
  decodeGithubPlacement,
  findDuplicateAddress,
  githubRepositoryOfRemote,
  isCloudView,
  mcpAddress,
  pruneViewOwners,
  rememberViewOwner,
  resolveCustomizeView,
  rowNeedsAttention,
  viewLabel,
  viewsNeedingAttention,
  type CustomizeViewContext,
  skillsRepoRoot,
  decodeMovedToMyself,
  MOVED_TO_MYSELF_MAX,
  rememberMovedToMyself,
  settledMovedToMyself,
} from "../customize/customize-view-model";

const context = (over: Partial<CustomizeViewContext> = {}): CustomizeViewContext => ({
  localRepoIds: new Set(["p1"]),
  localReposConfirmed: true,
  githubRepos: new Set(["acme/app"]),
  ...over,
});

describe("GitHub placement", () => {
  it("is Cloud only when stored as Cloud, and is forgotten with its owner", () => {
    expect(decodeGithubPlacement("cloud")).toBe("cloud");
    expect(decodeGithubPlacement("local")).toBe("local");
    expect(decodeGithubPlacement({ junk: true })).toBe("local");
    expect(customizeOwnerSettingKeys("org-a")).toEqual(["customize:view:org-a", "customize:github-placement:org-a"]);
  });
});

describe("Customize view ids", () => {
  it("are keyed per organization, with the device owner as local", () => {
    expect(customizeViewOwner(null)).toBe("local");
    // The device entry keeps the device owner; a default organization is an organization.
    expect(customizeViewOwner({ id: "local-personal" })).toBe("local");
    expect(customizeViewOwner({ id: "default-org" })).toBe("default-org");
    expect(customizeViewOwner({ id: "org-a" })).toBe("org-a");
    expect(customizeViewKey("org-a")).toBe("customize:view:org-a");
    expect(isCloudView("local")).toBe(false);
    expect(isCloudView("repo:p1")).toBe(false);
    expect(isCloudView("user")).toBe(true);
    expect(isCloudView("gh:acme/app")).toBe(true);
  });

  it("restores valid views and prunes stale repositories to This computer", () => {
    for (const view of ["local", "user", "org", "repo:p1", "gh:acme/app", "gh:Acme/App"])
      expect(resolveCustomizeView(view, context())).toEqual({ view, prune: false });
    expect(resolveCustomizeView("repo:gone", context())).toEqual({ view: "local", prune: true });
    expect(resolveCustomizeView("gh:acme/gone", context())).toEqual({ view: "local", prune: true });
    // Lost access: a repository with servers stays open; unknown until the servers are read.
    expect(resolveCustomizeView("gh:acme/gone", context({ serverRepos: new Set(["acme/gone"]) }))).toEqual({ view: "gh:acme/gone", prune: false });
    expect(resolveCustomizeView("gh:acme/gone", context({ serverRepos: null }))).toEqual({ view: "gh:acme/gone", prune: false });
    expect(resolveCustomizeView("gh:acme/gone", context({ serverRepos: new Set(["acme/other"]) }))).toEqual({ view: "local", prune: true });
    expect(resolveCustomizeView("bogus", context())).toEqual({ view: "local", prune: true });
    expect(resolveCustomizeView(42, context())).toEqual({ view: "local", prune: true });
    expect(resolveCustomizeView(null, context())).toEqual({ view: "local", prune: false });
  });

  it("opens This computer while the organization has no cloud, keeping the stored view for when it does (D90)", () => {
    for (const view of ["user", "org", "gh:acme/app"] as const)
      expect(resolveCustomizeView(view, context({ noCloud: true }))).toEqual({ view: "local", prune: false });
    expect(resolveCustomizeView("repo:p1", context({ noCloud: true }))).toEqual({ view: "repo:p1", prune: false });
  });

  it("keeps an unconfirmed repository instead of snapping away while lists load", () => {
    expect(resolveCustomizeView("repo:p2", context({ localRepoIds: new Set(), localReposConfirmed: false })))
      .toEqual({ view: "repo:p2", prune: false });
    expect(resolveCustomizeView("gh:acme/new", context({ githubRepos: null }))).toEqual({ view: "gh:acme/new", prune: false });
  });

  it("remembers each organization's view across A → B → A and bounds the owners", () => {
    const store = new Map<string, unknown>();
    const remember = (owner: string, view: string) => {
      store.set(customizeViewKey(owner), view);
      const next = rememberViewOwner(store.get("owners"), owner, 2);
      store.set("owners", next.owners);
      for (const evicted of next.evicted) store.delete(customizeViewKey(evicted));
    };
    remember("org-a", "org");
    remember("org-b", "user");
    expect(resolveCustomizeView(store.get(customizeViewKey("org-a")), context()).view).toBe("org");
    expect(resolveCustomizeView(store.get(customizeViewKey("org-b")), context()).view).toBe("user");
    remember("org-a", "gh:acme/app");
    expect(resolveCustomizeView(store.get(customizeViewKey("org-a")), context()).view).toBe("gh:acme/app");
    expect(store.get("owners")).toEqual(["org-b", "org-a"]);
    remember("local", "local");
    expect(store.has(customizeViewKey("org-b"))).toBe(false);
    expect(store.get("owners")).toEqual(["org-a", "local"]);
  });

  it("prunes owners that are no longer organizations, never the device owner", () => {
    expect(pruneViewOwners(["local", "org-a", "org-b"], new Set(["org-b"]))).toEqual({ owners: ["local", "org-b"], evicted: ["org-a"] });
    expect(pruneViewOwners(["org-a"], null)).toEqual({ owners: ["org-a"], evicted: [] });
    expect(pruneViewOwners("junk", new Set())).toEqual({ owners: [], evicted: [] });
  });
});

describe("Needs attention", () => {
  it("counts enabled servers that need sign-in or failed", () => {
    expect(rowNeedsAttention({ server: {}, tone: "warning" })).toBe(true);
    expect(rowNeedsAttention({ server: {}, tone: "error" })).toBe(true);
    expect(rowNeedsAttention({ server: {}, tone: "neutral" })).toBe(false);
    expect(rowNeedsAttention({ server: {}, tone: "success" })).toBe(false);
    expect(rowNeedsAttention({ server: { enabled: false }, tone: "error" })).toBe(false);
  });

  it("marks every view a row is listed in", () => {
    const views = viewsNeedingAttention([
      { views: ["user", "gh:acme/app"], server: {}, tone: "warning" },
      { views: ["org"], server: {}, tone: "success" },
      { views: ["local"], server: { enabled: false }, tone: "error" },
    ]);
    expect([...views].sort()).toEqual(["gh:acme/app", "user"]);
  });
});

describe("D37: the same address in another view", () => {
  it("compares URLs without case, trailing slash or default port, and commands with arguments", () => {
    expect(mcpAddress({ transport: "http", url: "https://MCP.Example.com:443/mcp/" })).toBe(mcpAddress({ transport: "http", url: "https://mcp.example.com/mcp" }));
    expect(mcpAddress({ transport: "http", url: "https://mcp.example.com/a" })).not.toBe(mcpAddress({ transport: "http", url: "https://mcp.example.com/b" }));
    expect(mcpAddress({ command: "npx", args: ["-y", "server"] })).toBe("cmd:npx -y server");
    expect(mcpAddress({ transport: "http", url: "" })).toBe("");
  });

  it("finds a server with that address in another view only", () => {
    const entries = [
      { view: "local" as const, viewLabel: "This computer", server: { name: "docs", transport: "http", url: "https://docs.example/mcp" } },
      { view: "user" as const, viewLabel: "Myself", server: { name: "files", command: "npx", args: ["files"] } },
    ];
    expect(findDuplicateAddress({ transport: "http", url: "https://docs.example/mcp/" }, entries, "user")?.viewLabel).toBe("This computer");
    expect(findDuplicateAddress({ transport: "http", url: "https://docs.example/mcp" }, entries, "local")).toBeNull();
    expect(findDuplicateAddress({ command: "npx", args: ["files"] }, entries, "org")?.server.name).toBe("files");
    expect(findDuplicateAddress({ transport: "http", url: "https://other.example/mcp" }, entries, "org")).toBeNull();
  });
});

describe("Labels", () => {
  it("says who and where a server is available to", () => {
    expect(availableToLabel({ storage: "local" }, "Acme")).toBe("This computer");
    expect(availableToLabel({ storage: "found" }, "Acme")).toBe("This computer");
    expect(availableToLabel({ storage: "repo-local", repositoryName: "app" }, "Acme")).toBe("This computer · app");
    expect(availableToLabel({ storage: "cloud", owner: "user", repository: null }, "Acme")).toBe("You · Myself in Acme");
    expect(availableToLabel({ storage: "cloud", owner: "organization", repository: null }, "Acme")).toBe("Everyone in Acme · local and cloud chats");
    expect(availableToLabel({ storage: "cloud", owner: "organization", repository: "acme/app" }, "Acme")).toBe("Everyone in Acme · acme/app");
  });

  it("names views", () => {
    expect(viewLabel("local", { organization: "Acme" })).toBe("This computer");
    expect(viewLabel("user", { organization: "Acme" })).toBe("Myself");
    expect(viewLabel("org", { organization: "Acme" })).toBe("Acme");
    expect(viewLabel("gh:acme/app", { organization: "Acme" })).toBe("acme/app");
    expect(viewLabel("repo:p1", { organization: null, repository: "App" })).toBe("App");
  });
});

describe("D84: a checkout on this Mac as its GitHub repository", () => {
  it("reads owner/name from a GitHub remote by the D54 identity", () => {
    for (const url of [
      "https://github.com/Acme/App.git", "https://github.com/acme/app", "git@github.com:Acme/App.git", "ssh://git@github.com/acme/app.git",
      "ssh://git@ssh.github.com:443/acme/app.git", "https://token@github.com/acme/app.git", "github.com:acme/app",
    ]) expect(githubRepositoryOfRemote(url), url).toBe("acme/app");
    for (const url of ["https://gitlab.com/acme/app.git", "/Users/me/app", "file:///Users/me/app", "https://github.com/acme", "https://github.com/acme/app/tree", "", null, undefined])
      expect(githubRepositoryOfRemote(url), String(url)).toBeNull();
  });

  it("treats a github.com-<account> SSH alias as GitHub (D93), and never github.company.com", () => {
    for (const url of ["git@github.com-work:Acme/App.git", "ssh://git@github.com-work/acme/app.git", "github.com-work:acme/app"])
      expect(githubRepositoryOfRemote(url), url).toBe("acme/app");
    for (const url of ["git@github.company.com:acme/app.git", "https://github.company.com/acme/app", "https://github.com-work/acme/app"])
      expect(githubRepositoryOfRemote(url), url).toBeNull();
    expect(checkoutRepository("git@github.com-work:acme/app.git", ["Acme/App"])).toBe("Acme/App");
  });

  it("matches only a repository the organization knows, in its spelling", () => {
    expect(checkoutRepository("git@github.com:acme/app.git", ["Acme/App", "acme/web"])).toBe("Acme/App");
    expect(checkoutRepository("git@github.com:someone/fork.git", ["acme/app"])).toBeNull();
    expect(checkoutRepository(null, ["acme/app"])).toBeNull();
    expect(checkoutRepository("https://github.com/acme/app", [])).toBeNull();
  });
});

describe("the checkout whose skills a view lists (U7)", () => {
  const projects = [
    { id: "p1", repoRoot: "/code/zeros", originUrl: "git@github.com:Withso/Zeros.git" },
    { id: "p2", repoRoot: "/code/zeros-2", originUrl: "https://github.com/withso/zeros" },
    { id: "p3", repoRoot: "/code/notes", originUrl: null },
  ];
  it("is the checkout of a checkout view", () => {
    expect(skillsRepoRoot("repo:p3", projects)).toBe("/code/notes");
    expect(skillsRepoRoot("repo:gone", projects)).toBeUndefined();
  });
  it("is the first checkout on this Mac of a GitHub repository view, by its origin", () => {
    expect(skillsRepoRoot("gh:withso/zeros", projects)).toBe("/code/zeros");
    expect(skillsRepoRoot("gh:acme/web", projects)).toBeUndefined();
  });
  it("is none for This computer, Myself and the organization", () => {
    expect(skillsRepoRoot("local", projects)).toBeUndefined();
    expect(skillsRepoRoot("user", projects)).toBeUndefined();
    expect(skillsRepoRoot("org", projects)).toBeUndefined();
  });
});

describe("Myself servers moved from This computer (Cust-MCP-RunsIn #4)", () => {
  const A = "cloud:11111111-1111-4111-8111-111111111111", B = "cloud:22222222-2222-4222-8222-222222222222";
  it("keeps only row keys of Zeros servers, once each", () => {
    expect(decodeMovedToMyself([A, A, "local:x", 3, B])).toEqual([A, B]);
    expect(decodeMovedToMyself("nope")).toEqual([]);
  });
  it("remembers the newest last, bounded", () => {
    expect(rememberMovedToMyself([A, B], A)).toEqual([B, A]);
    const many = Array.from({ length: MOVED_TO_MYSELF_MAX }, (_, i) => `cloud:${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`);
    expect(rememberMovedToMyself(many, A)).toHaveLength(MOVED_TO_MYSELF_MAX);
    expect(rememberMovedToMyself(many, A).at(-1)).toBe(A);
  });
  it("settles a server once it signs in or stops signing in; another owner's stay", () => {
    const oauth = { name: "s", auth: "oauth" };
    expect(settledMovedToMyself([A, B], [
      { key: A, server: oauth, cloud: { oauth: { status: "connected" } } },
    ])).toEqual([A]);
    expect(settledMovedToMyself([A], [{ key: A, server: oauth, cloud: { oauth: { status: "needs-auth" } } }])).toEqual([]);
    expect(settledMovedToMyself([A], [{ key: A, server: { name: "s" } }])).toEqual([A]);
  });
});
