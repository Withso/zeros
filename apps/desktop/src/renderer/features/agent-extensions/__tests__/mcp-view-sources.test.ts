// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { cloudRequestTarget } from "../../../platform/bridge/cloud-runtime-wire";
import type { CloudMcpExtension } from "../mcp-cloud-api";
import { pngLogo } from "./mcp-custom-logo-fixture";

const fixture = vi.hoisted(() => ({
  pending: new Map<string, (rows: unknown[]) => void>(),
  reads: [] as string[],
  choice: vi.fn(async (..._args: unknown[]) => ({})),
  usedInReads: [] as string[][],
  usedInSets: [] as unknown[],
  usedInReply: { available: true, repositories: [] } as { available: boolean; repositories: Array<{ repoRoot: string; off: string[] }>; newRepositoriesOff?: string[] },
  bridge: null as object | null,
  organizationStatus: (async () => []) as () => Promise<unknown[]>,
}));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridge: () => fixture.bridge }));
vi.mock("../../../platform/bridge/workspace-bridge", async (original) => ({
  ...await original<object>(),
  bridgeMcpUsedIn: async (_bridge: unknown, repoRoots: string[]) => { fixture.usedInReads.push([...repoRoots]); return fixture.usedInReply; },
  bridgeMcpSetUsedIn: async (_bridge: unknown, input: unknown) => { fixture.usedInSets.push(input); },
  bridgeMcpOrganizationStatus: () => fixture.organizationStatus(),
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
  canSwitchLocalUsedIn, canSwitchUsedIn, checkedRow, cloudCheckChanged, cloudRows, foundRows, inheritedRows, localRows, localUsedInRepositories, localViewRoots, localWriteParams,
  markLocalUsedHere, repositoryViewRows, rowOrigin, setMemberUse, setRepositoryAccount, setServerUsedIn, useCloudMcpSource, useLocalUsedIn,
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

  it("carry the logo chosen for a server, in every place it lives (Cust-MCP-Add-flows #2)", () => {
    const logo = pngLogo();
    const cloud = cloudRows([extension("a", "user", "mine", { logo }), extension("b", "organization", "shared", { logo: null }), extension("c", "user", "old")], { editable: true });
    expect(cloud.map((row) => row.customLogo)).toEqual([logo, undefined, undefined]);
    const servers = [{ name: "Docs", transport: "http", url: "https://docs.example/mcp" }, { name: "fs", command: "npx" }];
    const local = localRows({ servers, gateway: undefined, view: "local", storage: "local", canEdit: true, logos: { docs: logo, fs: "https://fs.example/logo.png" } });
    expect(local.map((row) => row.customLogo)).toEqual([logo, undefined]);
  });

  it("join a local layer with the exact gateway status and pause managed servers when it can't start", () => {
    const servers = [
      { name: "docs", transport: "http", url: "https://docs.example/mcp", auth: "oauth" },
      { name: "fs", command: "npx" },
    ];
    const rows = localRows({ servers, gateway: { running: true, error: null, servers: [
      { name: "docs", url: "https://docs.example/mcp", state: "connected", toolCount: 2, tools: ["a", "b"], readOnlyTools: ["a"], icons: [{ src: "https://docs.example/icon.png" }] },
    ] }, view: "local", storage: "local", canEdit: true });
    expect(rows[0]).toMatchObject({ key: "local:docs", toolCount: 2, tools: ["a", "b"], readOnlyTools: ["a"], needsAttention: false, icons: [{ src: "https://docs.example/icon.png" }] });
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

  it("say a command server couldn't start, with the engine's reason and last output (Cust-MCP-States #4)", () => {
    const servers = [
      { name: "playwright", transport: "stdio", command: "npx", args: ["-y", "@playwright/mcp"] },
      { name: "listener", transport: "stdio", command: "node", listen_url: "http://127.0.0.1:4000/mcp" },
      { name: "docs", transport: "http", url: "https://docs.example/mcp", auth: "oauth" },
    ];
    const failure = { at: "2026-12-16T10:00:00.000Z", detail: "The command exited with code 1.", lines: ["npm ERR! code ENOTFOUND"] };
    const rows = localRows({ servers, gateway: { running: true, error: null, servers: [] }, view: "local", storage: "local", canEdit: true, logs: [
      { name: "playwright", failure },
      { name: "listener", log: { path: "/logs/listener.log", lines: ["ready"], updatedAt: failure.at } },
      // A sign-in server goes through the gateway: its status says what failed.
      { name: "docs", failure: { ...failure, detail: "other" } },
    ] });
    expect(rows[0]).toMatchObject({ status: { label: "Couldn’t start" }, tone: "error", needsAttention: true, detail: failure.detail, startFailure: failure });
    expect(rows[0]!.logPath).toBeUndefined();
    expect(rows[1]).toMatchObject({ status: { label: "Starts with agent" }, logPath: "/logs/listener.log" });
    expect(rows[1]!.startFailure).toBeUndefined();
    expect(rows[2]!.startFailure).toBeUndefined();
    expect(rows[2]!.detail).toBeUndefined();
  });

  it("carry why a sign-in can't be used, from the control plane and from this computer's gateway (Cust-MCP-Signin #3, D33, D34)", () => {
    const cloud = cloudRows([
      extension("a", "user", "linear", { oauth: { status: "needs-auth", reason: "expired" } }),
      extension("b", "user", "notion", { oauth: { status: "needs-auth", reason: "client" } }),
      extension("c", "organization", "dev", { oauth: { status: "needs-auth", reason: "redirect" } }),
      extension("d", "user", "never", { oauth: { status: "needs-auth" } }),
      // A reason never outlives a sign-in.
      extension("e", "user", "fine", { oauth: { status: "connected", reason: "expired" } }),
    ], { editable: true });
    expect(cloud.map((row) => [row.status.action, row.status.signIn, row.needsAttention])).toEqual([
      ["connect", "expired", true], ["connect", "client", true], ["connect", "redirect", true], ["connect", undefined, true], ["check", undefined, false],
    ]);
    const local = localRows({ servers: [
      { name: "sentry", transport: "http", url: "https://sentry.example/mcp", auth: "oauth" },
      { name: "notion", transport: "http", url: "https://notion.example/mcp", auth: "oauth" },
    ], gateway: { running: true, error: null, callbackUrl: "http://127.0.0.1:4100/callback", servers: [
      { name: "sentry", url: "https://sentry.example/mcp", state: "needs-auth", toolCount: 0, reason: "expired" },
      { name: "notion", url: "https://notion.example/mcp", state: "needs-auth", toolCount: 0, reason: "client" },
    ] }, view: "local", storage: "local", canEdit: true });
    expect(local.map((row) => row.status.signIn)).toEqual(["expired", "client"]);
  });

  it("name who added each server and when, from the control plane and zeros.db", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 4, 12) });
    onTestFinished(() => { vi.useRealTimers(); });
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
    // A server imported from another tool says which (Cust-MCP-Drawer Metadata › Source).
    const imported = localRows({ servers: [{ name: "Docs", transport: "http", url: "https://docs.example/mcp" }, { name: "fs", command: "npx" }],
      gateway: undefined, view: "local", storage: "local", canEdit: true, addedAt: { docs: added }, importedFrom: { docs: "Cursor", fs: "Claude Code" } });
    expect(imported.map((row) => row.source)).toEqual(["Imported from Cursor · 2 Dec", "Imported from Claude Code"]);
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

  it("show a This computer server's last check from zeros.db after a restart, and the gateway's state for sign-in servers", () => {
    const checkedAt = "2026-12-17T05:00:00Z";
    const rows = localRows({
      servers: [
        { name: "FLORA", transport: "http", url: "https://agents.flora.ai/mcp" },
        { name: "docs", transport: "http", url: "https://docs.example/mcp" },
        { name: "down", transport: "http", url: "https://down.example/mcp" },
        { name: "linear", transport: "http", url: "https://linear.example/mcp", auth: "oauth" },
        { name: "never", transport: "http", url: "https://never.example/mcp" },
        { name: "off", transport: "http", url: "https://off.example/mcp", enabled: false },
      ],
      gateway: { running: true, error: null, servers: [{ name: "linear", url: "https://linear.example/mcp", state: "connected", toolCount: 4 }] },
      view: "local", storage: "local", canEdit: true,
      lastCheck: {
        flora: { status: "needs-auth", checkedAt },
        docs: { status: "connected", toolCount: 3, checkedAt },
        down: { status: "failed", failedStage: "transport", checkedAt },
        // A sign-in server reads its account from the gateway, not an older check.
        linear: { status: "needs-auth", checkedAt },
        off: { status: "needs-auth", checkedAt },
      },
    });
    expect(rows.map((row) => [row.status.label, row.status.action, row.toolCount, row.needsAttention])).toEqual([
      ["Sign-in required", "connect", undefined, true],
      ["Connected", "check", 3, false],
      ["Connection failed", "check", undefined, true],
      ["Connected", "check", 4, false],
      ["Needs connection", "check", undefined, false],
      ["Disabled", undefined, undefined, false],
    ]);
  });

  it("join how a server runs on this computer to the cloud's last check, by id (U1, Cust-MCP-Signin #3)", () => {
    const checkedAt = "2026-12-01T09:00:00.000Z";
    const keyed = { config: { name: "notion", transport: "http", url: "https://notion.example/mcp", auth: "header", header_name: "Authorization" } };
    const thisComputer = new Map([
      ["a", { organizationId: "org", id: "a", state: "connected" as const, toolCount: 12 }],
      ["b", { organizationId: "org", id: "b", state: "error" as const, toolCount: 0, detail: "fetch failed" }],
      ["c", { organizationId: "org", id: "c", state: "connected" as const, toolCount: 4 }],
      ["e", { organizationId: "org", id: "e", state: "error" as const, toolCount: 0 }],
    ]);
    const rows = cloudRows([
      extension("a", "user", "notion", { ...keyed, lastCheck: { status: "needs-auth", checkedAt } }),
      extension("b", "organization", "notion", { ...keyed, lastCheck: { status: "connected", toolCount: 12, checkedAt } }),
      extension("c", "organization", "notion", { ...keyed, lastCheck: { status: "connected", toolCount: 4, checkedAt } }),
      extension("d", "user", "notion", { ...keyed, lastCheck: { status: "connected", toolCount: 4, checkedAt } }),
      // Not checked in the cloud yet: one place's state alone reads as before.
      extension("e", "user", "notion", keyed),
    ], { editable: true, thisComputer });
    // The cloud's check keeps the row's status and its action; this computer's state comes beside it.
    expect(rows.map((row) => [row.status.label, row.thisComputer?.label, row.tone, row.needsAttention])).toEqual([
      ["Check API key", "Connected", "error", true],
      ["Connected", "Connection failed", "error", true],
      ["Connected", "Connected", "success", false],
      ["Connected", undefined, "success", false],
      ["Needs connection", "Connection failed", "neutral", false],
    ]);
    // A problem only this computer has gives the drawer its reason.
    expect(rows[1]!.detail).toBe("fetch failed");
    expect(rows[0]!.detail).toBeUndefined();
  });

  it("keep this computer's state beside a fresh check the drawer ran, as the row reads it (U1)", () => {
    const keyed = { config: { name: "notion", transport: "http", url: "https://notion.example/mcp", auth: "header", header_name: "Authorization" } };
    const thisComputer = new Map([["a", { organizationId: "org", id: "a", state: "error" as const, toolCount: 0, detail: "fetch failed" }],
      ["b", { organizationId: "org", id: "b", state: "connected" as const, toolCount: 3 }]]);
    const [a, b] = cloudRows([extension("a", "user", "notion", keyed), extension("b", "user", "notion", keyed)], { editable: true, thisComputer });
    // The cloud's fresh check works, this computer doesn't: the drawer reads both, as the row does.
    const works = checkedRow(a!, { status: "connected", stages: [], toolCount: 3 });
    expect([works.status.label, works.tone, works.toolCount, works.needsAttention]).toEqual(["Connected", "error", 3, true]);
    // The cloud refuses the key and this computer works: the drawer says so too.
    const refused = checkedRow(b!, { status: "needs-auth", stages: [] });
    expect([refused.tone, refused.needsAttention]).toEqual(["error", true]);
    // Without this computer's state the check alone sets it, as before.
    const [c] = cloudRows([extension("c", "user", "notion", keyed)], { editable: true });
    expect(checkedRow(c!, { status: "connected", stages: [], toolCount: 3 }).tone).toBe("success");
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
    // The tool a found server comes from, without the repository it was found in.
    expect(foundRows([{ source: "claude-project:/r", label: "Claude Code (project) · /r", path: "/x", exists: true, servers: [
      { name: "db", transport: "stdio", command: "db" },
    ] }], own).map((row) => row.foundIn)).toEqual(["Claude Code (project)"]);
  });
});

describe("managed servers and lost repositories", () => {
  it("say who sets a managed server instead of a connection state (Cust-MCP-Repos #3)", () => {
    const rows = inheritedRows([
      { name: "sentry", transport: "http", url: "https://sentry.example/mcp", source: "managed", auth: "oauth" },
      { name: "fs", transport: "stdio", command: "npx", source: "team" },
    ], new Set());
    expect(rows.map((row) => [row.status.label, row.tone, row.needsAttention])).toEqual([
      ["Set by this computer’s admin profile", "neutral", false],
      ["Set by your team’s settings", "neutral", false],
    ]);
  });

  it("mark a lost repository's own servers not running, and leave the rest (Cust-MCP-Repo-view #5)", () => {
    const cloud = cloudRows([
      extension("own", "user", "internal-docs", { repository: "acme/app", oauth: { status: "needs-auth" } }),
      extension("mine", "user", "linear"),
    ], { editable: true });
    const lost = repositoryViewRows("acme/app", cloud, [], undefined, true);
    expect(lost.own.map((row) => [row.key, row.notRunning, row.tone, row.needsAttention])).toEqual([["cloud:own", true, "neutral", false]]);
    expect(lost.also.map((row) => row.notRunning)).toEqual([undefined]);
    expect(repositoryViewRows("acme/app", cloud, []).own[0]!.notRunning).toBeUndefined();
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

  it("show an organization server your own off copy keeps off as Off for you, and nothing new without it (D57)", () => {
    const [byCopy, plain, turnedOff] = cloudRows([
      extension("a", "organization", "linear", { use: true, offByCopy: true, oauth: { status: "needs-auth" } }),
      extension("b", "organization", "docs", { use: true, oauth: { status: "needs-auth" } }),
      extension("c", "organization", "notion", { use: false, offByCopy: true }),
    ], { editable: true });
    expect([byCopy!.memberOff, byCopy!.offByCopy, byCopy!.tone, byCopy!.needsAttention]).toEqual([true, true, "neutral", false]);
    // A control plane with MCP_BOTH_RUN off sends no offByCopy: the row is as before.
    expect([plain!.memberOff, plain!.offByCopy, plain!.needsAttention]).toEqual([undefined, undefined, true]);
    expect([turnedOff!.memberOff, turnedOff!.offByCopy]).toEqual([true, true]);
  });

  it("list a repository's own servers, then what it gets from Myself, This computer and the organization (Cust-MCP-Repo-view #2)", () => {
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
      ["cloud:mine", false, false], ["local:postgres", false, false], ["cloud:shared", false, false], ["cloud:old", false, false], ["cloud:out", true, false],
    ]);
    expect(also.map((row) => rowOrigin(row, "Acme"))).toEqual(["Myself", "This computer", "Acme", "Acme", "Acme"]);
    expect(rowOrigin(also[2]!, null)).toBe("Organization");
  });

  it("keep a row switched in the list where it was until the view opens again (D83)", () => {
    const cloud = cloudRows([
      extension("a", "organization", "notion", { usedIn: { excluded: ["acme/app"] } }),
      extension("b", "organization", "sentry", { usedIn: { excluded: [] } }),
      extension("c", "organization", "vercel", { usedIn: { excluded: ["acme/app"] } }),
    ], { editable: true });
    const local = localRows({ servers: [{ name: "postgres", command: "pg" }], gateway: undefined, view: "local", storage: "local", canEdit: true });
    const list = (placed?: ReadonlyMap<string, boolean>) => repositoryViewRows("acme/app", cloud, local, placed).also.map((row) => [row.key, row.notUsedHere ?? false]);
    expect(list()).toEqual([["local:postgres", false], ["cloud:b", false], ["cloud:a", true], ["cloud:c", true]]);
    // notion was just switched on (it was off) and sentry off (it was on): each keeps its place, with its new state.
    const switched = cloudRows([
      extension("a", "organization", "notion", { usedIn: { excluded: [] } }),
      extension("b", "organization", "sentry", { usedIn: { excluded: ["acme/app"] } }),
      extension("c", "organization", "vercel", { usedIn: { excluded: ["acme/app"] } }),
    ], { editable: true });
    const placed = new Map([["cloud:a", false], ["cloud:b", true]]);
    expect(repositoryViewRows("acme/app", switched, local, placed).also.map((row) => [row.key, row.notUsedHere ?? false]))
      .toEqual([["local:postgres", false], ["cloud:b", true], ["cloud:a", false], ["cloud:c", true]]);
    // Opened again, each takes its usual place.
    expect(repositoryViewRows("acme/app", switched, local).also.map((row) => row.key)).toEqual(["local:postgres", "cloud:a", "cloud:b", "cloud:c"]);
  });

  it("leave a server out of a repository it doesn't name while New repositories is off", () => {
    const cloud = cloudRows([
      extension("a", "organization", "notion", { usedIn: { excluded: [], included: ["Acme/App"], newRepositories: false } }),
      extension("b", "user", "linear", { usedIn: { excluded: [], included: ["acme/web"], newRepositories: false } }),
      extension("c", "organization", "sentry", { usedIn: { excluded: ["acme/app"], included: ["acme/app"], newRepositories: false } }),
      extension("d", "organization", "vercel", { usedIn: { excluded: [], included: [], newRepositories: true } }),
    ], { editable: true });
    expect(repositoryViewRows("acme/app", cloud, []).also.map((row) => [row.key, row.notUsedHere ?? false]))
      .toEqual([["cloud:a", false], ["cloud:d", false], ["cloud:b", true], ["cloud:c", true]]);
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
    expect(localWriteParams({ previous: null, server: { name: "docs" }, importedFrom: "Cursor" })).toMatchObject({ importedFrom: "Cursor" });
    expect(localWriteParams({ previous: { name: "docs" }, server: { name: "docs" }, importedFrom: "Cursor" })).not.toHaveProperty("importedFrom");
    const user = localWriteParams({ previous: null, server: { name: "docs" } });
    expect(user).toEqual({ layer: "user", previous: null, server: { name: "docs" } });
    expect(cloudRequestTarget({ type: "WORKSPACE_REQUEST", op: "mcp.saveServer", params: user })).toBeNull();
    const repo = localWriteParams({ repoRoot: "/Users/me/app", previous: { name: "a" }, server: null });
    expect(repo).toEqual({ layer: "repo-local", repoRoot: "/Users/me/app", previous: { name: "a" } });
    expect(cloudRequestTarget({ type: "WORKSPACE_REQUEST", op: "mcp.deleteServer", params: repo })).toBeNull();
    // Tool rules (B16) go with a saved server, never with a removal.
    const rules = { v: 1 as const, defaults: { changes: "ask" as const } };
    expect(localWriteParams({ previous: null, server: { name: "docs" }, toolPermissions: rules })).toEqual({ layer: "user", previous: null, server: { name: "docs" }, toolPermissions: rules });
    expect(localWriteParams({ previous: { name: "a" }, server: null, toolPermissions: rules })).toEqual({ layer: "user", previous: { name: "a" } });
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

  it("sets this Mac's state of the organization's own servers beside the cloud's, and reads as before when the engine has none (U1)", async () => {
    const checkedAt = "2026-12-01T09:00:00.000Z";
    const keyed = { config: { name: "notion", transport: "http", url: "https://notion.example/mcp", auth: "header" }, lastCheck: { status: "needs-auth" as const, checkedAt } };
    fixture.bridge = { executionIdentity: { kind: "local" }, onExecutionIdentityChange: () => () => {} };
    fixture.organizationStatus = async () => [
      { organizationId: "org-c", id: "n", state: "connected", toolCount: 3 },
      // Another organization's server of the same id never reaches this one's rows.
      { organizationId: "org-x", id: "m", state: "connected", toolCount: 3 },
    ];
    try {
      await render("org-c");
      fixture.pending.get("key:org-c")!([extension("n", "user", "notion", keyed), extension("m", "user", "notion", keyed)]);
      await settle();
      expect(latest!.rows.map((row) => row.thisComputer?.label)).toEqual(["Connected", undefined]);

      // An older engine refuses the op: the rows keep the cloud's status alone.
      fixture.organizationStatus = async () => { throw new Error("Unknown op: mcp.organizationStatus"); };
      fixture.bridge = { executionIdentity: { kind: "local" }, onExecutionIdentityChange: () => () => {} };
      await render("org-d");
      fixture.pending.get("key:org-d")!([extension("n", "user", "notion", keyed)]);
      await settle();
      expect(latest!.rows.map((row) => [row.status.label, row.thisComputer])).toEqual([["Check API key", undefined]]);
    } finally {
      fixture.bridge = null;
      fixture.organizationStatus = async () => [];
    }
  });

  it("reads nothing without an organization", async () => {
    await render(null);
    expect(fixture.reads).toEqual([]);
    expect(latest!.rows).toEqual([]);
    expect(latest!.key).toBeNull();
  });
});

describe("Used in for This computer servers (D45, D85)", () => {
  const gateway = { running: true, error: null, servers: [] };
  const local = localRows({ servers: [{ name: "Postgres", command: "pg" }, { name: "files", command: "f" }], gateway, view: "local", storage: "local", canEdit: true });
  const off = new Map([["/Users/me/app", new Set(["postgres"])]]);

  it("switches only servers for every repository, by name without case, off in any of the view's checkouts", () => {
    expect(canSwitchLocalUsedIn(local[0]!)).toBe(true);
    const repoRow = localRows({ servers: [{ name: "docs", command: "d" }], gateway, view: "repo:p1", storage: "repo-local", repoRoot: "/Users/me/app", canEdit: true })[0]!;
    expect(canSwitchLocalUsedIn(repoRow)).toBe(false);
    expect(localUsedInRepositories(local[0]!, ["/Users/me/app"], off)).toBe(false);
    expect(localUsedInRepositories(local[0]!, ["/Users/me/web"], off)).toBe(true);
    expect(localUsedInRepositories(local[0]!, ["/Users/me/web", "/Users/me/app"], off)).toBe(false);
    expect(markLocalUsedHere(local, ["/Users/me/app"], off).map((row) => [row.key, !!row.notUsedHere, row.tone])).toEqual([
      [local[0]!.key, true, "neutral"], [local[1]!.key, false, local[1]!.tone],
    ]);
    expect(markLocalUsedHere(local, [], off)).toEqual(local);
    expect(markLocalUsedHere(local, ["/Users/me/app"], null)).toEqual(local);
  });

  it("finds a view's checkouts: the checkout itself, or those whose origin is the GitHub repository", () => {
    const projects = [
      { repoRoot: "/Users/me/app", originUrl: "git@github.com:Acme/App.git" },
      { repoRoot: "/Users/me/app-copy", originUrl: "https://github.com/acme/app" },
      { repoRoot: "/Users/me/web", originUrl: null },
    ];
    expect(localViewRoots({ repoRoot: "/Users/me/web" }, projects)).toEqual(["/Users/me/web"]);
    expect(localViewRoots({ githubRepository: "acme/app" }, projects)).toEqual(["/Users/me/app", "/Users/me/app-copy"]);
    expect(localViewRoots({ githubRepository: "acme/other" }, projects)).toEqual([]);
    expect(localViewRoots({}, projects)).toEqual([]);
  });

  it("lists a This computer server off here after every server used here", () => {
    const cloud = cloudRows([extension("n", "organization", "notion", { usedIn: { excluded: ["acme/app"] } }), extension("l", "user", "linear", { usedIn: { excluded: [] } })], { editable: true });
    const marked = markLocalUsedHere(local, ["/Users/me/app"], off);
    expect(repositoryViewRows("acme/app", cloud, marked).also.map((row) => row.key)).toEqual(["cloud:l", local[1]!.key, "cloud:n", local[0]!.key]);
  });

  describe("read from the Local engine", () => {
    let host: HTMLDivElement;
    let root: Root;
    let latest: ReturnType<typeof useLocalUsedIn> = null;
    const localBridge = { executionIdentity: { kind: "local" } } as never;
    const cloudBridge = { executionIdentity: { kind: "cloud", organizationId: "o", workspaceId: "w", epoch: 1 } } as never;
    function Probe({ bridge, execution, roots }: { bridge: never; execution: string; roots: string[] }) {
      latest = useLocalUsedIn({ bridge, execution, repoRoots: roots, active: true });
      return null;
    }
    const render = (bridge: never, execution: string, roots: string[]) => act(async () => root.render(createElement(Probe, { bridge, execution, roots })));
    const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

    beforeEach(() => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      fixture.usedInReads.length = 0;
      fixture.usedInSets.length = 0;
      fixture.usedInReply = { available: true, repositories: [{ repoRoot: "/Users/me/app", off: ["Postgres"] }] };
      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
    });
    afterEach(async () => {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    });

    it("reads the folders once, then sets and reads them again", async () => {
      await render(localBridge, "local:sidecar", ["/Users/me/web", "/Users/me/app"]);
      await settle();
      expect(fixture.usedInReads).toEqual([["/Users/me/app", "/Users/me/web"]]);
      expect([...latest!.off.get("/Users/me/app")!]).toEqual(["postgres"]);
      fixture.usedInReply = { available: true, repositories: [{ repoRoot: "/Users/me/app", off: [] }] };
      await act(async () => latest!.set({ name: "Postgres", repoRoots: ["/Users/me/app"], used: true }));
      await settle();
      expect(fixture.usedInSets).toEqual([{ name: "Postgres", repoRoots: ["/Users/me/app"], used: true }]);
      expect(latest!.off.get("/Users/me/app")!.size).toBe(0);
    });

    it("reads which servers new repositories don't use, and turns that on or off with the folders shown as used", async () => {
      await render(localBridge, "local:sidecar", ["/Users/me/app"]);
      await settle();
      // An engine before New repositories says nothing about it.
      expect(latest!.newOff).toBeNull();
      fixture.usedInReply = { available: true, repositories: [{ repoRoot: "/Users/me/app", off: [] }], newRepositoriesOff: ["Postgres"] };
      await act(async () => latest!.set({ name: "Postgres", repoRoots: ["/Users/me/app"], newRepositories: false }));
      await settle();
      expect(fixture.usedInSets).toEqual([{ name: "Postgres", repoRoots: ["/Users/me/app"], newRepositories: false }]);
      expect([...latest!.newOff!]).toEqual(["postgres"]);
    });

    it("refuses a change once the connection changed", async () => {
      const bridge = { executionIdentity: { kind: "local" } as Record<string, unknown> };
      await render(bridge as never, "local:sidecar", ["/Users/me/app"]);
      await settle();
      const stale = latest!;
      bridge.executionIdentity = { kind: "cloud", organizationId: "o", workspaceId: "w", epoch: 1 };
      await expect(stale.set({ name: "Postgres", repoRoots: ["/Users/me/app"], used: false })).rejects.toThrow("connection changed");
      expect(fixture.usedInSets).toEqual([]);
    });

    it("has none through a cloud connection, or while This computer servers come from settings files", async () => {
      await render(cloudBridge, "cloud:o:w:1", ["/Users/me/app"]);
      await settle();
      expect(fixture.usedInReads).toEqual([]);
      expect(latest).toBeNull();
      fixture.usedInReply = { available: false, repositories: [] };
      await render(localBridge, "local:sidecar", ["/Users/me/other"]);
      await settle();
      expect(latest).toBeNull();
    });
  });
});
