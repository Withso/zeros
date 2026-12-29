import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as promises from "node:fs/promises";
import { chmodSync, existsSync, linkSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { clearPromptFiles, createPromptFiles, PROMPT_FILE_LIMITS, tidyPromptFiles } from "../prompt-files";
import { createWorkspaceStorage } from "../workspace-storage";
import { fixtureSealing } from "./controller-fixtures";

vi.mock("node:fs/promises", async original => {
  const actual = await original<typeof promises>();
  return { ...actual, open: vi.fn(actual.open), statfs: vi.fn(actual.statfs) };
});

const HOST = randomUUID(), OTHER = randomUUID(), MIB = 1024 * 1024, DAY = 24 * 60 * 60_000;
const chat = { placement: "remote", accountId: "account-one", deviceId: randomUUID(), owner: "personal", ownerId: randomUUID(), projectId: "project", repositoryId: "repository",
  workspaceId: randomUUID(), chatId: "chat-one", accessRevision: "v1", pairingId: randomUUID(), hostId: HOST, profileId: randomUUID(), grantEpoch: 1, bindingGeneration: 1 } as const;
const picture = (size: number) => ({ attachmentId: randomUUID() as string, name: "private plan.png", mimeType: "image/png", size });

const dirs: string[] = [];
function fixture({ sealing = fixtureSealing(), accounts }: { sealing?: ReturnType<typeof fixtureSealing>; accounts?: () => string[] } = {}) {
  const dir = tempDir("zpf-");
  dirs.push(dir);
  const open = () => createPromptFiles(dir, sealing, { accounts });
  const names = () => { try { return readdirSync(join(dir, "message-files")); } catch { return []; } };
  const paths = () => names().map(name => join(dir, "message-files", name));
  return { dir, sealing, open, names, paths, files: open(), storage: createWorkspaceStorage(dir, sealing) };
}
type Files = ReturnType<typeof createPromptFiles>;
async function put(files: Files, bytes: Buffer, host = HOST, step = 700_001) {
  const file = picture(bytes.length), writer = (await files.begin(host, file))!;
  for (let at = 0; at < bytes.length; at += step) await writer.write(bytes.subarray(at, at + step));
  await writer.finish();
  return file;
}
const aged = (path: string, ms: number) => { const at = (Date.now() - ms) / 1000; utimesSync(path, at, at); };

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the files of messages that wait on this Mac", () => {
  it("come back byte for byte after a restart, from any place in them, and lie there sealed", async () => {
    const { files, open, paths, names } = fixture();
    for (const size of [0, 1, MIB, 2 * MIB + 77]) {
      const bytes = randomBytes(size), file = await put(files, bytes), kept = (await open().open(HOST, file.attachmentId))!;
      expect([kept.file, kept.digest]).toEqual([file, createHash("sha256").update(bytes).digest("hex")]);
      for (const [offset, length] of [[0, size], [MIB - 3, 10], [size, 5]] as const)
        expect((await kept.read(offset, length))!.equals(bytes.subarray(offset, offset + length))).toBe(true);
    }
    expect(paths().map(path => statSync(path).mode & 0o777)).toEqual([0o600, 0o600, 0o600, 0o600]);
    const words = Buffer.from("the secret of the plan ".repeat(200)), file = await put(files, words);
    const onDisk = paths().map(path => readFileSync(path)).filter(bytes => bytes.length < MIB).map(bytes => bytes.toString("latin1")).join("");
    for (const told of ["secret of the plan", "private plan", HOST]) expect(onDisk + names().join()).not.toContain(told);
    // The same file twice doesn't lie there alike.
    const again = await put(files, words), of = (id: string) => readFileSync(paths().find(path => path.includes(id))!);
    expect(of(file.attachmentId).subarray(0, words.length).equals(of(again.attachmentId).subarray(0, words.length))).toBe(false);
  });

  it("are there only once they are whole, and only for the computer they wait for", async () => {
    const { files, names } = fixture(), file = picture(10), writer = (await files.begin(HOST, file))!;
    await writer.write(Buffer.from("half "));
    expect(await files.open(HOST, file.attachmentId)).toBeNull();
    await expect(writer.finish()).rejects.toMatchObject({ code: "unavailable" });
    expect(names()).toEqual([]);
    const longer = (await files.begin(HOST, file))!;
    await expect(longer.write(Buffer.alloc(11))).rejects.toMatchObject({ code: "unavailable" });
    expect(names()).toEqual([]);
    const taken = (await files.begin(HOST, file))!;
    await taken.write(Buffer.alloc(10));
    await taken.abandon();
    await expect(taken.finish()).rejects.toMatchObject({ code: "unavailable" });
    expect(names()).toEqual([]);
    const whole = await put(files, Buffer.from("whole"));
    expect(await files.open(OTHER, whole.attachmentId)).toBeNull();
    // It is here already: nobody has to send it again.
    expect(await files.begin(HOST, whole)).toBeNull();
    expect((await (await files.open(HOST, whole.attachmentId))!.read(0, 5))!.toString()).toBe("whole");
  });

  it("belong to the newer try when a window was loaded again halfway", async () => {
    const { files, names } = fixture(), file = picture(4), first = (await files.begin(HOST, file))!;
    await first.write(Buffer.from("ab"));
    const second = (await files.begin(HOST, file))!;
    await expect(first.write(Buffer.from("cd"))).rejects.toMatchObject({ code: "unavailable" });
    await second.write(Buffer.from("wxyz"));
    await second.finish();
    expect((await (await files.open(HOST, file.attachmentId))!.read(0, 4))!.toString()).toBe("wxyz");
    expect(names()).toHaveLength(1);
  });

  it("count as gone once somebody changed, cut, swapped or shared them", async () => {
    const { files, paths } = fixture(), bytes = randomBytes(2 * MIB);
    const spoil = async (change: (path: string, data: Buffer) => void) => {
      const file = await put(files, bytes), path = paths().find(name => name.includes(file.attachmentId))!;
      change(path, readFileSync(path));
      const kept = await files.open(HOST, file.attachmentId);
      return kept && await kept.read(0, file.size);
    };
    expect((await spoil(() => {}))!.equals(bytes)).toBe(true);
    expect(await spoil((path, data) => { data[7]! ^= 1; writeFileSync(path, data); })).toBeNull();
    expect(await spoil((path, data) => writeFileSync(path, data.subarray(0, data.length - 1)))).toBeNull();
    expect(await spoil((path, data) => writeFileSync(path, data.subarray(9)))).toBeNull();
    expect(await spoil(path => writeFileSync(path, ""))).toBeNull();
    const piece = MIB + 16;
    expect(await spoil((path, data) => writeFileSync(path, Buffer.concat([data.subarray(piece, 2 * piece), data.subarray(0, piece), data.subarray(2 * piece)])))).toBeNull();
    expect(await spoil(path => chmodSync(path, 0o644))).toBeNull();
    expect(await spoil(path => linkSync(path, `${path}.twin`))).toBeNull();
    // One under another one's name.
    const [one, two] = [await put(files, bytes), await put(files, bytes)], at = (id: string) => paths().find(name => name.includes(id))!;
    writeFileSync(at(one.attachmentId), readFileSync(at(two.attachmentId)));
    expect(await files.open(HOST, one.attachmentId)).toBeNull();
  });

  it("wait while the keychain is locked, instead of counting as gone", async () => {
    const { files, sealing } = fixture(), file = await put(files, Buffer.from("later"));
    sealing.setAvailable(false);
    await expect(files.open(HOST, file.attachmentId)).rejects.toMatchObject({ code: "locked" });
    await expect(files.begin(HOST, picture(1))).rejects.toMatchObject({ code: "locked" });
    sealing.setAvailable(true);
    expect((await (await files.open(HOST, file.attachmentId))!.read(0, 5))!.toString()).toBe("later");
  });

  it("leave nothing behind when the disk is full, and room for everything else on it", async () => {
    const { files, names } = fixture(), real = (await vi.importActual<typeof promises>("node:fs/promises"));
    const free = (bytes: number) => vi.mocked(promises.statfs).mockImplementationOnce(async () => ({ bavail: bytes, bsize: 1 }) as never);
    free(PROMPT_FILE_LIMITS.reserveBytes + 99);
    await expect(files.begin(HOST, picture(100))).rejects.toMatchObject({ code: "no-space" });
    free(PROMPT_FILE_LIMITS.reserveBytes + 100);
    const first = (await files.begin(HOST, picture(100)))!;
    // What another one still has to write is taken into account.
    free(PROMPT_FILE_LIMITS.reserveBytes + 150);
    await expect(files.begin(HOST, picture(100))).rejects.toMatchObject({ code: "no-space" });
    await first.abandon();
    vi.mocked(promises.open).mockImplementationOnce(async (...input) => {
      const handle = await real.open(...input as Parameters<typeof real.open>);
      vi.spyOn(handle, "write").mockRejectedValue(Object.assign(new Error("full"), { code: "ENOSPC" }));
      return handle;
    });
    const writer = (await files.begin(HOST, picture(MIB)))!;
    await expect(writer.write(Buffer.alloc(MIB))).rejects.toMatchObject({ code: "no-space" });
    expect(names()).toEqual([]);
  });

  it("take one gigabyte at most, over all accounts of this Mac and with those still being written", async () => {
    const other = fixture(), mine = fixture({ accounts: () => [other.dir] }), gigabyte = PROMPT_FILE_LIMITS.totalBytes;
    await put(other.files, Buffer.alloc(1000));
    const [theirs] = other.paths(), real = statSync(theirs!).size;
    const begun: { abandon(): Promise<void> }[] = [];
    for (let left = gigabyte - real; left > 0; left -= 100_000_000) begun.push((await mine.files.begin(HOST, picture(Math.min(left, 100_000_000))))!);
    await expect(mine.files.begin(HOST, picture(1))).rejects.toMatchObject({ code: "files-full" });
    await begun[0]!.abandon();
    await (await mine.files.begin(HOST, picture(1)))!.abandon();
    for (const writer of begun) await writer.abandon();
  });
});

describe("clearing the files of waiting messages", () => {
  it("needs no keychain, takes one computer's or all, and stops one that is still being written", async () => {
    const { dir, files, names, sealing } = fixture(), here = await put(files, Buffer.from("here")), there = await put(files, Buffer.from("there"), OTHER);
    const reading = (await files.open(HOST, here.attachmentId))!, writing = (await files.begin(HOST, picture(2)))!;
    await writing.write(Buffer.from("a"));
    sealing.setAvailable(false);
    clearPromptFiles(dir, HOST);
    expect(names()).toEqual([expect.stringContaining(there.attachmentId)]);
    expect(await reading.read(0, 4)).toBeNull();
    await expect(writing.write(Buffer.from("b"))).rejects.toMatchObject({ code: "unavailable" });
    clearPromptFiles(dir);
    expect(names()).toEqual([]);
    sealing.setAvailable(true);
    // Also one that had only been asked for.
    const late = files.begin(HOST, picture(1));
    await vi.waitFor(() => expect(existsSync(join(dir, "message-files"))).toBe(true));
    clearPromptFiles(dir);
    await expect(late.then(writer => writer!.write(Buffer.from("x")))).rejects.toMatchObject({ code: "unavailable" });
    expect(names()).toEqual([]);
    // Nobody ever had a file there: no folder is made for it.
    const none = fixture();
    clearPromptFiles(none.dir);
    tidyPromptFiles(none.dir);
    clearPromptFiles(join(none.dir, "missing"));
    expect(readdirSync(none.dir)).toEqual([]);
  });

  it("happens by itself after thirty days, and at once to what a crash left unfinished", async () => {
    const { dir, files, names, paths } = fixture();
    const [old, young] = [await put(files, Buffer.from("old")), await put(files, Buffer.from("young"))], at = (id: string) => paths().find(path => path.includes(id))!;
    aged(at(old.attachmentId), 30 * DAY + 60_000);
    aged(at(young.attachmentId), 30 * DAY - 60_000);
    writeFileSync(join(dir, "message-files", "left.0.tmp"), "unfinished", { mode: 0o600 });
    const writing = (await files.begin(HOST, picture(1)))!;
    tidyPromptFiles(dir);
    expect(names()).toHaveLength(2);
    expect(await files.open(HOST, old.attachmentId)).toBeNull();
    expect(await files.open(HOST, young.attachmentId)).not.toBeNull();
    await writing.write(Buffer.from("x"));
    await writing.finish();
    expect(names()).toHaveLength(2);
  });

  it("follows the message: a file stays while anything written here names it, in whatever state", async () => {
    const { files, storage: { queue }, paths, names } = fixture(), ids = [1, 2, 3, 4, 5].map(() => randomUUID() as string);
    const [waits, sent, failed, written, alone] = [await put(files, Buffer.from("1")), await put(files, Buffer.from("2")), await put(files, Buffer.from("3")), await put(files, Buffer.from("4")), await put(files, Buffer.from("5"))];
    for (const [n, file] of [failed, sent, waits].entries()) await queue.putUnsent(chat, { operationId: ids[n]!, text: "with a file", files: [file] });
    await queue.claimUnsent(chat, ids[0]!);
    await queue.noteReceipt(chat, ids[0]!);
    await queue.retainFailedDraft(chat, ids[0]!);
    await queue.claimUnsent(chat, ids[1]!);
    await queue.keepDraft({ ...chat, chatId: "chat-two" }, { text: "", files: [written] });
    // Just added: the message that will name it is still being saved.
    await files.sweep();
    expect(names()).toHaveLength(5);
    const swept = async () => { for (const path of paths()) aged(path, 2 * 60_000); await files.sweep(); return [waits, sent, failed, written, alone].map(file => names().some(name => name.includes(file.attachmentId))); };
    expect(await swept()).toEqual([true, true, true, true, false]);
    await queue.settle(chat, ids[1]!);
    expect(await swept()).toEqual([true, false, true, true, false]);
    await queue.dismissFailedDraft(chat, ids[0]!);
    await queue.keepDraft({ ...chat, chatId: "chat-two" }, null);
    expect(await swept()).toEqual([true, false, false, false, false]);
    await queue.cancelUnsent(chat, ids[2]!);
    expect(await swept()).toEqual([false, false, false, false, false]);
  });

  it("deletes nothing while a message can't be read, or changes at the same moment", async () => {
    const { dir, files, storage: { queue }, sealing, paths, names } = fixture(), file = await put(files, Buffer.from("1")), id = randomUUID();
    await queue.putUnsent(chat, { operationId: id, text: "with a file", files: [file] });
    aged(paths()[0]!, 2 * 60_000);
    const saved = join(dir, readdirSync(dir).find(name => name.startsWith("workspace-queue-"))!), good = readFileSync(saved);
    writeFileSync(saved, "damaged", { mode: 0o600 });
    await files.sweep().catch(() => {});
    writeFileSync(saved, good, { mode: 0o600 });
    sealing.setAvailable(false);
    await files.sweep().catch(() => {});
    sealing.setAvailable(true);
    expect(names()).toHaveLength(1);
    // While the sweep reads one chat, a message of the other one is taken back into the box.
    const second = await put(files, Buffer.from("2")), other = { ...chat, chatId: "chat-two" }, secondId = randomUUID();
    await queue.putUnsent(other, { operationId: secondId, text: "with a file", files: [second] });
    for (const path of paths()) aged(path, 2 * 60_000);
    const unseal = sealing.unseal.bind(sealing);
    vi.spyOn(sealing, "unseal").mockImplementationOnce(async value => {
      const read = await unseal(value), [from, taken, left] = read.plainText.includes(file.attachmentId) ? [other, secondId, second] : [chat, id, file];
      await queue.cancelUnsent(from, taken);
      await queue.keepDraft({ ...chat, chatId: "chat-three" }, { text: "", files: [left] });
      return read;
    });
    await files.sweep();
    expect(names()).toHaveLength(2);
  });
});
