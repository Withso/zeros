import { readFileSync } from "node:fs";
import { beforeAll, expect, it, vi } from "vitest";
import { CloudFileLinkPasses, FILE_LINK_PASS } from "./passes.js";
import type { CloudFileLinks, FileLinkSnapshot } from "./store.js";
import * as local from "./contract.js";

let protocol: Record<string, any>;
const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../../packages/protocol/src/", import.meta.url);
beforeAll(async () => { protocol = await import(new URL("cloud-v2-file-links.ts", root).href); });

it("mirrors the shared file link contract exactly", () => {
  // The mirror is the shared file under a two-line header; any drift is a contract change in one place only.
  const shared = readFileSync(new URL("cloud-v2-file-links.ts", root), "utf8");
  const mirror = readFileSync(new URL("./contract.ts", import.meta.url), "utf8");
  expect(mirror.split("\n").slice(2).join("\n")).toBe(shared);
  expect(Object.keys(local).sort()).toEqual(Object.keys(protocol).sort());
  expect(local.FILE_LINK_FEATURE).toBe("file-link-v1");
  expect(local.FILE_LINK_LIMITS).toEqual(protocol.FILE_LINK_LIMITS);
});

it("accepts the CLI copy's paths only, and orders a grant's paths by their bytes", () => {
  for (const path of ["README.md", "docs/plan.txt", "a b/c_d-e.f"]) expect(local.FileLinkPathSchema.safeParse(path).success).toBe(true);
  for (const path of ["", "/abs", "a//b", "../up", ".git/config", "dir/.hidden", "node_modules/x", "keys/id_rsa", "x.pem", ".env", "a/b.env",
    "trailing.", "trailing ", "a".repeat(121)]) expect(local.FileLinkPathSchema.safeParse(path).success).toBe(false);
  expect(local.FileLinkPathListSchema.safeParse(["a", "a"]).success).toBe(false);
  expect(local.FileLinkPathListSchema.safeParse(Array.from({ length: 101 }, (_, i) => `f${i}`)).success).toBe(false);
  expect(local.fileLinkPathOrder(["b", "B", "a/z", "a"])).toEqual(["B", "a", "a/z", "b"]);
  expect(local.fileLinkPathsDigestInput(["b", "a"])).toBe('["a","b"]');
});

it("takes every visible name for file-link-v2, and refuses what could name something else", () => {
  for (const path of ["README.md", "app/(shop)/[id].tsx", "@scope/a+b.ts", "Größe/日本.md", "-x", "a".repeat(255)]) expect(local.FileLinkNameSchema.safeParse(path).success, path).toBe(true);
  for (const path of ["", "/abs", "a//b", "a/", "../up", "a/../b", ".git/config", "dir/.hidden", "node_modules/x", "keys/id_rsa", "x.pem", "a/b.env", "secrets/a", "trailing.",
    "trailing /a", "a\\b", "a\nb", "a\u0000b", "a\u009bb", "a\ud800b", "ü".repeat(128)]) expect(local.FileLinkNameSchema.safeParse(path).success, JSON.stringify(path)).toBe(false);
  expect(local.fileLinkFoldersDigestInput(["b", "a"])).toBe('{"folders":["a","b"]}');
  const frame = { t: "link-open", clientId: crypto.randomUUID(), grant: "v1.eA.eA" };
  for (const names of [{ v: 2, paths: ["[id].tsx"] }, { v: 2, folders: ["docs"] }]) expect(local.FileLinkOpenFrameSchema.safeParse({ ...frame, ...names }).success).toBe(true);
  for (const names of [{ paths: ["[id].tsx"] }, { folders: ["docs"] }, { v: 2, paths: ["a"], folders: ["docs"] }, { v: 2 }])
    expect(local.FileLinkOpenFrameSchema.safeParse({ ...frame, ...names }).success).toBe(false);
  expect(local.FileLinkCreateRequestSchema.safeParse({ source: { workspaceId: crypto.randomUUID() }, destination: { workspaceId: crypto.randomUUID() } }).success).toBe(false);
});

it("keeps reads, writes and the open frame closed", () => {
  const sha256 = "a".repeat(64);
  expect(local.FileLinkReadResultSchema.safeParse({ state: "ready", files: [{ path: "a", kind: "text", bytes: 1, sha256, content: "x" }] }).success).toBe(true);
  expect(local.FileLinkReadResultSchema.safeParse({ state: "ready", files: [] }).success).toBe(false);
  expect(local.FileLinkReadResultSchema.safeParse({ state: "ready", files: [{ path: "a", kind: "text", bytes: 1, sha256, content: "x", extra: 1 }] }).success).toBe(false);
  expect(local.FileLinkReadResultSchema.safeParse({ state: "git-busy" }).success).toBe(true);
  expect(local.FileLinkWriteParamsSchema.safeParse({ path: "a", mirrorText: "x", expectedMissing: true }).success).toBe(true);
  // A write is always guarded: by the digest of the text read, or by the file's absence; never by content.
  expect(local.FileLinkWriteParamsSchema.safeParse({ path: "a", mirrorText: "x", expectedSha256: sha256 }).success).toBe(true);
  expect(local.FileLinkWriteParamsSchema.safeParse({ path: "a", mirrorText: "x", expectedContent: "y" }).success).toBe(false);
  expect(local.FileLinkWriteParamsSchema.safeParse({ path: "a", mirrorText: "x", expectedSha256: "A".repeat(64) }).success).toBe(false);
  // A read asks for content within maxBytes, or for digests only; never both, never neither.
  expect(local.FileLinkReadParamsSchema.safeParse({ paths: ["a"], maxBytes: 1 }).success).toBe(true);
  expect(local.FileLinkReadParamsSchema.safeParse({ paths: ["a"], contents: false }).success).toBe(true);
  expect(local.FileLinkReadParamsSchema.safeParse({ paths: ["a"], contents: true }).success).toBe(false);
  expect(local.FileLinkReadParamsSchema.safeParse({ paths: ["a"], contents: false, maxBytes: 1 }).success).toBe(false);
  expect(local.FileLinkReadParamsSchema.safeParse({ paths: ["a"] }).success).toBe(false);
  // Links and special files are reported by kind alone, and a write can refuse one.
  expect(local.FileLinkReadResultSchema.safeParse({ state: "ready", files: [{ path: "a", kind: "text", bytes: 1, sha256 }] }).success).toBe(true);
  expect(local.FileLinkReadResultSchema.safeParse({ state: "ready", files: [{ path: "a", kind: "unsupported" }] }).success).toBe(true);
  expect(local.FileLinkReadResultSchema.safeParse({ state: "ready", files: [{ path: "a", kind: "unsupported", bytes: 1 }] }).success).toBe(false);
  expect(local.FileLinkWriteResultSchema.safeParse({ kind: "unsupported", path: "a" }).success).toBe(true);
  expect(local.FileLinkStopCodeSchema.options).toContain("unsupported_file");
  expect(local.FileLinkWriteParamsSchema.safeParse({ path: "a", mirrorText: "x" }).success).toBe(false);
  expect(local.FileLinkWriteParamsSchema.safeParse({ path: "a", mirrorText: "x", expectedMissing: false }).success).toBe(false);
  expect(local.FileLinkOpenFrameSchema.safeParse({ t: "link-open", clientId: crypto.randomUUID(), grant: "v1.eA.eA", paths: ["a"] }).success).toBe(true);
  expect(local.FileLinkOpenFrameSchema.safeParse({ t: "link-open", clientId: crypto.randomUUID(), grant: "v1.eA.eA", paths: ["a"], role: "source" }).success).toBe(false);
});

it("waits without dialing when the source stops between claiming and loading a file link", async () => {
  const side = { repository: null, access: true, repositoryHeld: true, accessEpoch: "1" };
  const link: FileLinkSnapshot = {
    id: "link", passId: "pass", creatorUserId: "owner", cursor: null, waiting: null, failures: 1,
    source: { ...side, workspaceId: "source", running: false, bootId: null },
    destination: { ...side, workspaceId: "destination", running: true, bootId: "boot" },
    paths: [{ path: "notes.md", confirmed: null, sending: null, skipped: null, folder: null, listed: true }], folders: [],
  };
  const finish = vi.fn(), route = vi.fn(), dial = vi.fn();
  const store = { load: async () => link, finish } as unknown as CloudFileLinks;
  const passes = new CloudFileLinkPasses({ store, route, dial, mintLink: vi.fn() });
  await passes.pass(link.id, link.passId);
  expect(finish).toHaveBeenCalledWith(link.id, link.passId, { waiting: null, failures: 1, nextMs: FILE_LINK_PASS.intervalMs, passed: false });
  expect(route).not.toHaveBeenCalled();
  expect(dial).not.toHaveBeenCalled();
});
