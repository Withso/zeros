import { readFileSync } from "node:fs";
import { beforeAll, expect, it } from "vitest";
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

it("keeps reads, writes and the open frame closed", () => {
  const sha256 = "a".repeat(64);
  expect(local.FileLinkReadResultSchema.safeParse({ state: "ready", files: [{ path: "a", kind: "text", bytes: 1, sha256, content: "x" }] }).success).toBe(true);
  expect(local.FileLinkReadResultSchema.safeParse({ state: "ready", files: [] }).success).toBe(false);
  expect(local.FileLinkReadResultSchema.safeParse({ state: "ready", files: [{ path: "a", kind: "text", bytes: 1, sha256, content: "x", extra: 1 }] }).success).toBe(false);
  expect(local.FileLinkReadResultSchema.safeParse({ state: "git-busy" }).success).toBe(true);
  expect(local.FileLinkWriteParamsSchema.safeParse({ path: "a", mirrorText: "x", expectedMissing: true }).success).toBe(true);
  // A write is always guarded: by the exact text read, or by the file's absence.
  expect(local.FileLinkWriteParamsSchema.safeParse({ path: "a", mirrorText: "x" }).success).toBe(false);
  expect(local.FileLinkWriteParamsSchema.safeParse({ path: "a", mirrorText: "x", expectedMissing: false }).success).toBe(false);
  expect(local.FileLinkOpenFrameSchema.safeParse({ t: "link-open", clientId: crypto.randomUUID(), grant: "v1.eA.eA", paths: ["a"] }).success).toBe(true);
  expect(local.FileLinkOpenFrameSchema.safeParse({ t: "link-open", clientId: crypto.randomUUID(), grant: "v1.eA.eA", paths: ["a"], role: "source" }).success).toBe(false);
});
