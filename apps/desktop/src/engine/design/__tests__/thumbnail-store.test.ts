import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { designPrivateStorageDirectory } from "../metadata-storage";
import {
  currentDesignThumbnailPipeline,
  designThumbnailSiblings,
  noteDesignThumbnailPipeline,
  readDesignThumbnailVersion,
  readStoredDesignThumbnail,
  resetDesignThumbnailStoreForTests,
  settleDesignThumbnailStoreForTests,
  storeDesignThumbnail,
  sweepDesignThumbnails,
} from "../thumbnail-store";

/** The start and end of a PNG the store accepts, `size` bytes long. */
function picture(width: number, height: number, size = 64): Buffer {
  const bytes = Buffer.alloc(Math.max(size, 36));
  Buffer.from("0000000049454e44ae426082", "hex").copy(bytes, bytes.length - 12);
  Buffer.from("89504e470d0a1a0a", "hex").copy(bytes);
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

const v = (digit: string) => digit.repeat(24);
const light = { theme: null, colorScheme: "light" as const, maxDimension: 128 };

describe("Design thumbnail store", () => {
  let data: string;
  let workspace: string;
  beforeEach(async () => {
    resetDesignThumbnailStoreForTests();
    data = await mkdtemp(path.join(tmpdir(), "zeros-thumbnail-store-"));
    process.env.ZEROS_DATA_DIR = data;
    workspace = path.join(data, "checkout");
    await mkdir(workspace);
  });
  afterEach(async () => {
    await settleDesignThumbnailStoreForTests();
    resetDesignThumbnailStoreForTests();
    delete process.env.ZEROS_DATA_DIR;
    await rm(data, { recursive: true, force: true });
  });

  it("keeps one picture per frame and variant, the newest generation replacing the older", async () => {
    expect(await storeDesignThumbnail(workspace, "design_a", "frame_1", light, { sourceVersion: v("1"), pipeline: "thumbnails-1:x", bytes: picture(128, 80) })).toBe(true);
    expect(await storeDesignThumbnail(workspace, "design_a", "frame_1", { ...light, colorScheme: "dark" }, { sourceVersion: v("1"), pipeline: "thumbnails-1:x", bytes: picture(128, 80) })).toBe(true);
    expect(await storeDesignThumbnail(workspace, "design_a", "frame_1", light, { sourceVersion: v("2"), pipeline: "thumbnails-1:x", bytes: picture(128, 81) })).toBe(true);
    expect(await readStoredDesignThumbnail(workspace, "design_a", "frame_1", light)).toMatchObject({ sourceVersion: v("2"), pipeline: "thumbnails-1:x", width: 128, height: 81 });
    expect(await readStoredDesignThumbnail(workspace, "design_a", "frame_1", { ...light, colorScheme: "dark" })).toMatchObject({ sourceVersion: v("1") });
    expect(await readStoredDesignThumbnail(workspace, "design_a", "frame_1", { ...light, maxDimension: 64 })).toBeNull();
    expect(await readStoredDesignThumbnail(workspace, "design_b", "frame_1", light)).toBeNull();
    const folder = path.join(designPrivateStorageDirectory(workspace), "thumbnails", "design_a", "frame_1");
    expect((await readdir(folder)).sort()).toHaveLength(2);
  });

  it("refuses unsafe names, non-PNG bytes and folders that lead outside private storage", async () => {
    for (const [directory, frame] of [["../x", "frame_1"], ["design_a", "../frame"], ["design_a", "frame/1"], ["other", "frame_1"]])
      expect(await storeDesignThumbnail(workspace, directory!, frame!, light, { sourceVersion: v("1"), pipeline: "p", bytes: picture(1, 1) })).toBe(false);
    expect(await storeDesignThumbnail(workspace, "design_a", "frame_1", light, { sourceVersion: v("1"), pipeline: "p", bytes: Buffer.from("not a png") })).toBe(false);
    expect(await storeDesignThumbnail(workspace, "design_a", "frame_1", light, { sourceVersion: "bad", pipeline: "p", bytes: picture(1, 1) })).toBe(false);
    const outside = path.join(data, "outside");
    await mkdir(outside);
    const directory = path.join(designPrivateStorageDirectory(workspace), "thumbnails", "design_a");
    await mkdir(directory, { recursive: true });
    await symlink(outside, path.join(directory, "frame_2"));
    expect(await storeDesignThumbnail(workspace, "design_a", "frame_2", light, { sourceVersion: v("1"), pipeline: "p", bytes: picture(1, 1) })).toBe(false);
    expect(await readdir(outside)).toEqual([]);
    await writeFile(path.join(outside, `128-light-_~${v("1")}~${"0".repeat(16)}.png`), picture(1, 1));
    expect(await readStoredDesignThumbnail(workspace, "design_a", "frame_2", light)).toBeNull();
  });

  it("takes the picture of exactly this version from another workspace, and keeps it here", async () => {
    const [first, second] = [path.join(data, "first"), path.join(data, "second")];
    await storeDesignThumbnail(first, "design_a", "frame_1", light, { sourceVersion: v("1"), pipeline: "p:1", bytes: picture(128, 81) });
    await storeDesignThumbnail(second, "design_a", "frame_1", light, { sourceVersion: v("2"), pipeline: "p:1", bytes: picture(128, 82) });
    await storeDesignThumbnail(second, "design_b", "frame_9", light, { sourceVersion: v("1"), pipeline: "p:1", bytes: picture(128, 83) });
    const siblings = await designThumbnailSiblings(workspace, "design_a");
    expect(siblings).toHaveLength(2);
    expect(await designThumbnailSiblings(first, "design_a")).toHaveLength(1);
    expect(await designThumbnailSiblings(workspace, "../design_a")).toEqual([]);
    const read = (sourceVersion: string, pipeline = "p:1", variant = light) =>
      readDesignThumbnailVersion(workspace, "design_a", "frame_1", variant, { sourceVersion, pipeline }, siblings);
    expect(await read(v("3"))).toBeNull();
    expect(await read(v("1"), "p:2")).toBeNull();
    expect(await read(v("1"), "p:1", { ...light, maxDimension: 64 })).toBeNull();
    expect(await readStoredDesignThumbnail(workspace, "design_a", "frame_1", light)).toBeNull();
    expect(await read(v("1"))).toMatchObject({ sourceVersion: v("1"), pipeline: "p:1", height: 81 });
    // One that was cut short is drawn again instead of handed on.
    const cut = path.join(designPrivateStorageDirectory(second), "thumbnails", "design_a", "frame_1");
    await writeFile(path.join(cut, (await readdir(cut))[0]!), picture(128, 82).subarray(0, 50));
    expect(await read(v("2"))).toBeNull();
    // The workspace that had one is asked first for the next frame.
    expect(siblings[0]).toBe(path.join(designPrivateStorageDirectory(first), "thumbnails", "design_a"));
    await rm(designPrivateStorageDirectory(first), { recursive: true });
    expect(await read(v("1"))).toMatchObject({ height: 81 });
  });

  it("follows no link out of private storage to another workspace's picture", async () => {
    const outside = path.join(data, "outside"), sibling = path.join(designPrivateStorageDirectory(path.join(data, "first")), "thumbnails", "design_a");
    await storeDesignThumbnail(path.join(data, "first"), "design_a", "frame_1", light, { sourceVersion: v("1"), pipeline: "p", bytes: picture(1, 1) });
    const [name] = await readdir(path.join(sibling, "frame_1"));
    await mkdir(outside);
    await writeFile(path.join(outside, name!), picture(1, 1));
    await symlink(outside, path.join(sibling, "frame_2"));
    await mkdir(path.join(sibling, "frame_3"));
    await symlink(path.join(outside, name!), path.join(sibling, "frame_3", name!));
    const siblings = await designThumbnailSiblings(workspace, "design_a");
    for (const [frame, found] of [["frame_1", true], ["frame_2", false], ["frame_3", false], ["../design_a/frame_1", false]] as const)
      expect(await readDesignThumbnailVersion(workspace, "design_a", frame, light, { sourceVersion: v("1"), pipeline: "p" }, siblings) !== null, frame).toBe(found);
  });

  it("names the last pipeline a capture reported as current, across a restart", async () => {
    expect(await currentDesignThumbnailPipeline()).toEqual({ pipeline: null, exact: false });
    await storeDesignThumbnail(workspace, "design_a", "frame_1", light, { sourceVersion: v("1"), pipeline: "thumbnails-1:old", bytes: picture(1, 1) });
    await noteDesignThumbnailPipeline("thumbnails-1:new");
    await settleDesignThumbnailStoreForTests();
    resetDesignThumbnailStoreForTests();
    expect(await currentDesignThumbnailPipeline()).toEqual({ pipeline: "thumbnails-1:new", exact: false });
    expect(await readStoredDesignThumbnail(workspace, "design_a", "frame_1", light)).toMatchObject({ pipeline: "thumbnails-1:old" });
  });

  it("trims each workspace and the total, least recently used first, leaving other storage alone", async () => {
    const other = path.join(data, "other-checkout");
    await mkdir(other);
    const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    for (const [index, target] of [workspace, workspace, workspace, other].entries()) {
      await storeDesignThumbnail(target, "design_a", `frame_${index}`, light, { sourceVersion: v("1"), pipeline: "p", bytes: picture(1, 1, 1000) });
    }
    const file = (target: string, frame: string) => path.join(designPrivateStorageDirectory(target), "thumbnails", "design_a", frame);
    // frame_0 was read recently; frame_1 is the least recently used.
    for (const [frame, days] of [["frame_0", 1], ["frame_1", 9], ["frame_2", 5]] as const) {
      const folder = file(workspace, frame);
      const when = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      for (const name of await readdir(folder)) await utimes(path.join(folder, name), when, when);
    }
    const temporary = path.join(file(workspace, "frame_0"), `.${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}.tmp`);
    await writeFile(temporary, "partial");
    await utimes(temporary, old, old);
    const unrelated = path.join(designPrivateStorageDirectory(workspace), "results.json");
    await writeFile(unrelated, "{}");
    await utimes(unrelated, old, old);
    expect(await sweepDesignThumbnails({ workspace: 2_500, total: 1_000_000 })).toEqual({ removed: 1, bytes: 1000 });
    expect(await readStoredDesignThumbnail(workspace, "design_a", "frame_1", light)).toBeNull();
    expect(await readStoredDesignThumbnail(workspace, "design_a", "frame_0", light)).not.toBeNull();
    expect(await readdir(file(workspace, "frame_0"))).toHaveLength(1);
    expect(await readdir(designPrivateStorageDirectory(workspace))).toContain("results.json");
    // The total is shared across workspaces.
    expect(await sweepDesignThumbnails({ workspace: 1_000_000, total: 2_000 })).toEqual({ removed: 1, bytes: 1000 });
    expect(await readStoredDesignThumbnail(workspace, "design_a", "frame_2", light)).toBeNull();
    expect(await readStoredDesignThumbnail(other, "design_a", "frame_3", light)).not.toBeNull();
  });
});
