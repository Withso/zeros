import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readWorkspaceFile } from "../read-file";
import { readWorkspaceMediaRange } from "../file-media";

const roots: string[] = [];
function fixture(name: string, size: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-stream-"));
  roots.push(root);
  fs.writeFileSync(path.join(root, name), "");
  fs.truncateSync(path.join(root, name), size);
  return root;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it.each([false, true])("streams a PDF instead of exposing its source as editable text (remote=%s)", async remote => {
  const root = fixture("report.PDF", 0);
  const bytes = Buffer.from("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF");
  fs.writeFileSync(path.join(root, "report.PDF"), bytes);
  const result = readWorkspaceFile(root, "report.PDF", { remote, streamMedia: true });
  expect(result).toMatchObject({ kind: "binary", bytes: bytes.length,
    media: { mimeType: "application/pdf", version: expect.any(String) } });
  expect(result.content).toBeUndefined();
  expect(await readWorkspaceMediaRange(root, { path: "report.PDF", version: result.media!.version, offset: 0, length: bytes.length }, remote))
    .toEqual({ base64: bytes.toString("base64"), bytes: bytes.length });
});

it.each([false, true])("returns metadata for a 200 MB image/video without reading bytes (remote=%s)", remote => {
  for (const name of ["large.mp4", "large.png"]) {
    const root = fixture(name, 200_000_000);
    const read = vi.spyOn(fs, "readSync");
    const readFile = vi.spyOn(fs, "readFileSync");
    const result = readWorkspaceFile(root, name, { remote, includeVideo: true, streamMedia: true });
    expect(result).toMatchObject({ kind: name.endsWith("mp4") ? "video" : "image", bytes: 200_000_000,
      media: { mimeType: name.endsWith("mp4") ? "video/mp4" : "image/png", version: expect.any(String) } });
    expect(result.dataUrl).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(readWorkspaceFile(root, name, { includeVideo: true }).kind).toBe("too-large");
  }
});

it("refuses sources over 200 MB before reading and preserves path authorization", () => {
  const root = fixture("large.mp4", 200_000_001);
  const read = vi.spyOn(fs, "readSync");
  expect(readWorkspaceFile(root, "large.mp4", { includeVideo: true, streamMedia: true }))
    .toMatchObject({ kind: "too-large", bytes: 200_000_001 });
  expect(read).not.toHaveBeenCalled();
  fs.writeFileSync(path.join(root, ".env"), "fixture");
  fs.symlinkSync(".env", path.join(root, "secret.mp4"));
  expect(readWorkspaceFile(root, "secret.mp4", { remote: true, streamMedia: true, includeVideo: true }).kind).toBe("error");
});

it.each([false, true])("reads only the requested bytes and fences replaced media (remote=%s)", async remote => {
  const root = fixture("clip.mp4", 200_000_000), target = path.join(root, "clip.mp4");
  const file = fs.openSync(target, "r+");
  fs.writeSync(file, Buffer.from([1, 2, 3, 4]), 0, 4, 180_000_000); fs.closeSync(file);
  const replacementPath = path.join(root, "replacement.mp4");
  const replacement = fs.openSync(replacementPath, "wx", 0o600);
  try { fs.writeFileSync(replacement, "replacement"); }
  finally { fs.closeSync(replacement); }
  const version = readWorkspaceFile(root, "clip.mp4", { remote, includeVideo: true, streamMedia: true }).media!.version;
  const read = vi.spyOn(fs, "read"), readAll = vi.spyOn(fs, "readFileSync");
  const args = { path: "clip.mp4", version, offset: 180_000_000, length: 4 };
  expect(await readWorkspaceMediaRange(root, args, remote)).toEqual({ base64: "AQIDBA==", bytes: 4 });
  expect(read.mock.calls[0].slice(2, 5)).toEqual([0, 4, 180_000_000]);
  expect(readAll).not.toHaveBeenCalled();
  await expect(readWorkspaceMediaRange(root, { ...args, length: 1024 * 1024 + 1 }, remote)).rejects.toThrow();
  await expect(readWorkspaceMediaRange(root, { ...args, offset: 200_000_000 }, remote)).resolves.toEqual({ bytes: 0, base64: "" });
  fs.renameSync(replacementPath, target);
  await expect(readWorkspaceMediaRange(root, args, remote)).rejects.toThrow(/changed/);
  await expect(readWorkspaceMediaRange(root, { ...args, path: "../outside.mp4" }, remote)).rejects.toThrow();
  fs.mkdirSync(path.join(root, ".ssh")); fs.writeFileSync(path.join(root, ".ssh", "private.mp4"), "secret");
  fs.symlinkSync(".ssh/private.mp4", path.join(root, "shortcut.mp4"));
  await expect(readWorkspaceMediaRange(root, { ...args, path: "shortcut.mp4" }, true)).rejects.toThrow();
});

it.each([false, true])("streams any file without a preview for download, bounded (remote=%s)", async remote => {
  const root = fixture("build.zip", 0);
  const bytes = Buffer.from([80, 75, 3, 4, 0, 0, 1, 2]);
  fs.writeFileSync(path.join(root, "build.zip"), bytes);
  const result = readWorkspaceFile(root, "build.zip", { remote, streamMedia: true });
  expect(result).toMatchObject({ kind: "binary", bytes: bytes.length,
    media: { mimeType: "application/octet-stream", version: expect.any(String) } });
  expect(await readWorkspaceMediaRange(root, { path: "build.zip", version: result.media!.version, offset: 0, length: bytes.length }, remote))
    .toEqual({ base64: bytes.toString("base64"), bytes: bytes.length });
  // Only a streaming reader gets the descriptor; older callers see the same result as before.
  expect(readWorkspaceFile(root, "build.zip", { remote })).toEqual({ kind: "binary", path: "build.zip", bytes: bytes.length });
  // Text too large to show also downloads; over the media cap it does not.
  fs.writeFileSync(path.join(root, "server.log"), "x".repeat(2_000_001));
  expect(readWorkspaceFile(root, "server.log", { remote, streamMedia: true }))
    .toMatchObject({ kind: "too-large", media: { mimeType: "application/octet-stream" } });
  fs.truncateSync(path.join(root, "server.log"), 200_000_001);
  expect(readWorkspaceFile(root, "server.log", { remote, streamMedia: true }).media).toBeUndefined();
  // Remote secrets stay unreadable through the range path too.
  fs.writeFileSync(path.join(root, ".env"), "SECRET=1");
  if (remote) await expect(readWorkspaceMediaRange(root, { path: ".env", version: "1:1:1:1:1", offset: 0, length: 1 }, true)).rejects.toThrow();
});
