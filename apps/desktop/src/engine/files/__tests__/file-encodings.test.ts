import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readWorkspaceMediaRange } from "../file-media";
import { readWorkspaceFile } from "../read-file";
import { writeWorkspaceFile } from "../write-file";

const CHANGED = "The file changed. Refresh it before saving; your draft is still available.";
const GBK_LINE = "c4e3bac3a3accac0bde7a1a3c7ebb1a3b4e6cec4bcfea1a3"; // 你好，世界。请保存文件。
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-encodings-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
const put = (name: string, bytes: Buffer) => fs.writeFileSync(path.join(root, name), bytes);
const bytes = (name: string) => fs.readFileSync(path.join(root, name));
const latin1 = (text: string) => Buffer.from(text, "latin1");

describe("a file in an older encoding on this computer", () => {
  it("shows the right letters and saves only the typed space", () => {
    put("a.txt", latin1("café, naïve"));
    const read = readWorkspaceFile(root, "a.txt");
    expect(read).toEqual({ kind: "text", path: "a.txt", bytes: 11, content: "café, naïve", encoding: "windows-1252" });
    expect(writeWorkspaceFile(root, "a.txt", "café, naïve ", { expectedContent: read.content, encoding: "windows-1252" }))
      .toEqual({ kind: "success", path: "a.txt", bytes: 12 });
    expect(bytes("a.txt")).toEqual(latin1("café, naïve "));
  });

  it("does the same with a Chinese file", () => {
    put("a.txt", Buffer.from(GBK_LINE, "hex"));
    const read = readWorkspaceFile(root, "a.txt");
    expect(read).toMatchObject({ kind: "text", content: "你好，世界。请保存文件。", encoding: "gbk" });
    expect(writeWorkspaceFile(root, "a.txt", `${read.content} `, { expectedContent: read.content, encoding: "gbk" })).toMatchObject({ kind: "success", bytes: 25 });
    expect(bytes("a.txt").toString("hex")).toBe(`${GBK_LINE}20`);
  });

  it("opens UTF-16 with a byte order mark as text and keeps the mark", () => {
    const file = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    put("a.txt", file("Name;Größe\r\n"));
    expect(readWorkspaceFile(root, "a.txt")).toMatchObject({ kind: "text", content: "Name;Größe\r\n", encoding: "utf-16le" });
    expect(writeWorkspaceFile(root, "a.txt", "Name;Größe→\r\n", { expectedContent: "Name;Größe\r\n", encoding: "utf-16le" })).toMatchObject({ kind: "success" });
    expect(bytes("a.txt")).toEqual(file("Name;Größe→\r\n"));
  });

  it("offers the bytes of a file that isn't UTF-8 for a download, together with its text", async () => {
    for (const file of [Buffer.from("fffe610092210a00", "hex"), latin1("café"), Buffer.from("Größe 你\xe9", "latin1")]) {
      put("a.txt", file);
      const read = readWorkspaceFile(root, "a.txt", { streamMedia: true });
      expect(read).toEqual({ ...readWorkspaceFile(root, "a.txt"), media: { mimeType: "application/octet-stream", version: expect.any(String) } });
      await expect(readWorkspaceMediaRange(root, { path: "a.txt", version: read.media!.version, offset: 0, length: read.bytes })).resolves.toMatchObject({ base64: file.toString("base64") });
    }
    for (const text of ["\ufeffgröße", "a \ufffd"]) {
      put("a.txt", Buffer.from(text));
      expect(readWorkspaceFile(root, "a.txt", { streamMedia: true })).toEqual(readWorkspaceFile(root, "a.txt"));
    }
  });

  it("still calls other files with zero bytes binary", () => {
    put("a.bin", Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]));
    put("b.bin", Buffer.from([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00]));
    expect(readWorkspaceFile(root, "a.bin")).toEqual({ kind: "binary", path: "a.bin", bytes: 8 });
    expect(readWorkspaceFile(root, "b.bin")).toEqual({ kind: "binary", path: "b.bin", bytes: 6 });
  });

  it("marks a UTF-8 file with one broken byte as unknown, and no save repairs it", () => {
    const broken = Buffer.concat([Buffer.from("größe = “12”\n"), Buffer.from([0xe9]), Buffer.from("\n")]);
    put("a.txt", broken);
    const read = readWorkspaceFile(root, "a.txt");
    expect(read).toMatchObject({ kind: "text", content: broken.toString("utf8"), encoding: "unknown" });
    for (const options of [undefined, { expectedContent: read.content }, { expectedContent: read.content, encoding: "unknown" }, { expectedContent: read.content, encoding: "windows-1252" }])
      expect(writeWorkspaceFile(root, "a.txt", `${read.content} `, options)).toMatchObject({ kind: "error" });
    expect(bytes("a.txt")).toEqual(broken);
  });

  it.each([
    ["plain", "größe → 你好\n"], ["a byte order mark", "\ufeffgröße\r\n"], ["Windows line ends", "ä\r\nb\nc\r\n"], ["nothing", ""],
  ])("reads and saves UTF-8 with %s as before", (_name, text) => {
    put("a.txt", Buffer.from(text));
    expect(readWorkspaceFile(root, "a.txt")).toEqual({ kind: "text", path: "a.txt", bytes: Buffer.byteLength(text), content: text });
    expect(writeWorkspaceFile(root, "a.txt", `${text}é`)).toEqual({ kind: "success", path: "a.txt", bytes: Buffer.byteLength(text) + 2 });
    expect(bytes("a.txt")).toEqual(Buffer.from(`${text}é`));
  });

  it("tells a � that is really in a UTF-8 file from a letter it couldn't read", () => {
    put("a.txt", Buffer.from("shows \ufffd here\n"));
    expect(readWorkspaceFile(root, "a.txt")).toMatchObject({ content: "shows \ufffd here\n", encoding: "utf-8" });
    expect(writeWorkspaceFile(root, "a.txt", "shows \ufffd here!\n")).toMatchObject({ kind: "success" });
  });

  it("refuses a save that doesn't name the encoding, as an older app sends it", () => {
    put("a.txt", latin1("café, naïve"));
    for (const content of ["café, naïve ", "caf\ufffd, na\ufffdve "])
      expect(writeWorkspaceFile(root, "a.txt", content)).toEqual({ kind: "error", path: "a.txt", bytes: 0, error: CHANGED });
    expect(writeWorkspaceFile(root, "a.txt", "x", { expectedContent: "caf\ufffd, na\ufffdve" })).toMatchObject({ kind: "error" });
    expect(bytes("a.txt")).toEqual(latin1("café, naïve"));
  });

  it("refuses a save when the file no longer holds the text that was on screen", () => {
    put("a.txt", latin1("café, naïve"));
    const save = (expectedContent?: string) => writeWorkspaceFile(root, "a.txt", "café", { expectedContent, encoding: "windows-1252" });
    expect(save("café")).toEqual({ kind: "error", path: "a.txt", bytes: 0, error: CHANGED });
    expect(save(undefined)).toEqual({ kind: "error", path: "a.txt", bytes: 0, error: CHANGED });
    put("a.txt", Buffer.from("café, naïve"));
    expect(save("café, naïve")).toEqual({ kind: "error", path: "a.txt", bytes: 0, error: CHANGED });
    fs.rmSync(path.join(root, "a.txt"));
    expect(save("café, naïve")).toEqual({ kind: "error", path: "a.txt", bytes: 0, error: CHANGED });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("refuses a save when another program changed only the bytes and not the letters", () => {
    // Shift JIS has two codes for ∵.
    const text = Buffer.from("82b182cc", "hex"), usual = Buffer.concat([text, Buffer.from("81e6", "hex")]), second = Buffer.concat([text, Buffer.from("fa5b", "hex")]);
    const save = (convert?: boolean) => writeWorkspaceFile(root, "a.txt", "この∵ ", { expectedContent: "この∵", encoding: "shift_jis", convert });
    put("a.txt", second);
    for (const convert of [undefined, true]) expect(save(convert)).toEqual({ kind: "error", path: "a.txt", bytes: 0, error: CHANGED });
    expect(bytes("a.txt")).toEqual(second);
    put("a.txt", usual);
    expect(save()).toMatchObject({ kind: "success" });
    expect(bytes("a.txt")).toEqual(Buffer.concat([usual, Buffer.from(" ")]));
  });

  it("reads a UTF-8 file once to save over it", () => {
    put("a.txt", Buffer.from("größe\n".repeat(50_000)));
    const read = vi.spyOn(fs, "readSync");
    try {
      expect(writeWorkspaceFile(root, "a.txt", "x")).toMatchObject({ kind: "success" });
      expect(read.mock.results.reduce((sum, result) => sum + (result.value as number), 0)).toBe(400_000);
    } finally { read.mockRestore(); }
  });

  it("names a letter the encoding doesn't have and writes nothing", () => {
    put("a.txt", latin1("café"));
    expect(writeWorkspaceFile(root, "a.txt", "café → 😀", { expectedContent: "café", encoding: "windows-1252" }))
      .toMatchObject({ kind: "error", path: "a.txt", bytes: 0, missingCharacter: "→" });
    put("b.txt", Buffer.from(GBK_LINE, "hex"));
    expect(writeWorkspaceFile(root, "b.txt", "你好😀", { expectedContent: "你好，世界。请保存文件。", encoding: "gbk" })).toMatchObject({ kind: "error", missingCharacter: "😀" });
    expect(bytes("a.txt")).toEqual(latin1("café"));
    expect(bytes("b.txt").toString("hex")).toBe(GBK_LINE);
    expect(fs.readdirSync(root).sort()).toEqual(["a.txt", "b.txt"]);
  });

  it("makes the file UTF-8 when asked to, but only from the text that was on screen", () => {
    put("a.txt", latin1("café"));
    const convert = (expectedContent: string) => writeWorkspaceFile(root, "a.txt", "café → 😀", { expectedContent, encoding: "windows-1252", convert: true });
    expect(convert("caf")).toEqual({ kind: "error", path: "a.txt", bytes: 0, error: CHANGED });
    expect(convert("café")).toEqual({ kind: "success", path: "a.txt", bytes: 14 });
    expect(bytes("a.txt")).toEqual(Buffer.from("café → 😀"));
    expect(readWorkspaceFile(root, "a.txt")).toEqual({ kind: "text", path: "a.txt", bytes: 14, content: "café → 😀" });
  });

  it("keeps the encoding of an open file after its last accented letter is gone", () => {
    put("a.txt", latin1("café"));
    expect(writeWorkspaceFile(root, "a.txt", "caf", { expectedContent: "café", encoding: "windows-1252" })).toMatchObject({ kind: "success" });
    expect(readWorkspaceFile(root, "a.txt")).toEqual({ kind: "text", path: "a.txt", bytes: 3, content: "caf" });
    expect(readWorkspaceFile(root, "a.txt", { encoding: "windows-1252" })).toMatchObject({ content: "caf", encoding: "windows-1252" });
    expect(writeWorkspaceFile(root, "a.txt", "cafè", { expectedContent: "caf", encoding: "windows-1252" })).toMatchObject({ kind: "success" });
    expect(bytes("a.txt")).toEqual(latin1("cafè"));
  });

  it("keeps the mode and the size limit of a saved file", () => {
    put("run.sh", latin1("# é\n"));
    fs.chmodSync(path.join(root, "run.sh"), 0o755);
    expect(writeWorkspaceFile(root, "run.sh", "# è\n", { expectedContent: "# é\n", encoding: "windows-1252" })).toMatchObject({ kind: "success" });
    expect(fs.statSync(path.join(root, "run.sh")).mode & 0o777).toBe(0o755);
    // The limit counts what is written: 1.5 million Cyrillic letters are 3 MB as UTF-8, but 1.5 MB here.
    const large = "привет ".repeat(214_000);
    put("large.txt", Buffer.from([0xef, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x20]));
    expect(writeWorkspaceFile(root, "large.txt", large, { expectedContent: "привет ", encoding: "windows-1251" })).toMatchObject({ kind: "success", bytes: large.length });
    expect(writeWorkspaceFile(root, "large.txt", "a".repeat(2_000_001), { expectedContent: large, encoding: "windows-1251" })).toMatchObject({ kind: "too-large" });
  });

  it("saves over a file that grew past the limit only while it is still UTF-8", () => {
    put("utf8.log", Buffer.from("ü".repeat(1_100_000)));
    put("latin.log", latin1("ü".repeat(2_100_000)));
    expect(writeWorkspaceFile(root, "utf8.log", "x")).toMatchObject({ kind: "success" });
    expect(writeWorkspaceFile(root, "latin.log", "x")).toMatchObject({ kind: "error" });
    expect(bytes("latin.log").length).toBe(2_100_000);
  });
});
