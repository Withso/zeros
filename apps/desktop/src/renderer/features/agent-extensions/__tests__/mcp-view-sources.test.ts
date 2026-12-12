// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cloudRequestTarget } from "../../../platform/bridge/cloud-runtime-wire";
import type { CloudMcpExtension } from "../mcp-cloud-api";

const fixture = vi.hoisted(() => ({
  pending: new Map<string, (rows: unknown[]) => void>(),
  reads: [] as string[],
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
  };
});

const { cloudRows, foundRows, inheritedRows, localRows, localWriteParams, useCloudMcpSource } = await import("../customize/mcp-view-sources");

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

  it("join a local layer with the exact gateway status and fail managed servers when it can't start", () => {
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
    expect(down[0]).toMatchObject({ detail: "Gateway can't start", needsAttention: true });
    expect(down[1]!.needsAttention).toBe(false);
  });

  it("list managed and other tools' servers read-only, without the ones already added", () => {
    const own = new Set(["docs"]);
    expect(inheritedRows([{ name: "docs", transport: "http", url: "https://x", source: "managed" }, { name: "it", transport: "http", url: "https://it", source: "managed" }], own)
      .map((row) => [row.key, row.source, row.canEdit])).toEqual([["managed:it", "Managed", false]]);
    expect(foundRows([{ source: "cursor", label: "Cursor", path: "/x", exists: true, servers: [
      { name: "docs", transport: "http", url: "https://docs" }, { name: "linear", transport: "http", url: "https://linear" },
    ] }], own).map((row) => [row.key, row.source, row.needsAttention])).toEqual([["found:cursor:linear", "Found in Cursor", false]]);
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
