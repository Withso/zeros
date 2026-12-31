import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as promises from "node:fs/promises";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { accountControllerProfile, accountControllerRoots } from "../controller-identity";
import { clearLeftFiles, clearPromptFiles, createPromptFiles, PROMPT_FILE_LIMITS, tidyAllPromptFiles, tidyPromptFiles } from "../prompt-files";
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
/** So much longer the app has been open. */
const later = (ms: number) => { const at = performance.now() + ms; vi.spyOn(performance, "now").mockImplementation(() => at); };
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

  it("keep what the box calls them, sealed with them", async () => {
    const { files, open, paths } = fixture(), file = picture(1), source = { key: "terminal:1", label: "npm test --private" };
    const writer = (await files.begin(HOST, file, source))!;
    await writer.write(Buffer.from("x"));
    await writer.finish();
    expect(await open().open(HOST, file.attachmentId)).toMatchObject({ file, source });
    expect(paths().map(path => readFileSync(path, "latin1")).join()).not.toContain("npm test");
    // Most have no such name.
    expect(await files.open(HOST, (await put(files, Buffer.from("x"))).attachmentId)).not.toHaveProperty("source");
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

  it("stay the newer try's when the older one's disk answers last", async () => {
    const { files, names } = fixture(), file = picture(4), real = await vi.importActual<typeof promises>("node:fs/promises");
    let answer!: () => void, syncing = false;
    const slow = new Promise<void>(done => { answer = done; });
    vi.mocked(promises.open).mockImplementationOnce(async (...input) => {
      const handle = await real.open(...input as Parameters<typeof real.open>);
      vi.spyOn(handle, "sync").mockImplementation(async () => { syncing = true; await slow; });
      return handle;
    });
    const first = (await files.begin(HOST, file))!;
    await first.write(Buffer.from("abcd"));
    const late = first.finish().then(() => "done", error => error.code);
    await vi.waitFor(() => expect(syncing).toBe(true));
    const second = (await files.begin(HOST, file))!;
    await second.write(Buffer.from("wxyz"));
    await second.finish();
    answer();
    expect(await late).toBe("unavailable");
    expect((await (await files.open(HOST, file.attachmentId))!.read(0, 4))!.toString()).toBe("wxyz");
    expect(names()).toHaveLength(1);
  });

  it("take away only what they made themselves, and get no name after a sign-out", async () => {
    const { dir, files, paths, names } = fixture(), real = await vi.importActual<typeof promises>("node:fs/promises");
    /** What happens while the disk takes the last bytes. */
    const meanwhile = async (work: (temp: string, target: string) => void) => {
      vi.mocked(promises.open).mockImplementationOnce(async (...input) => {
        const handle = await real.open(...input as Parameters<typeof real.open>), temp = String(input[0]);
        vi.spyOn(handle, "sync").mockImplementation(async () => work(temp, temp.replace(/\.sealed\..*/, ".sealed")));
        return handle;
      });
      await expect(put(files, Buffer.from("abcd"))).rejects.toMatchObject({ code: "unavailable" });
    };
    await meanwhile((temp, target) => { rmSync(temp); writeFileSync(target, "of another try"); });
    expect(paths().map(path => readFileSync(path, "utf8"))).toEqual(["of another try"]);
    // Its half could not be removed at that moment.
    await meanwhile(temp => { const half = readFileSync(temp); clearPromptFiles(dir); writeFileSync(temp, half); });
    expect(names()).toEqual([]);
  });

  it("are replaced when they are saved again and what lies here is damaged, wherever", async () => {
    const { files, paths, names } = fixture(), bytes = randomBytes(2 * MIB + 5), file = await put(files, bytes), good = readFileSync(paths()[0]!);
    const again = async () => { const writer = await files.begin(HOST, file); if (!writer) return "here"; await writer.write(bytes); await writer.finish(); return "saved"; };
    expect(await again()).toBe("here");
    // In its first piece, in its last one, in what it says of itself, and cut.
    for (const change of [7, 2 * MIB + 40, good.length - 20, null]) {
      const bad = Buffer.from(good.subarray(0, change === null ? 100 : good.length));
      if (change !== null) bad[change]! ^= 1;
      writeFileSync(paths()[0]!, bad);
      expect([change, await again(), names().length]).toEqual([change, "saved", 1]);
      expect((await (await files.open(HOST, file.attachmentId))!.read(0, bytes.length))!.equals(bytes)).toBe(true);
    }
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
    await other.storage.queue.putUnsent(chat, { operationId: randomUUID(), text: "with a file", files: [await put(other.files, Buffer.alloc(1000))] });
    later(10_000);
    // A damaged one makes room for itself.
    const damaged = await put(mine.files, Buffer.alloc(1000));
    writeFileSync(mine.paths()[0]!, Buffer.alloc(statSync(mine.paths()[0]!).size));
    const real = [...other.paths(), ...mine.paths()].reduce((sum, path) => sum + statSync(path).size, 0);
    const begun: { abandon(): Promise<void> }[] = [];
    for (let left = gigabyte - real; left > 0; left -= 100_000_000) begun.push((await mine.files.begin(HOST, picture(Math.min(left, 100_000_000))))!);
    await expect(mine.files.begin(HOST, picture(1))).rejects.toMatchObject({ code: "files-full" });
    await (await mine.files.begin(HOST, damaged))!.abandon();
    await begun[0]!.abandon();
    await (await mine.files.begin(HOST, picture(1)))!.abandon();
    for (const writer of begun) await writer.abandon();
  });

  it("count only while they wait, or before anything could name them, and all of them while nobody can say", async () => {
    const other = fixture(), mine = fixture({ accounts: () => [other.dir] }), large = PROMPT_FILE_LIMITS.totalBytes - 2000;
    /** Whether so much more fits here. */
    const fits = async (size = large) => mine.files.begin(HOST, picture(Math.min(size, 100_000_000))).then(writer => writer!.abandon().then(() => true), (error: { code: string }) => error.code);
    const rest: { abandon(): Promise<void> }[] = [];
    for (let left = large; left > 0; left -= 100_000_000) rest.push((await mine.files.begin(HOST, picture(Math.min(left, 100_000_000))))!);
    for (const at of [mine, other]) {
      const file = await put(at.files, Buffer.alloc(1900)), id = randomUUID();
      // It just came. Its message is saved a moment later.
      expect(await fits(1000)).toBe("files-full");
      await at.storage.queue.putUnsent(chat, { operationId: id, text: "with a file", files: [file] });
      later(10_000);
      expect(await fits(1000)).toBe("files-full");
      // While the keychain is locked it can't be opened either. A message that can't be read says nothing about its files.
      const saved = join(at.dir, readdirSync(at.dir).find(name => name.startsWith("workspace-queue-"))!), good = readFileSync(saved);
      writeFileSync(saved, "damaged", { mode: 0o600 });
      expect(await fits(1000)).toBe("files-full");
      writeFileSync(saved, good, { mode: 0o600 });
      // It went out. Its file still lies here, and is in nobody's way.
      await at.storage.queue.claimUnsent(chat, id);
      await at.storage.queue.settle(chat, id);
      expect([await fits(1000), at.names().filter(name => name.endsWith(".sealed")).length]).toEqual([true, 1]);
    }
    for (const writer of rest) await writer.abandon();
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
    const late = createPromptFiles(dir, sealing).begin(HOST, picture(1));
    await vi.waitFor(() => expect(existsSync(join(dir, "message-files"))).toBe(true));
    clearPromptFiles(dir);
    await expect(late.then(writer => writer!.write(Buffer.from("x")))).rejects.toMatchObject({ code: "unavailable" });
    expect(names()).toEqual([]);
    // And one that waited for the keychain, also of a computer that was taken off then.
    for (const hostId of [undefined, HOST]) {
      let open!: (yes: boolean) => void;
      vi.spyOn(sealing, "available").mockImplementationOnce(() => new Promise<boolean>(done => { open = done; }));
      const asked = createPromptFiles(dir, sealing).begin(HOST, picture(1));
      clearPromptFiles(dir, hostId);
      open(true);
      await expect(asked).rejects.toMatchObject({ code: "unavailable" });
    }
    expect(names()).toEqual([]);
    // Whoever still holds this store after a sign-out can't write with it. The next sign-in opens a new one.
    const before = createPromptFiles(dir, sealing);
    clearPromptFiles(dir);
    await expect(before.begin(HOST, picture(1))).rejects.toMatchObject({ code: "unavailable" });
    await put(createPromptFiles(dir, sealing), Buffer.from("new"));
    clearPromptFiles(dir);
    // Nobody ever had a file there: no folder is made for it.
    const none = fixture();
    clearPromptFiles(none.dir);
    tidyPromptFiles(none.dir);
    clearPromptFiles(join(none.dir, "missing"));
    expect(readdirSync(none.dir)).toEqual([]);
  });

  it("happens by itself after thirty days, and at once to what a crash left unfinished", async () => {
    const { dir, files, names } = fixture(), start = Date.UTC(2026, 11, 29, 9), old = await put(files, Buffer.from("old"));
    writeFileSync(join(dir, "message-files", "left.0.tmp"), "unfinished", { mode: 0o600 });
    const writing = (await files.begin(HOST, picture(1)))!;
    tidyPromptFiles(dir, start);
    expect(names()).toHaveLength(2);
    await writing.write(Buffer.from("x"));
    await writing.finish();
    const waits = async () => [await files.open(HOST, old.attachmentId) !== null, names().length];
    // A second start on the same day counts for nothing.
    for (let day = 0; day < 30; day++) for (const hour of [0, 5]) tidyPromptFiles(dir, start + day * DAY + hour * 60 * 60_000);
    expect(await waits()).toEqual([true, 2]);
    tidyPromptFiles(dir, start + 30 * DAY);
    expect(await waits()).toEqual([false, 1]);
    tidyPromptFiles(dir, start + 31 * DAY);
    expect(names()).toEqual([]);
    expect(readdirSync(dir)).toEqual(["message-files"]);
  });

  it("isn't brought on by a wrong clock", async () => {
    const { dir, files, names, paths } = fixture();
    await put(files, Buffer.from("a"));
    // Years ahead once, saved in 2001, and back and forth.
    for (const at of [Date.UTC(2040, 0, 1), Date.now(), Date.UTC(2001, 0, 1), Date.now()]) tidyPromptFiles(dir, at);
    aged(paths()[0]!, 25 * 365 * DAY);
    tidyPromptFiles(dir);
    expect(names()).toHaveLength(1);
    // Nor while the message that will name it is still on its way.
    expect(await files.sweep()).toBe(true);
    expect(names()).toHaveLength(1);
  });

  it("counts a day once on a Mac whose clock is reset at every start", async () => {
    const { dir, files, names } = fixture(), start = Date.UTC(2026, 11, 29);
    await put(files, Buffer.from("a"));
    const starts = (day: number) => { for (const at of [Date.UTC(2001, 0, 1), start + day * DAY]) tidyPromptFiles(dir, at); };
    for (let day = 0; day < 29; day++) starts(day);
    expect(names()).toHaveLength(1);
    // The first start of all, in 2001, was a day of its own.
    starts(29);
    expect(names()).toEqual([]);
  });

  it("goes on past one that can't be removed, which counts as gone and is tried again at the next start", async () => {
    const { dir, files, names } = fixture(), kept: Awaited<ReturnType<typeof put>>[] = [];
    for (let n = 0; n < 4; n++) kept.push(await put(files, Buffer.from("x")));
    const stuck = names()[1]!, id = kept.find(file => stuck.includes(file.attachmentId))!, at = join(dir, "message-files", stuck), sealed = readFileSync(at);
    // A folder can't be removed as a file, whoever tests this.
    rmSync(at); mkdirSync(at);
    expect(() => clearPromptFiles(dir)).toThrow();
    expect(names()).toEqual([stuck]);
    rmdirSync(at); writeFileSync(at, sealed, { mode: 0o600 });
    const next = createPromptFiles(dir, fixtureSealing());
    expect(await next.open(HOST, id.attachmentId)).toBeNull();
    tidyPromptFiles(dir);
    expect(readdirSync(dir)).toEqual(["message-files"]);
    expect(names()).toEqual([]);
  });

  it("keeps one that is saved again where an old one could not be removed", async () => {
    const { dir, sealing, files, names } = fixture(), file = await put(files, Buffer.from("old")), at = join(dir, "message-files", names()[0]!), sealed = readFileSync(at);
    rmSync(at); mkdirSync(at);
    expect(() => clearPromptFiles(dir)).toThrow();
    rmdirSync(at); writeFileSync(at, sealed, { mode: 0o600 });
    const next = createPromptFiles(dir, sealing), writer = (await next.begin(HOST, file))!;
    await writer.write(Buffer.from("new"));
    await writer.finish();
    tidyPromptFiles(dir);
    expect((await (await next.open(HOST, file.attachmentId))!.read(0, 3))!.toString()).toBe("new");
  });

  it("isn't kept from its work by something else that lies beside the accounts", async () => {
    const userData = tempDir("zpu-");
    dirs.push(userData);
    const root = accountControllerProfile(userData, "one").root, roots = () => accountControllerRoots(userData), files = createPromptFiles(root, fixtureSealing(), { accounts: roots });
    writeFileSync(join(userData, "remote-hosts", "accounts", ".DS_Store"), "x");
    mkdirSync(join(userData, "remote-hosts", "accounts", "copy of an account"));
    await put(files, Buffer.from("x"));
    tidyAllPromptFiles(userData);
    expect([roots(), readdirSync(join(root, "message-files")).length]).toEqual([[root], 1]);
    clearLeftFiles(userData, { held: [] });
    expect(readdirSync(join(root, "message-files"))).toEqual([]);
  });

  it("follows the message: a file stays while anything written here names it, in whatever state", async () => {
    const { files, storage: { queue }, names } = fixture(), ids = [1, 2, 3, 4, 5].map(() => randomUUID() as string);
    const [waits, sent, failed, written, alone] = [await put(files, Buffer.from("1")), await put(files, Buffer.from("2")), await put(files, Buffer.from("3")), await put(files, Buffer.from("4")), await put(files, Buffer.from("5"))];
    for (const [n, file] of [failed, sent, waits].entries()) await queue.putUnsent(chat, { operationId: ids[n]!, text: "with a file", files: [file] });
    await queue.claimUnsent(chat, ids[0]!);
    await queue.noteReceipt(chat, ids[0]!);
    await queue.retainFailedDraft(chat, ids[0]!);
    await queue.claimUnsent(chat, ids[1]!);
    await queue.keepDraft({ ...chat, chatId: "chat-two" }, { text: "", files: [written] });
    // Just added: the message that will name it is still being saved.
    expect(await files.sweep()).toBe(true);
    expect(names()).toHaveLength(5);
    /** It goes at the second look that finds no name. Until then there is something to look after. */
    const swept = async () => { for (const _ of [1, 2]) { later(2 * 60_000); await files.sweep(); } expect(await files.sweep()).toBe(false); return [waits, sent, failed, written, alone].map(file => names().some(name => name.includes(file.attachmentId))); };
    expect(await swept()).toEqual([true, true, true, true, false]);
    await queue.settle(chat, ids[1]!);
    expect(await swept()).toEqual([true, false, true, true, false]);
    await queue.dismissFailedDraft(chat, ids[0]!);
    await queue.keepDraft({ ...chat, chatId: "chat-two" }, null);
    expect(await swept()).toEqual([true, false, false, false, false]);
    await queue.cancelUnsent(chat, ids[2]!);
    expect(await swept()).toEqual([false, false, false, false, false]);
    // A window that was loaded again hears that it is here already, and only then saves the message.
    const early = await put(files, Buffer.from("6"));
    later(2 * 60_000);
    expect(await files.begin(HOST, early)).toBeNull();
    await files.sweep();
    expect(names()).toHaveLength(1);
  });

  it("leaves a file that was without a name only for a moment, as when it is cut out of one box and put into another", async () => {
    const { files, open, storage: { queue }, names } = fixture(), file = await put(files, Buffer.from("1")), box = { ...chat, chatId: "chat-two" };
    const look = async (store = files) => { later(2 * 60_000); await store.sweep(); return names().length; };
    for (let n = 0; n < 3; n++) {
      await queue.keepDraft(box, { text: "", files: [file] });
      expect(await look()).toBe(1);
      await queue.keepDraft(box, null);
      expect(await look()).toBe(1);
    }
    // Also one that lies here since before the app's start.
    expect(await look(open())).toBe(0);
  });

  it("deletes nothing while a message can't be read, or changes at the same moment", async () => {
    const { dir, files, storage: { queue }, sealing, names } = fixture(), file = await put(files, Buffer.from("1")), id = randomUUID();
    await queue.putUnsent(chat, { operationId: id, text: "with a file", files: [file] });
    later(2 * 60_000);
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
    later(2 * 60_000);
    await queue.putUnsent(other, { operationId: secondId, text: "with a file", files: [second] });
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
