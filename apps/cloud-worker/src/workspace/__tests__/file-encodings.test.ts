import { chmod, lstat, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import samples from "../../../../../packages/protocol/src/__tests__/fixtures/text-encodings.json";
import { FileService } from "../files";
import { repositoryFixture } from "./repository-fixture";

const CHANGED = "The file changed. Refresh it before saving; your draft is still available.";
const latin1 = (text: string) => Buffer.from(text, "latin1");
async function fixture(bytes: Buffer, name = "a.txt") {
  const { scope, root } = await repositoryFixture();
  const files = new FileService(scope), path = join(root, name);
  await writeFile(path, bytes);
  return { root, path, bytes: () => readFile(path),
    read: (params = {}) => files.handle("file.read", { path: name, ...params }) as Promise<Record<string, unknown>>,
    write: (params: Record<string, unknown>) => files.handle("file.write", { path: name, ...params }) };
}

describe("a file in an older encoding in a cloud workspace", () => {
  it("shows the right letters and saves only the typed space", async () => {
    const file = await fixture(latin1("café, naïve"));
    expect(await file.read()).toEqual({ kind: "text", path: "a.txt", bytes: 11, content: "café, naïve", encoding: "windows-1252" });
    expect(await file.write({ encodedText: "café, naïve ", encoding: "windows-1252", expectedContent: "café, naïve" })).toEqual({ kind: "success", path: "a.txt", bytes: 12 });
    expect(await file.bytes()).toEqual(latin1("café, naïve "));
  });

  it.each(samples)("keeps every byte of $language in $codec", async ({ text, base64 }) => {
    const bytes = Buffer.from(base64, "base64"), file = await fixture(bytes), { content, encoding } = await file.read();
    if (encoding === "unknown") return;
    expect(content).toBe(text);
    if (!encoding) return;
    expect(await file.write({ encodedText: `${text} `, encoding, expectedContent: text })).toMatchObject({ kind: "success" });
    const space = encoding === "utf-16le" ? [0x20, 0] : encoding === "utf-16be" ? [0, 0x20] : [0x20];
    expect(await file.bytes()).toEqual(Buffer.concat([bytes, Buffer.from(space)]));
  });

  it("refuses what an app without encodings sends, and leaves the file alone", async () => {
    const file = await fixture(latin1("café, naïve"));
    for (const request of [{ content: "caf\ufffd, na\ufffdve " }, { content: "caf\ufffd, na\ufffdve ", expectedContent: "caf\ufffd, na\ufffdve" }])
      expect(await file.write(request)).toEqual({ kind: "error", path: "a.txt", bytes: 0, error: CHANGED });
    expect(await file.bytes()).toEqual(latin1("café, naïve"));
  });

  it("refuses a save when the file no longer holds the text that was on screen", async () => {
    const file = await fixture(latin1("café"));
    const save = (expectedContent: string) => file.write({ encodedText: "x", encoding: "windows-1252", expectedContent });
    expect(await save("cafe")).toEqual({ kind: "error", path: "a.txt", bytes: 0, error: CHANGED });
    await writeFile(file.path, "café");
    expect(await save("café")).toEqual({ kind: "error", path: "a.txt", bytes: 0, error: CHANGED });
    await rm(file.path);
    expect(await save("café")).toEqual({ kind: "error", path: "a.txt", bytes: 0, error: CHANGED });
    expect(await readdir(file.root)).not.toContain("a.txt");
    for (const request of [{ encodedText: "x" }, { encodedText: "x", encoding: "windows-1252" }, { encodedText: "x", encoding: "windows-1252", expectedContent: "café", content: "x", convert: 1 }])
      await expect(file.write({ ...request, ...("content" in request ? { content: undefined } : {}) })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("names a letter the encoding doesn't have, and makes the file UTF-8 only when asked to", async () => {
    const file = await fixture(latin1("café")), save = { encodedText: "café → 😀", encoding: "windows-1252", expectedContent: "café" };
    await chmod(file.path, 0o755);
    expect(await file.write(save)).toMatchObject({ kind: "error", path: "a.txt", bytes: 0, missingCharacter: "→" });
    expect(await file.bytes()).toEqual(latin1("café"));
    expect(await file.write({ ...save, convert: true })).toEqual({ kind: "success", path: "a.txt", bytes: 14 });
    expect(await file.read()).toEqual({ kind: "text", path: "a.txt", bytes: 14, content: "café → 😀" });
    expect((await lstat(file.path)).mode & 0o777).toBe(0o755);
    expect((await readdir(file.root)).filter(name => name.startsWith(".zeros-write"))).toEqual([]);
  });

  it("keeps the encoding of an open file after its last accented letter is gone", async () => {
    const file = await fixture(latin1("caf"));
    expect(await file.read()).toEqual({ kind: "text", path: "a.txt", bytes: 3, content: "caf" });
    expect(await file.read({ encoding: "windows-1252" })).toMatchObject({ content: "caf", encoding: "windows-1252" });
  });

  it("marks a damaged UTF-8 file as unknown and lets no save repair it", async () => {
    const damaged = Buffer.concat([Buffer.from("größe = “12”\n"), Buffer.from([0xe9])]), file = await fixture(damaged);
    const content = damaged.toString("utf8");
    expect(await file.read()).toEqual({ kind: "text", path: "a.txt", bytes: damaged.length, content, encoding: "unknown" });
    for (const request of [{ content }, { content, expectedContent: content }, { encodedText: "x", encoding: "unknown", expectedContent: content }, { encodedText: "x", encoding: "windows-1252", expectedContent: content }])
      expect(await file.write(request)).toMatchObject({ kind: "error" });
    expect(await file.bytes()).toEqual(damaged);
  });

  it("reads and checks through a link inside the checkout", async () => {
    const file = await fixture(latin1("café"));
    await symlink("a.txt", join(file.root, "link.txt"));
    expect(await file.read({ path: "link.txt" })).toMatchObject({ content: "café", encoding: "windows-1252" });
    expect(await file.write({ path: "link.txt", content: "x" })).toMatchObject({ kind: "error", error: CHANGED });
    expect(await file.write({ path: "link.txt", encodedText: "cafè", encoding: "windows-1252", expectedContent: "café" })).toMatchObject({ kind: "success" });
  });
});

describe("UTF-8 in a cloud workspace", () => {
  it.each(["größe → 你好 😀\n", "\ufeffä\r\nb\r\n", ""])("reads and saves %j as before", async text => {
    const file = await fixture(Buffer.from(text));
    expect(await file.read()).toEqual({ kind: "text", path: "a.txt", bytes: Buffer.byteLength(text), content: text });
    expect(await file.write({ content: `${text}é` })).toEqual({ kind: "success", path: "a.txt", bytes: Buffer.byteLength(text) + 2 });
    expect(await file.write({ content: "x", expectedContent: `${text}é` })).toMatchObject({ kind: "success" });
    expect(await file.bytes()).toEqual(Buffer.from("x"));
  });
});
