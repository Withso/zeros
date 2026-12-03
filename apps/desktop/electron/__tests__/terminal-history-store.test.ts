import { closeSync, constants, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let directory: string;
const folder = "/fixtures/local";
const week = 7 * 24 * 60 * 60 * 1000;
let time: number;
function xor(bytes: Buffer): Buffer {
  return Buffer.from(bytes.map((byte) => byte ^ 0x5a));
}

const codec = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => xor(Buffer.from(value)),
  encryptStringAsync: async (value: string) => xor(Buffer.from(value)),
  decryptString: (value: Buffer) => xor(value).toString(),
};

async function openStore(encrypt = true) {
  const { TerminalHistoryStore } = await import("../terminal-history-store");
  return new TerminalHistoryStore(join(directory, "terminal-history"), {
    ...codec, isEncryptionAvailable: () => encrypt,
  }, () => time);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "zeros-terminal-history-"));
  time = 1;
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("native Local terminal history file", () => {
  it("awaits async encryption before clearing an in-flight save", async () => {
    const { TerminalHistoryStore } = await import("../terminal-history-store");
    const file = join(directory, "terminal-history");
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    const asyncCodec = { ...codec, encryptStringAsync: vi.fn(async (text: string) => {
      await gate;
      return codec.encryptString(text);
    }) };
    const store = new TerminalHistoryStore(file, asyncCodec, () => time);
    const key = { folder, id: "pending" };
    const output = { text: "before clear", pid: 1, prefixLength: 0, hasInput: true };
    const save = store.save(key, output);
    try {
      await vi.waitFor(() => expect(asyncCodec.encryptStringAsync).toHaveBeenCalledOnce());
      const clear = store.clear([key]);
      release();
      await save;
      await clear;
      await store.save(key, output);
      expect(existsSync(file)).toBe(false);
    } finally { release(); }
  });

  it.each([true, false])("uses a private file (encryption available: %s)", async (encrypt) => {
    const store = await openStore(encrypt);
    const key = { folder, id: "one" };
    await store.save(key, { text: "private fixture output", prefixLength: 0, pid: 1, hasInput: false });
    const file = join(directory, "terminal-history");
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      expect(fstatSync(fd).mode & 0o777).toBe(0o600);
      expect(readFileSync(fd).includes("private fixture output")).toBe(!encrypt);
    } finally {
      closeSync(fd);
    }
    expect((await (await openStore(encrypt)).read(key))?.text).toBe("private fixture output");
  });

  it("reads legacy safeStorage files and wraps only the data key on subsequent writes", async () => {
    const { terminalHistoryCodec } = await import("../terminal-history-codec");
    const { TerminalHistoryStore } = await import("../terminal-history-store");
    const key = { folder, id: "legacy" };
    const output = { text: "legacy", pid: 1, prefixLength: 0, hasInput: false };
    const file = join(directory, "terminal-history");
    writeFileSync(file, Buffer.concat([Buffer.from([1]), codec.encryptString(JSON.stringify([
      { ...key, ...output, updatedAt: time, accessedAt: time },
    ]))]), { mode: 0o600 });
    const wrap = vi.fn(codec.encryptString);
    const cipher = terminalHistoryCodec({ ...codec, encryptString: wrap });
    const store = new TerminalHistoryStore(file, cipher, () => time);
    expect((await store.read(key))?.text).toBe("legacy");
    const text = "sensitive".repeat(2_000);
    const expectFailedSavePreservesSnapshot = async (next: typeof output, expected: string) => {
      const previous = readFileSync(file);
      writeFileSync(`${file}.tmp`, "occupied", { flag: "wx" });
      await expect(store.save(key, next)).rejects.toMatchObject({ code: "EEXIST" });
      expect(readFileSync(file)).toEqual(previous);
      expect((await new TerminalHistoryStore(file, cipher, () => time).read(key))?.text).toBe(expected);
    };
    await expectFailedSavePreservesSnapshot({ ...output, text }, output.text);
    wrap.mockClear();
    await store.save(key, { ...output, text });
    expect(wrap).toHaveBeenCalledOnce();
    expect(wrap.mock.calls[0][0]).toHaveLength(44);
    expect(readFileSync(file).includes("sensitive")).toBe(false);
    expect((await new TerminalHistoryStore(file, cipher, () => time).read(key))?.text).toBe(text);

    await expectFailedSavePreservesSnapshot(output, text);

    const damaged = readFileSync(file);
    damaged[damaged.length - 1] ^= 1;
    writeFileSync(file, damaged);
    const recovered = new TerminalHistoryStore(file, cipher, () => time);
    expect(await recovered.read(key)).toBeUndefined();
    await recovered.save(key, output);
    expect((await recovered.read(key))?.text).toBe("legacy");
  });

  it("prunes expired and unhydrated identities without extending unchanged content", async () => {
    const store = await openStore();
    const expired = { folder, id: "expired" };
    const retained = { folder, id: "retained" };
    const orphan = { folder: "/fixtures/other", id: "retained" };
    const output = { text: "captured text", prefixLength: 0, pid: 1, hasInput: false };
    await store.save(expired, output);
    time += week - 1;
    await store.save(expired, output);
    await store.save(retained, output);
    await store.save(orphan, output);
    time += 1;
    const reopened = await openStore();
    await reopened.retain([expired, retained]);
    expect(await reopened.read(expired)).toBeUndefined();
    expect(await reopened.read(orphan)).toBeUndefined();
    expect((await reopened.read(retained))?.text).toBe(output.text);
  });

  it.each(["unavailable", "locked"])("keeps encrypted history while Keychain is %s", async (state) => {
    const key = { folder, id: "kept" };
    const closed = { folder, id: "closed" };
    const output = { text: "private history", prefixLength: 0, pid: 1, hasInput: false };
    const original = await openStore();
    await original.save(key, output);
    await original.save(closed, output);
    const file = join(directory, "terminal-history");
    const ciphertext = readFileSync(file);

    let recovered = false;
    const { TerminalHistoryStore } = await import("../terminal-history-store");
    const reopened = new TerminalHistoryStore(file, {
      ...codec,
      isEncryptionAvailable: () => recovered || state === "locked",
      decryptString: (value) => {
        if (!recovered) throw new Error("Keychain locked");
        return codec.decryptString(value);
      },
    }, () => time);
    await reopened.retain([key, closed]);
    await reopened.remove([closed]);
    await expect(reopened.save({ folder, id: "new" }, output)).rejects.toThrow("encryption is unavailable");
    expect(await reopened.read(key)).toBeUndefined();
    expect(readFileSync(file)).toEqual(ciphertext);

    recovered = true;
    expect((await reopened.read(key))?.text).toBe(output.text);
    expect(await reopened.read(closed)).toBeUndefined();
  });

  it("drops unreadable ciphertext after a safeStorage key reset and starts saving again", async () => {
    const key = { folder, id: "surviving-tab" };
    const old = { text: "old ciphertext", prefixLength: 0, pid: 1, hasInput: true };
    await (await openStore()).save(key, old);
    const file = join(directory, "terminal-history");
    const { TerminalHistoryStore } = await import("../terminal-history-store");
    const newCodec = {
      ...codec,
      encryptStringAsync: async (value: string) => Buffer.from(`new-key:${value}`),
      decryptString(value: Buffer) {
        const decrypted = value.toString();
        if (decrypted.startsWith("new-key:")) return decrypted.slice(8);
        throw new Error("Error while decrypting the ciphertext provided to safeStorage.decryptString.");
      },
    };
    const recovered = new TerminalHistoryStore(file, newCodec, () => time);
    expect(await recovered.read(key)).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    await recovered.save(key, { ...old, text: "new history" });
    expect((await new TerminalHistoryStore(file, newCodec, () => time).read(key))?.text).toBe("new history");
  });

  it("persists read recency across relaunch before the next eviction", async () => {
    const store = await openStore();
    const output = { text: "fixture", prefixLength: 0, pid: 1, hasInput: false };
    for (let index = 0; index < 50; index++) {
      time++;
      await store.save({ folder, id: String(index) }, output);
    }
    time++;
    expect((await store.read({ folder, id: "0" }))?.text).toBe(output.text);
    await store.flushRecency();
    const reopened = await openStore();
    time++;
    await reopened.save({ folder, id: "50" }, output);
    expect((await reopened.read({ folder, id: "0" }))?.text).toBe(output.text);
    expect(await reopened.read({ folder, id: "1" })).toBeUndefined();
  });

  it("returns consecutive non-latest reads without synchronously re-encrypting history", async () => {
    const { TerminalHistoryStore } = await import("../terminal-history-store");
    const encryptString = vi.fn(codec.encryptStringAsync);
    const store = new TerminalHistoryStore(join(directory, "terminal-history"), { ...codec, encryptStringAsync: encryptString }, () => ++time);
    const output = { text: "fixture", prefixLength: 0, pid: 1, hasInput: false };
    const keys = ["one", "two", "three"].map(id => ({ folder, id }));
    for (const key of keys) await store.save(key, output);
    encryptString.mockClear();
    expect((await store.read(keys[0]))?.text).toBe("fixture");
    expect((await store.read(keys[1]))?.text).toBe("fixture");
    expect(encryptString).not.toHaveBeenCalled();
    await store.flushRecency();
    expect(encryptString).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("removes all desktop history while encryption is available: %s", async (encrypt) => {
    const key = { folder, id: "personal" };
    const organization = { folder: "/fixtures/organization", id: "managed" };
    const output = { text: "fixture history", prefixLength: 0, pid: 1, hasInput: true };
    const original = await openStore();
    await original.save(key, output);
    await original.save(organization, output);
    const store = await openStore(encrypt);
    const file = join(directory, "terminal-history");
    writeFileSync(`${file}.tmp`, "fixture");
    const clearGeneration = await store.clear([key, organization]);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    expect(await (await openStore()).read(key)).toBeUndefined();
    expect(await (await openStore()).read(organization)).toBeUndefined();
    await store.save(key, output);
    await store.save(organization, output);
    expect(existsSync(file)).toBe(false);
    await store.saveAll([{ key, output: { ...output, text: "after clear" }, clearGeneration }]);
    expect((await (await openStore(encrypt)).read(key))?.text).toBe("after clear");
    await store.save(key, output);
    expect((await store.read(key))?.text).toBe("after clear");
    const nextGeneration = await store.clear([key, organization]);
    await store.saveAll([{ key, output, clearGeneration }]);
    expect(await store.read(key)).toBeUndefined();
    await store.saveAll([{ key, output: { ...output, text: "after second clear" }, clearGeneration: nextGeneration }]);
    expect((await store.read(key))?.text).toBe("after second clear");
    await store.save({ folder, id: "new-tab" }, { ...output, text: "new history" });
    expect((await (await openStore(encrypt)).read({ folder, id: "new-tab" }))?.text).toBe("new history");
  });

  it("does not make an expired observation fresh when a live mirror saves it on quit", async () => {
    const store = await openStore();
    const key = { folder, id: "idle" };
    const output = { text: "idle mirror output", prefixLength: 0, pid: 1, hasInput: false };
    const snapshot = { key, output, observedAt: time };
    await store.saveAll([snapshot]);
    expect((await store.read(key))?.text).toBe(output.text);
    time += week;
    expect(await store.read(key)).toBeUndefined();
    await store.saveAll([snapshot]);
    expect(await store.read(key)).toBeUndefined();
    await store.saveAll([{ ...snapshot, observedAt: time, output: { ...output, text: "new output" } }]);
    expect((await store.read(key))?.text).toBe("new output");
  });

  it("evicts least recently read or changed history at both limits", async () => {
    const store = await openStore();
    const hot = { folder, id: "0" };
    const output = { text: "a", prefixLength: 0, pid: 1, hasInput: false };
    for (let index = 0; index < 50; index++) {
      time++;
      await store.save({ folder, id: String(index) }, output);
    }
    time++;
    expect((await store.read(hot))?.text).toBe("a");
    time++;
    await store.save({ folder, id: "50" }, output);
    expect(await store.read({ folder, id: "1" })).toBeUndefined();
    expect((await store.read(hot))?.text).toBe("a");

    // JSON expands control codes, so exercise the actual bytes written to disk.
    const full = { ...output, text: "\u0000".repeat(24 * 1024) };
    const file = join(directory, "terminal-history");
    const paddedCodec = { ...codec, encryptStringAsync: async (value: string) =>
      Buffer.concat([codec.encryptString(value), Buffer.alloc(value.length * 4)]) };
    const { TerminalHistoryStore } = await import("../terminal-history-store");
    await store.flushRecency();
    const limited = new TerminalHistoryStore(file, paddedCodec, () => ++time);
    const size = vi.spyOn(paddedCodec, "encryptStringAsync");
    for (let index = 0; index < 50; index++) {
      await limited.save({ folder, id: String(index) }, full);
    }
    expect(size).toHaveBeenCalled();
    expect(statSync(file).size).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(await limited.read({ folder, id: "0" })).toBeUndefined();
  });
});
