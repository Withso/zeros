import { expect, it } from "vitest";
import { DesignPictureCache } from "@zeros/design-runtime/preview-cache";
import { PreviewDependencies } from "@zeros/design-runtime/preview-dependencies";

it("bounds verified pictures by content, metadata and count, preferring recent frames", () => {
  const cache = new DesignPictureCache(16, 2);
  cache.put("a", { png: "123" });
  cache.put("b", { png: "345" });
  expect(cache.get("a")?.png).toBe("123");
  cache.put("c", { png: "678" });
  expect(cache.get("b")).toBeUndefined();
  expect(cache.get("a")?.png).toBe("123");
  cache.put("a", { png: "123" }, 8);
  expect(cache.get("c")).toBeUndefined();
  cache.put("a", { png: "4" }, 20);
  expect(cache.get("a")).toBeUndefined();
  cache.put("b", { png: "1" });
  cache.clear();
  expect(cache.get("b")).toBeUndefined();
});

it("validates binary contents, missing files and the original read limits", async () => {
  const proof = new PreviewDependencies();
  const bytes = Buffer.from([0xff, 0x00, 0xfe]);
  proof.record("photo.png", 42, bytes);
  proof.record("missing.css", 11, null);
  const read = async (path: string, limit: number) => {
    expect(limit).toBe(path === "photo.png" ? 42 : 11);
    return path === "photo.png" ? bytes : null;
  };
  expect(await proof.matches(read)).toBe(true);
  expect(await proof.matches(async () => bytes)).toBe(false);
  bytes[0] = 0xfe;
  expect(await proof.matches(read)).toBe(false);
  await expect(proof.matches(async () => { throw new Error("cancelled"); })).rejects.toThrow("cancelled");
});
