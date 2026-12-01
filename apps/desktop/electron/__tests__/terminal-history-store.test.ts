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
  it.each([true, false])("uses a private file (encryption available: %s)", async (encrypt) => {
    const store = await openStore(encrypt);
    const key = { folder, id: "one" };
    store.save(key, { text: "private fixture output", prefixLength: 0, pid: 1, hasInput: false });
    const file = join(directory, "terminal-history");
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      expect(fstatSync(fd).mode & 0o777).toBe(0o600);
      expect(readFileSync(fd).includes("private fixture output")).toBe(!encrypt);
    } finally {
      closeSync(fd);
    }
    expect((await openStore(encrypt)).read(key)?.text).toBe("private fixture output");
  });

  it("prunes expired and unhydrated identities without extending unchanged content", async () => {
    const store = await openStore();
    const expired = { folder, id: "expired" };
    const retained = { folder, id: "retained" };
    const orphan = { folder: "/fixtures/other", id: "retained" };
    const output = { text: "captured text", prefixLength: 0, pid: 1, hasInput: false };
    store.save(expired, output);
    time += week - 1;
    store.save(expired, output);
    store.save(retained, output);
    store.save(orphan, output);
    time += 1;
    const reopened = await openStore();
    reopened.retain([expired, retained]);
    expect(reopened.read(expired)).toBeUndefined();
    expect(reopened.read(orphan)).toBeUndefined();
    expect(reopened.read(retained)?.text).toBe(output.text);
  });

  it.each(["unavailable", "locked"])("keeps encrypted history while Keychain is %s", async (state) => {
    const key = { folder, id: "kept" };
    const closed = { folder, id: "closed" };
    const output = { text: "private history", prefixLength: 0, pid: 1, hasInput: false };
    const original = await openStore();
    original.save(key, output);
    original.save(closed, output);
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
    reopened.retain([key, closed]);
    reopened.remove([closed]);
    expect(() => reopened.save({ folder, id: "new" }, output)).toThrow("encryption is unavailable");
    expect(reopened.read(key)).toBeUndefined();
    expect(readFileSync(file)).toEqual(ciphertext);

    recovered = true;
    expect(reopened.read(key)?.text).toBe(output.text);
    expect(reopened.read(closed)).toBeUndefined();
  });

  it("drops unreadable ciphertext after a safeStorage key reset and starts saving again", async () => {
    const key = { folder, id: "surviving-tab" };
    const old = { text: "old ciphertext", prefixLength: 0, pid: 1, hasInput: true };
    (await openStore()).save(key, old);
    const file = join(directory, "terminal-history");
    const { TerminalHistoryStore } = await import("../terminal-history-store");
    const newCodec = {
      ...codec,
      encryptString: (value: string) => Buffer.from(`new-key:${value}`),
      decryptString(value: Buffer) {
        const decrypted = value.toString();
        if (decrypted.startsWith("new-key:")) return decrypted.slice(8);
        throw new Error("Error while decrypting the ciphertext provided to safeStorage.decryptString.");
      },
    };
    const recovered = new TerminalHistoryStore(file, newCodec, () => time);
    expect(recovered.read(key)).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    recovered.save(key, { ...old, text: "new history" });
    expect(new TerminalHistoryStore(file, newCodec, () => time).read(key)?.text).toBe("new history");
  });

  it("persists read recency across relaunch before the next eviction", async () => {
    const store = await openStore();
    const output = { text: "fixture", prefixLength: 0, pid: 1, hasInput: false };
    for (let index = 0; index < 50; index++) {
      time++;
      store.save({ folder, id: String(index) }, output);
    }
    time++;
    expect(store.read({ folder, id: "0" })?.text).toBe(output.text);
    store.flushRecency();
    const reopened = await openStore();
    time++;
    reopened.save({ folder, id: "50" }, output);
    expect(reopened.read({ folder, id: "0" })?.text).toBe(output.text);
    expect(reopened.read({ folder, id: "1" })).toBeUndefined();
  });

  it("returns consecutive non-latest reads without synchronously re-encrypting history", async () => {
    const { TerminalHistoryStore } = await import("../terminal-history-store");
    const encryptString = vi.fn(codec.encryptString);
    const store = new TerminalHistoryStore(join(directory, "terminal-history"), { ...codec, encryptString }, () => ++time);
    const output = { text: "fixture", prefixLength: 0, pid: 1, hasInput: false };
    const keys = ["one", "two", "three"].map(id => ({ folder, id }));
    for (const key of keys) store.save(key, output);
    encryptString.mockClear();
    expect(store.read(keys[0])?.text).toBe("fixture");
    expect(store.read(keys[1])?.text).toBe("fixture");
    expect(encryptString).not.toHaveBeenCalled();
    store.flushRecency();
    expect(encryptString).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("removes all desktop history while encryption is available: %s", async (encrypt) => {
    const key = { folder, id: "personal" };
    const organization = { folder: "/fixtures/organization", id: "managed" };
    const output = { text: "fixture history", prefixLength: 0, pid: 1, hasInput: true };
    const original = await openStore();
    original.save(key, output);
    original.save(organization, output);
    const store = await openStore(encrypt);
    const file = join(directory, "terminal-history");
    writeFileSync(`${file}.tmp`, "fixture");
    const clearGeneration = store.clear([key, organization]);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    expect((await openStore()).read(key)).toBeUndefined();
    expect((await openStore()).read(organization)).toBeUndefined();
    store.save(key, output);
    store.save(organization, output);
    expect(existsSync(file)).toBe(false);
    store.saveAll([{ key, output: { ...output, text: "after clear" }, clearGeneration }]);
    expect((await openStore(encrypt)).read(key)?.text).toBe("after clear");
    store.save(key, output);
    expect(store.read(key)?.text).toBe("after clear");
    const nextGeneration = store.clear([key, organization]);
    store.saveAll([{ key, output, clearGeneration }]);
    expect(store.read(key)).toBeUndefined();
    store.saveAll([{ key, output: { ...output, text: "after second clear" }, clearGeneration: nextGeneration }]);
    expect(store.read(key)?.text).toBe("after second clear");
    store.save({ folder, id: "new-tab" }, { ...output, text: "new history" });
    expect((await openStore(encrypt)).read({ folder, id: "new-tab" })?.text).toBe("new history");
  });

  it("does not make an expired observation fresh when a live mirror saves it on quit", async () => {
    const store = await openStore();
    const key = { folder, id: "idle" };
    const output = { text: "idle mirror output", prefixLength: 0, pid: 1, hasInput: false };
    const snapshot = { key, output, observedAt: time };
    store.saveAll([snapshot]);
    expect(store.read(key)?.text).toBe(output.text);
    time += week;
    expect(store.read(key)).toBeUndefined();
    store.saveAll([snapshot]);
    expect(store.read(key)).toBeUndefined();
    store.saveAll([{ ...snapshot, observedAt: time, output: { ...output, text: "new output" } }]);
    expect(store.read(key)?.text).toBe("new output");
  });

  it("evicts least recently read or changed history at both limits", async () => {
    const store = await openStore();
    const hot = { folder, id: "0" };
    const output = { text: "a", prefixLength: 0, pid: 1, hasInput: false };
    for (let index = 0; index < 50; index++) {
      time++;
      store.save({ folder, id: String(index) }, output);
    }
    time++;
    expect(store.read(hot)?.text).toBe("a");
    time++;
    store.save({ folder, id: "50" }, output);
    expect(store.read({ folder, id: "1" })).toBeUndefined();
    expect(store.read(hot)?.text).toBe("a");

    // JSON expands control codes, so exercise the actual bytes written to disk.
    const full = { ...output, text: "\u0000".repeat(24 * 1024) };
    const file = join(directory, "terminal-history");
    const paddedCodec = { ...codec, encryptString: (value: string) =>
      Buffer.concat([codec.encryptString(value), Buffer.alloc(value.length * 4)]) };
    const { TerminalHistoryStore } = await import("../terminal-history-store");
    const limited = new TerminalHistoryStore(file, paddedCodec, () => ++time);
    const size = vi.spyOn(paddedCodec, "encryptString");
    for (let index = 0; index < 50; index++) {
      limited.save({ folder, id: String(index) }, full);
    }
    expect(size).toHaveBeenCalled();
    expect(statSync(file).size).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(limited.read({ folder, id: "0" })).toBeUndefined();
  });
});
