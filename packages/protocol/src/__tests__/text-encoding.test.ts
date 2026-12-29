import { describe, expect, it } from "vitest";
import { decodeAs, encodeText, encodingName, readText } from "../text-encoding";
import samples from "./fixtures/text-encodings.json";

const fromBase64 = (text: string) => Uint8Array.from(atob(text), character => character.charCodeAt(0));
const hex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], pair => parseInt(pair, 16));
const latin1 = (text: string) => Uint8Array.from(text, character => character.charCodeAt(0));
const utf8 = (text: string) => new TextEncoder().encode(text);
const written = (text: string, encoding: string) => {
  const result = encodeText(text, encoding);
  if ("missing" in result) throw new Error(`missing ${result.missing}`);
  return result.bytes;
};
const ENCODINGS = [
  ...[1250, 1251, 1252, 1253, 1254, 1255, 1256, 1257, 874].map(page => `windows-${page}`), ...[2, 7].map(part => `iso-8859-${part}`),
  "koi8-r", "gbk", "gb18030", "big5", "shift_jis", "euc-jp", "euc-kr",
];

/** The bytes in the samples were written by another program than the one under test. */
describe("files written in older encodings", () => {
  it.each(samples)("reads $language in $codec as it was written, or leaves it read only", ({ text, base64 }) => {
    const bytes = fromBase64(base64), read = readText(bytes)!;
    if (read.encoding === "unknown") return;
    expect(read.content).toBe(text);
    if (!read.encoding) return;
    expect(written(read.content, read.encoding)).toEqual(bytes);
    // An edit changes its own bytes and no others.
    const at = text.indexOf("\n") < 0 ? text.length : text.indexOf("\n");
    const edited = written(`${text.slice(0, at)} x${text.slice(at)}`, read.encoding), before = written(text.slice(0, at), read.encoding).length;
    expect(edited.subarray(0, before)).toEqual(bytes.subarray(0, before));
    expect(edited.subarray(before, before + 2)).toEqual(utf8(" x"));
    expect(edited.subarray(before + 2)).toEqual(bytes.subarray(before));
  });

  it("recognizes them, but not the encodings nobody writes any more or a handful of characters", () => {
    const unknown = samples.filter(({ base64 }) => readText(fromBase64(base64))!.encoding === "unknown").map(({ codec, text }) => text.length < 10 ? text : codec);
    // Node doesn't know all Korean syllables.
    expect(unknown.filter(name => name !== "cp949")).toEqual(["iso8859_15", "mac_roman", "cp866", "iso8859_5", "cp1258", "你好，世界。", "こんにちは、世界。"]);
  });

  it.each(samples)("reads $language in $codec the same after a long stretch of ASCII", ({ text, base64 }) => {
    const bytes = fromBase64(base64), ascii = "{\"id\":12,\"name\":\"value\"},".repeat(400);
    for (const before of [ascii, `${ascii}\n`]) {
      const read = readText(new Uint8Array([...utf8(before), ...bytes]))!;
      expect(read.encoding).toBe(readText(bytes)!.encoding);
      if (read.encoding !== "unknown") expect(read.content).toBe(before + text);
    }
  });

  it("looks at the whole file before it calls a file Western", () => {
    const western = latin1("résumé, café\n".repeat(1_000));
    expect(readText(western)!.encoding).toBe("windows-1252");
    for (const late of [[0x81], [0xd6, 0xd0], [0xcf, 0xf0, 0xe8]]) expect(readText(new Uint8Array([...western, ...late]))!.encoding).toBe("unknown");
  });

  it.each([
    ["café, naïve", "Windows-1252"], ["España", "Windows-1252"], ["São Paulo", "Windows-1252"], ["größe", "Windows-1252"], ["// © 2009", "Windows-1252"], ["Købmand", "Windows-1252"],
  ])("reads the short Western text %s", (text, name) => {
    const read = readText(latin1(text))!;
    expect(read.content).toBe(text);
    expect(encodingName(read.encoding)).toBe(name);
  });

  it.each([
    ["windows-1254", "Kıbrıs ve Türkiye Birleşik Krallık'tan sonra başladı"], ["windows-1254", "Kıbrıs"], ["windows-1250", "maďarština"], ["windows-1250", "Mađarska"],
    ["windows-1250", "gyűlés"], ["windows-1257", "rusų"], ["windows-1257", "Spānija"], ["iso-8859-2", "Šri Lanka"], ["iso-8859-2", "życie"], ["windows-1250", "życie"],
  ])("never reads %s text as Western: %s", (encoding, text) => {
    expect([text, new TextDecoder().decode(written(text, encoding))]).toContain(readText(written(text, encoding))!.content);
  });

  it.each([
    ["<?xml version=\"1.0\" encoding=\"windows-1251\"?>\n<a>бег</a>\n", "windows-1251"],
    ["<meta charset=\"gb2312\">\n<p>你好</p>\n", "gbk"], ["<meta charset=\"shift_jis\">\n<p>こんにちは</p>\n", "shift_jis"],
    ["# -*- coding: iso-8859-2 -*-\nx = \"kůň\"\n", "iso-8859-2"],
  ])("believes a file that names its encoding: %s", (text, encoding) => {
    expect(readText(written(text, encoding))).toEqual({ content: text, encoding });
  });

  it("doesn't believe a name that the bytes contradict", () => {
    const bytes = new Uint8Array([...utf8("<?xml version=\"1.0\" encoding=\"windows-1251\"?>\n<a>"), 0x98, ...utf8("</a>")]);
    expect(readText(bytes)!.encoding).not.toBe("windows-1251");
    expect(readText(latin1("<meta charset=\"utf-8\">\n<p>café</p>\n"))).toMatchObject({ encoding: "windows-1252" });
  });
});

describe("files that stay as they are today", () => {
  it.each(["", "plain", "größe → 你好 😀", "\ufeffmark\r\n"])("reads UTF-8 without naming an encoding: %j", text => {
    expect(readText(utf8(text))).toEqual({ content: text });
  });

  it("calls a file with zero bytes binary", () => {
    for (const bytes of [hex("0001"), hex("fffe000041000000"), hex("fffe00d84100"), hex("feff0000"), hex("fffe41")]) expect(["unknown", undefined]).toContain(readText(bytes)?.encoding);
    expect(readText(hex("0001"))).toBeNull();
    expect(readText(hex("fffe000041000000"))).toBeNull();
  });
});

describe("files that can't be saved", () => {
  const damaged = (text: string, at: number) => { const bytes = utf8(text); return new Uint8Array([...bytes.subarray(0, at), 0xe9, ...bytes.subarray(at)]); };

  it("leaves a damaged UTF-8 file read only instead of guessing another encoding", () => {
    for (const bytes of [damaged("größe = “12”\n", 0), damaged("你好，世界。", 3), new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0xe9])])
      expect(readText(bytes)).toEqual({ content: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes), encoding: "unknown" });
  });

  it.each(["Price: 20€", "Größe", "naïve", "→ next", "Привет", "你好", "“12”", "12 °C", "don’t"])("never reads one damaged character of %s as another alphabet", text => {
    const whole = utf8(text);
    whole.forEach((old, at) => {
      if (old < 0x80) return;
      const damages = [new Uint8Array([...whole.subarray(0, at), ...whole.subarray(at + 1)])];
      for (let byte = 0x80; byte <= 0xff; byte++) if (byte !== old) damages.push(whole.map((old, index) => index === at ? byte : old));
      for (const read of damages.map(bytes => readText(bytes)!)) if (read.encoding && read.encoding !== "unknown") expect(read.content.replace("\u00a0", "")).toBe(text);
    });
  });

  it.each([["windows-1251", "Привет"], ["windows-1253", "Γειά σου"], ["windows-1254", "Kıbrıs"], ["windows-1255", "שלום"], ["gbk", "你好世界"], ["shift_jis", "こんにちは"], ["euc-kr", "안녕하세요"], ["big5", "登入頁面"], ["koi8-r", "Привет"]])(
    "leaves a handful of characters in %s read only: %s", (encoding, text) => {
      expect(readText(written(text, encoding))!.encoding).toBe("unknown");
    });

  it("doesn't take a few letters for another alphabet because they come again and again", () => {
    for (const text of ["é".repeat(500), Array.from({ length: 200 }, (_, at) => `mot${at}é${"éèàù"[at % 4]}`).join(" ")])
      expect(readText(latin1(text))!.encoding).toBe("unknown");
  });

  it("leaves a file read only when a character has a second code, which a save would change", () => {
    const text = "この設定を保存すると、表示が変わります。もう一度やり直してください。";
    const usual = written(`${text}∵`, "shift_jis"), second = new Uint8Array([...written(text, "shift_jis"), 0xfa, 0x5b]);
    expect(new TextDecoder("shift_jis").decode(second)).toBe(`${text}∵`);
    expect(readText(usual)).toEqual({ content: `${text}∵`, encoding: "shift_jis" });
    expect(readText(second)!.encoding).toBe("unknown");
    expect(readText(second, "shift_jis")!.encoding).toBe("unknown");
  });
});

describe("the encoding a file was last read in", () => {
  it("stays when the letters that gave it away are gone, or say too little", () => {
    expect(readText(utf8("caf"), "windows-1252")).toEqual({ content: "caf", encoding: "windows-1252" });
    expect(readText(written("да", "windows-1251"))!.encoding).toBe("unknown");
    expect(readText(written("да", "windows-1251"), "windows-1251")).toEqual({ content: "да", encoding: "windows-1251" });
    expect(readText(written("ш", "koi8-r"), "koi8-r")).toEqual({ content: "ш", encoding: "koi8-r" });
  });

  it("gives way when the file was saved in another encoding since", () => {
    const russian = "Неверный пароль. Попробуйте ещё раз позже, изменения не сохранены.";
    expect(readText(utf8("café"), "windows-1252")).toEqual({ content: "café" });
    expect(readText(utf8("caf"), "utf-16le")).toEqual({ content: "caf" });
    expect(readText(written(russian, "windows-1251"), "windows-1252")).toEqual({ content: russian, encoding: "windows-1251" });
    expect(readText(written(russian, "utf-16le"), "windows-1252")).toEqual({ content: russian, encoding: "utf-16le" });
    for (const shown of ["unknown", "utf-8", "constructor", ""]) expect(readText(utf8("caf"), shown)).toEqual({ content: "caf" });
    // An older encoding can't hold this one, so the file was made UTF-8.
    expect(readText(utf8("a\u0001"), "windows-1252")).toEqual({ content: "a\u0001" });
  });
});

describe("writing", () => {
  it.each(ENCODINGS)("writes every character of %s so that it reads the same", encoding => {
    let text = "";
    for (let code = 0x20; code < 0x10000; code++) {
      if (code >= 0xd800 && code < 0xe000) continue;
      const character = String.fromCharCode(code);
      if ("bytes" in encodeText(character, encoding)) text += character;
    }
    if (encoding === "gb18030") text += "𠮷😀";
    expect(text.length).toBeGreaterThan(130);
    expect(decodeAs(written(text, encoding), encoding)).toBe(text);
  });

  it.each([
    ["windows-1252", "→"], ["windows-1252", "Ω"], ["iso-8859-2", "€"], ["gbk", "😀"], ["shift_jis", "é"], ["big5", "们"], ["windows-1251", "\ufffd"],
    // Neither of these can be shown, and neither belongs in a text file.
    ["windows-1252", "\u0001"], ["windows-1252", "\u0081"], ["windows-1252", "\u0000"], ["utf-16le", "\u0000"], ["gb18030", "\ud83d"], ["utf-16be", "\udc00"], ["windows-1252", "\ud83d"],
  ])("names the first character that %s doesn't have: %j", (encoding, character) => {
    expect(encodeText(`a\t${character}b →`, encoding)).toEqual({ missing: character });
  });

  it("keeps the byte order mark of UTF-16 out of the text and in the file", () => {
    for (const [encoding, name, bytes] of [["utf-16le", "UTF-16 LE", "fffe610092213dd800de"], ["utf-16be", "UTF-16 BE", "feff00612192d83dde00"]] as const) {
      expect(readText(hex(bytes))).toEqual({ content: "a→😀", encoding });
      expect(written("a→😀", encoding)).toEqual(hex(bytes));
      expect(encodingName(encoding)).toBe(name);
    }
  });

  it("names only encodings a file can be saved in", () => {
    expect(ENCODINGS.map(encodingName).filter(Boolean)).toHaveLength(ENCODINGS.length);
    for (const encoding of [undefined, "", "utf-8", "unknown", "toString"]) expect(encodingName(encoding)).toBeUndefined();
    expect(() => encodeText("a", "utf-8")).toThrow();
  });
});
