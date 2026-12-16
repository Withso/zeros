// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cloudRequestTarget } from "../../../platform/bridge/cloud-runtime-wire";
import type { CloudMcpExtension } from "../mcp-cloud-api";

const fixture = vi.hoisted(() => ({
  pending: new Map<string, (rows: unknown[]) => void>(),
  reads: [] as string[],
  choice: vi.fn(async (..._args: unknown[]) => ({})),
}));
vi.mock("../mcp-cloud-api", async () => {
  const { KeyedAsyncCache } = await import("../../../shared/lib/keyed-async-cache");
  return {
    cloudMcpCache: new KeyedAsyncCache(8),
    cloudMcpKey: (organizationId: string) => `key:${organizationId}`,
    readCloudMcp: (key: string) => {
      fixture.reads.push(key);
      return new Promise((resolve) => fixture.pending.set(key, resolve));
    },
    readCloudMcpRepositories: async () => [],
    saveCloudMcp: vi.fn(),
    removeCloudMcp: vi.fn(),
    setCloudMcpUse: fixture.choice,
    setCloudMcpUsedIn: fixture.choice,
    setCloudMcpAccountRepository: fixture.choice,
  };
});

const {
  canSwitchUsedIn, cloudCheckChanged, cloudRows, foundRows, inheritedRows, localRows, localWriteParams, repositoryViewRows, rowOrigin, setMemberUse, setRepositoryAccount, setServerUsedIn,
  useCloudMcpSource,
} = await import("../customize/mcp-view-sources");

const extension = (id: string, owner: "organization" | "user", name: string, extra: Partial<CloudMcpExtension> = {}): CloudMcpExtension => ({
  id, kind: "mcp", owner, repository: null, revision: 1, config: { name, transport: "http", url: `https://${name}.example/mcp`, auth: "oauth" },
  secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: owner === "user", updatedAt: "2026-01-01T00:00:00.000Z", ...extra,
});

describe("row builders", () => {
  it("place control-plane servers in Myself, the organization and their repository", () => {
    const rows = cloudRows([
      extension("a", "user", "mine", { oauth: { status: "needs-auth" } }),
      extension("b", "organization", "shared", { repository: "acme/app", oauth: { status: "connected" } }),
    ], { editable: true });
    expect(rows.map((row) => [row.key, row.views, row.canEdit, row.needsAttention])).toEqual([
      ["cloud:a", ["user"], true, true],
      ["cloud:b", ["org", "gh:acme/app"], false, false],
    ]);
    // Offline locks editing even where the control plane allows it.
    expect(cloudRows([extension("a", "user", "mine")], { editable: false })[0]!.canEdit).toBe(false);
  });

  it("join a local layer with the exact gateway status and pause managed servers when it can't start", () => {
    const servers = [
      { name: "docs", transport: "http", url: "https://docs.example/mcp", auth: "oauth" },
      { name: "fs", command: "npx" },
    ];
    const rows = localRows({ servers, gateway: { running: true, error: null, servers: [
      { name: "docs", url: "https://docs.example/mcp", state: "connected", toolCount: 2, tools: ["a", "b"], icons: [{ src: "https://docs.example/icon.png" }] },
    ] }, view: "local", storage: "local", canEdit: true });
    expect(rows[0]).toMatchObject({ key: "local:docs", toolCount: 2, tools: ["a", "b"], needsAttention: false, icons: [{ src: "https://docs.example/icon.png" }] });
    expect(rows[1]!.icons).toBeUndefined();
    expect(rows[1]!.status.label).toBe("Starts with agent");
    // A status for another URL under the same name is not this server's.
    const moved = localRows({ servers, gateway: { running: true, error: null, servers: [
      { name: "docs", url: "https://old.example/mcp", state: "connected", toolCount: 2 },
    ] }, view: "local", storage: "local", canEdit: true });
    expect(moved[0]!.toolCount).toBeUndefined();
    expect(moved[0]!.icons).toBeUndefined();
    const down = localRows({ servers, gateway: { running: false, error: "Gateway can't start", servers: [] }, view: "local", storage: "local", canEdit: true });
    // Paused, not failed: the page names the one problem (Cust-MCP-Page-states #3).
    expect(down[0]).toMatchObject({ detail: "Gateway can't start", needsAttention: false, status: { label: "Paused on this computer" } });
    expect(down[1]!.needsAttention).toBe(false);
  });

  it("name who added each server and when, from the control plane and zeros.db", () => {
    const added = new Date(2026, 11, 2, 9).toISOString(), shared = new Date(2026, 11, 3, 9).toISOString();
    const rows = cloudRows([
      extension("a", "user", "mine", { createdAt: added, createdBy: { you: true, name: "Ada" } }),
      extension("b", "organization", "shared", { createdAt: shared, createdBy: { you: false, name: "Ravi" } }),
      extension("c", "organization", "legacy"),
    ], { editable: true });
    expect(rows.map((row) => row.source)).toEqual(["Added by you · 2 Dec", "Shared by Ravi (admin) · 3 Dec", "Shared by organization"]);
    const local = localRows({ servers: [{ name: "Docs", transport: "http", url: "https://docs.example/mcp" }, { name: "fs", command: "npx" }],
      gateway: undefined, view: "local", storage: "local", canEdit: true, addedAt: { docs: added } });
    expect(local.map((row) => row.source)).toEqual(["Added by you · 2 Dec", "Added by you"]);
  });

  it("show the last check of a server without sign-in, and keep sign-in servers on their account", () => {
    const checkedAt = "2026-12-01T09:00:00.000Z";
    const keyed = { config: { name: "docs", transport: "http", url: "https://docs.example/mcp", auth: "header", header_name: "Authorization" } };
    const open = { config: { name: "open", transport: "http", url: "https://open.example/mcp" } };
    const rows = cloudRows([
      extension("a", "organization", "docs", { ...keyed, lastCheck: { status: "connected", toolCount: 12, checkedAt } }),
      extension("b", "user", "open", { ...open, lastCheck: { status: "failed", failedStage: "transport", checkedAt } }),
      extension("c", "user", "docs", { ...keyed, lastCheck: { status: "needs-auth", checkedAt } }),
      extension("d", "user", "open", open),
      extension("e", "user", "linear", { oauth: { status: "connected" }, lastCheck: { status: "connected", toolCount: 3, checkedAt } }),
      extension("f", "user", "notion", { oauth: { status: "needs-auth" }, lastCheck: { status: "connected", toolCount: 3, checkedAt } }),
    ], { editable: true });
    expect(rows.map((row) => [row.status.label, row.toolCount, row.needsAttention])).toEqual([
      ["Connected", 12, false],
      ["Connection failed", undefined, true],
      ["Check API key", undefined, true],
      ["Needs connection", undefined, false],
      ["Connected", 3, false],
      ["Sign-in required", undefined, true],
    ]);
    expect(rows[1]!.status.hint).toBe("Couldn’t reach the server. Check the URL.");
    expect(rows[0]!.status.hint).toBe("12 tools available.");
  });

  it("tell when a fresh check differs from the listed one", () => {
    const checkedAt = "2026-12-01T09:00:00.000Z";
    expect(cloudCheckChanged(undefined, { status: "connected", stages: [], toolCount: 2 })).toBe(true);
    expect(cloudCheckChanged(null, { status: "failed", stages: [] })).toBe(true);
    expect(cloudCheckChanged({ status: "connected", toolCount: 2, checkedAt }, { status: "connected", stages: [], toolCount: 2 })).toBe(false);
    expect(cloudCheckChanged({ status: "connected", toolCount: 2, checkedAt }, { status: "connected", stages: [], toolCount: 3 })).toBe(true);
    expect(cloudCheckChanged({ status: "failed", failedStage: "transport", checkedAt },
      { status: "failed", stages: [{ stage: "transport", status: "failed" }] })).toBe(false);
    expect(cloudCheckChanged({ status: "failed", failedStage: "transport", checkedAt },
      { status: "failed", stages: [{ stage: "tools", status: "failed" }] })).toBe(true);
  });

  it("list managed and other tools' servers read-only, without the ones already added", () => {
    const own = new Set(["docs"]);
    expect(inheritedRows([{ name: "docs", transport: "http", url: "https://x", source: "managed" }, { name: "it", transport: "http", url: "https://it", source: "managed" }], own)
      .map((row) => [row.key, row.source, row.canEdit])).toEqual([["managed:it", "Managed", false]]);
    expect(foundRows([{ source: "cursor", label: "Cursor", path: "/x", exists: true, servers: [
      { name: "docs", transport: "http", url: "https://docs" }, { name: "linear", transport: "http", url: "https://linear" },
    ] }], own).map((row) => [row.key, row.source, row.needsAttention])).toEqual([["found:cursor:linear", "From Cursor", false]]);
  });
});

describe("member choices", () => {
  it("show a shared server turned off for yourself as off, needing nothing", () => {
    const [off, disabled, mine] = cloudRows([
      extension("a", "organization", "shared", { use: false, oauth: { status: "needs-auth" } }),
      extension("b", "organization", "paused", { use: false, config: { name: "paused", transport: "http", url: "https://p.example/mcp", enabled: false } }),
      extension("c", "user", "mine", { use: false, oauth: { status: "needs-auth" } }),
    ], { editable: true });
    expect([off!.memberOff, off!.tone, off!.needsAttention, off!.status.label]).toEqual([true, "neutral", false, "Sign-in required"]);
    expect(disabled!.memberOff).toBe(true);
    // A personal server has no turn-off of its own.
    expect([mine!.memberOff, mine!.needsAttention]).toEqual([undefined, true]);
  });

  it("list a repository's own servers, then what it gets from the organization, Myself and This computer", () => {
    const cloud = cloudRows([
      extension("own", "user", "docs", { repository: "Acme/App" }),
      extension("other", "user", "elsewhere", { repository: "acme/other" }),
      extension("mine", "user", "linear"),
      extension("shared", "organization", "notion", { usedIn: { excluded: ["acme/other"] } }),
      extension("out", "organization", "sentry", { usedIn: { excluded: ["acme/app"] }, oauth: { status: "needs-auth" } }),
      extension("old", "organization", "vercel"),
    ], { editable: true });
    const local = localRows({ servers: [{ name: "postgres", command: "pg" }], gateway: undefined, view: "local", storage: "local", canEdit: true });
    const { own, also } = repositoryViewRows("acme/app", cloud, local);
    expect(own.map((row) => row.key)).toEqual(["cloud:own"]);
    expect(also.map((row) => [row.key, row.notUsedHere ?? false, row.needsAttention])).toEqual([
      ["cloud:shared", false, false], ["cloud:old", false, false], ["cloud:mine", false, false], ["local:postgres", false, false], ["cloud:out", true, false],
    ]);
    expect(also.map((row) => rowOrigin(row, "Acme"))).toEqual(["Acme", "Acme", "Myself", "This computer", "Acme"]);
    expect(rowOrigin(also[0]!, null)).toBe("Organization");
  });

  it("keep a row switched in the list where it was until the view opens again (D83)", () => {
    const cloud = cloudRows([
      extension("a", "organization", "notion", { usedIn: { excluded: ["acme/app"] } }),
      extension("b", "organization", "sentry", { usedIn: { excluded: [] } }),
      extension("c", "organization", "vercel", { usedIn: { excluded: ["acme/app"] } }),
    ], { editable: true });
    const local = localRows({ servers: [{ name: "postgres", command: "pg" }], gateway: undefined, view: "local", storage: "local", canEdit: true });
    const list = (placed?: ReadonlyMap<string, boolean>) => repositoryViewRows("acme/app", cloud, local, placed).also.map((row) => [row.key, row.notUsedHere ?? false]);
    expect(list()).toEqual([["cloud:b", false], ["local:postgres", false], ["cloud:a", true], ["cloud:c", true]]);
    // notion was just switched on (it was off) and sentry off (it was on): each keeps its place, with its new state.
    const switched = cloudRows([
      extension("a", "organization", "notion", { usedIn: { excluded: [] } }),
      extension("b", "organization", "sentry", { usedIn: { excluded: ["acme/app"] } }),
      extension("c", "organization", "vercel", { usedIn: { excluded: ["acme/app"] } }),
    ], { editable: true });
    const placed = new Map([["cloud:a", false], ["cloud:b", true]]);
    expect(repositoryViewRows("acme/app", switched, local, placed).also.map((row) => [row.key, row.notUsedHere ?? false]))
      .toEqual([["cloud:b", true], ["local:postgres", false], ["cloud:a", false], ["cloud:c", true]]);
    // Opened again, each takes its usual place.
    expect(repositoryViewRows("acme/app", switched, local).also.map((row) => row.key)).toEqual(["cloud:a", "local:postgres", "cloud:b", "cloud:c"]);
  });

  it("offer the list switch to whoever may change Used in (D83, D85)", () => {
    const rows = cloudRows([
      extension("admin", "organization", "notion", { canEdit: true, usedIn: { excluded: [] } }),
      extension("member", "organization", "sentry", { canEdit: false, usedIn: { excluded: [] } }),
      extension("mine", "user", "linear", { usedIn: { excluded: [] } }),
      extension("repo", "user", "docs", { repository: "acme/app", usedIn: { excluded: [] } }),
      extension("older", "organization", "vercel", { canEdit: true }),
    ], { editable: false });
    // Offline (not editable) still shows it; the page disables it.
    expect(rows.map(canSwitchUsedIn)).toEqual([true, false, true, false, false]);
    const local = localRows({ servers: [{ name: "postgres", command: "pg" }], gateway: undefined, view: "local", storage: "local", canEdit: true });
    expect(canSwitchUsedIn(local[0]!)).toBe(false);
  });

  it("send Used in for your own server too (D85)", async () => {
    fixture.choice.mockClear();
    const [mine] = cloudRows([extension("33333333-3333-4333-8333-333333333333", "user", "linear")], { editable: true });
    await setServerUsedIn("repo-key", mine!, "acme/app", false);
    expect(fixture.choice.mock.calls).toEqual([["repo-key", "33333333-3333-4333-8333-333333333333", "acme/app", false]]);
  });

  it("send each choice for the server it names, and the Default as no choice", async () => {
    fixture.choice.mockClear();
    const [shared, mine] = cloudRows([
      extension("11111111-1111-4111-8111-111111111111", "organization", "notion", { accounts: [
        { id: "22222222-2222-4222-8222-222222222222", label: null, identity: null, isDefault: true, status: "connected" },
        { id: "44444444-4444-4444-8444-444444444444", label: "Work", identity: null, isDefault: false, status: "connected" },
      ] }),
      extension("33333333-3333-4333-8333-333333333333", "user", "linear", { repository: "acme/app" }),
    ], { editable: true });
    await setMemberUse("key", shared!, false);
    await setServerUsedIn("repo-key", shared!, "acme/app", false);
    await setRepositoryAccount("repo-key", shared!, "acme/app", "22222222-2222-4222-8222-222222222222");
    await setRepositoryAccount("repo-key", shared!, "acme/app", "44444444-4444-4444-8444-444444444444");
    expect(fixture.choice.mock.calls).toEqual([
      ["key", "11111111-1111-4111-8111-111111111111", false],
      ["repo-key", "11111111-1111-4111-8111-111111111111", "acme/app", false],
      ["repo-key", "11111111-1111-4111-8111-111111111111", "acme/app", null],
      ["repo-key", "11111111-1111-4111-8111-111111111111", "acme/app", "44444444-4444-4444-8444-444444444444"],
    ]);
    // A personal server has no turn-off, a repository server no Used in, and an unknown account no choice.
    await expect(setMemberUse("key", mine!, false)).rejects.toThrow();
    await expect(setServerUsedIn("repo-key", mine!, "acme/app", false)).rejects.toThrow();
    await expect(setRepositoryAccount("repo-key", shared!, "acme/app", "55555555-5555-4555-8555-555555555555")).rejects.toThrow();
    expect(fixture.choice).toHaveBeenCalledTimes(4);
  });
});

describe("This computer writes", () => {
  it("name no workspace, so the runtime client sends them to the Mac engine", () => {
    const user = localWriteParams({ previous: null, server: { name: "docs" } });
    expect(user).toEqual({ layer: "user", previous: null, server: { name: "docs" } });
    expect(cloudRequestTarget({ type: "WORKSPACE_REQUEST", op: "mcp.saveServer", params: user })).toBeNull();
    const repo = localWriteParams({ repoRoot: "/Users/me/app", previous: { name: "a" }, server: null });
    expect(repo).toEqual({ layer: "repo-local", repoRoot: "/Users/me/app", previous: { name: "a" } });
    expect(cloudRequestTarget({ type: "WORKSPACE_REQUEST", op: "mcp.deleteServer", params: repo })).toBeNull();
  });
});

describe("the control-plane source", () => {
  let host: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useCloudMcpSource> | null = null;
  function Probe({ organizationId }: { organizationId: string | null }) {
    latest = useCloudMcpSource({ organizationId, active: true, editable: true });
    return null;
  }
  const render = (organizationId: string | null) => act(async () => root.render(createElement(Probe, { organizationId })));
  const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.pending.clear();
    fixture.reads.length = 0;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("drops a late reply for another organization and restores A's rows on A → B → A", async () => {
    await render("org-a");
    expect(fixture.reads).toEqual(["key:org-a"]);
    await render("org-b");
    fixture.pending.get("key:org-b")!([extension("b", "user", "bee")]);
    await settle();
    expect(latest!.rows.map((row) => row.key)).toEqual(["cloud:b"]);
    // A's reply lands late: B's view is unchanged.
    fixture.pending.get("key:org-a")!([extension("a", "user", "ay")]);
    await settle();
    expect(latest!.key).toBe("key:org-b");
    expect(latest!.rows.map((row) => row.key)).toEqual(["cloud:b"]);
    // Back on A, its confirmed rows return at once.
    await render("org-a");
    expect(latest!.rows.map((row) => row.key)).toEqual(["cloud:a"]);
  });

  it("reads nothing without an organization", async () => {
    await render(null);
    expect(fixture.reads).toEqual([]);
    expect(latest!.rows).toEqual([]);
    expect(latest!.key).toBeNull();
  });
});
