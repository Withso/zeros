import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ATTACHMENT_CHUNK_BYTES } from "@zeros/protocol/attachment-policy";
import type { AttachmentPiece, AttachmentProgress, MessageFile } from "../../../../../shared/remote-attachment-contract";
import { FILE_TOO_LARGE, RemoteAttachments, RemoteFileTakenOut } from "../remote-attachments";
import { messageFile, RemoteMessageFiles } from "../remote-message-files";
import { RemoteRefusedError } from "../remote-unavailable";

const target = { hostId: "host-1", workspaceId: "workspace-1" }, elsewhere = { hostId: "host-2", workspaceId: "workspace-2" };
const file = (n: number, size: number): MessageFile => ({ attachmentId: `66666666-6666-4666-8666-${String(n).padStart(12, "0")}`, name: `${n}.txt`, mimeType: "text/plain", size });
const bytesOf = (size: number) => Uint8Array.from({ length: size }, (_, at) => at * 7 % 251);
const MIB = ATTACHMENT_CHUNK_BYTES;
afterEach(() => { vi.useRealTimers(); });

/** A computer that takes pieces as the real one does: what it has it knows, and a piece in the wrong place moves nothing. */
function setup(answers: ((piece: AttachmentPiece) => AttachmentProgress | Error | undefined)[] = []) {
  const there = new Map<string, Uint8Array>(), at = { connected: true, hold: null as Promise<void> | null }, asked: string[] = [];
  const attach = vi.fn(async (_target: unknown, piece: AttachmentPiece): Promise<AttachmentProgress> => {
    const { attachmentId, name, offset, size } = piece, bytes = Buffer.from(piece.base64, "base64");
    asked.push(`${name} ${offset}+${bytes.length}`);
    await at.hold;
    const other = answers.shift()?.(piece);
    if (other instanceof Error) throw other;
    if (other) return other;
    const had = there.get(attachmentId) ?? new Uint8Array();
    if (offset > had.length) return { attachmentId, state: "restart" };
    const now = offset + bytes.length > had.length ? Buffer.concat([had.subarray(0, offset), bytes]) : had;
    there.set(attachmentId, now);
    if (now.length < size) return { attachmentId, state: "receiving", received: now.length };
    expect(createHash("sha256").update(now).digest("hex")).toBe(piece.digest);
    return { attachmentId, state: "attached" };
  });
  const detach = vi.fn(async (_target: unknown, attachmentId: string) => { there.delete(attachmentId); });
  const has = vi.fn(async (_target: unknown, attachmentId: string) => there.has(attachmentId));
  const files = new RemoteAttachments({ connected: () => at.connected, name: hostId => hostId === target.hostId ? "studio" : undefined, attach, detach, has });
  const percents: number[] = [];
  return { there, at, asked, attach, detach, has, files, percents, send: (of: MessageFile, bytes?: Blob, to = target) => files.send(to, of, bytes, percent => { percents.push(percent); }) };
}
const uncertain = () => new RemoteRefusedError("uncertain"), refused = (reason: string) => () => new RemoteRefusedError(reason);

it("asks first how far a file got, sends the rest piece by piece, and says how far it is", async () => {
  const w = setup(), bytes = bytesOf(2 * MIB + 10), notes = file(1, bytes.length);
  await w.send(notes, new Blob([bytes]));
  expect(w.asked).toEqual(["1.txt 0+0", `1.txt 0+${MIB}`, `1.txt ${MIB}+${MIB}`, `1.txt ${2 * MIB}+10`]);
  expect(Buffer.from(w.there.get(notes.attachmentId)!).equals(Buffer.from(bytes))).toBe(true);
  expect(w.percents).toEqual([0, 0, 49, 99]);
  // It is there: a second Send, or the same file shown again, asks nothing.
  await w.send(notes);
  expect(w.asked).toHaveLength(4);
  const empty = file(2, 0);
  await w.send(empty, new Blob());
  expect(w.asked.slice(4)).toEqual(["2.txt 0+0"]);
});

it("goes on where it stood after a lost answer and after a lost connection", async () => {
  const w = setup([() => undefined, () => undefined, uncertain, () => undefined, () => undefined, refused("not-connected")]), bytes = bytesOf(3 * MIB), film = file(1, bytes.length);
  await expect(w.send(film, new Blob([bytes]))).rejects.toThrow("Connect to that computer first.");
  // The lost piece is looked up. It never came, so it goes again.
  expect(w.asked).toEqual(["1.txt 0+0", `1.txt 0+${MIB}`, `1.txt ${MIB}+${MIB}`, "1.txt 0+0", `1.txt ${MIB}+${MIB}`, `1.txt ${2 * MIB}+${MIB}`]);
  w.asked.length = 0;
  // Its bytes needn't be handed over again.
  await w.send(film);
  expect(w.asked).toEqual(["1.txt 0+0", `1.txt ${2 * MIB}+${MIB}`]);
  expect(Buffer.from(w.there.get(film.attachmentId)!).equals(Buffer.from(bytes))).toBe(true);
});

it("begins again when its computer has nothing of it any more, but not without end", async () => {
  const w = setup([() => undefined, () => undefined, ({ attachmentId }) => { w.there.clear(); return { attachmentId, state: "restart" }; }]), bytes = bytesOf(2 * MIB), film = file(1, bytes.length);
  await w.send(film, new Blob([bytes]));
  expect(w.asked).toEqual(["1.txt 0+0", `1.txt 0+${MIB}`, `1.txt ${MIB}+${MIB}`, `1.txt 0+${MIB}`, `1.txt ${MIB}+${MIB}`]);
  const silent = setup(Array.from({ length: 20 }, () => uncertain));
  await expect(silent.send(film, new Blob([bytes]))).rejects.toThrow("This file didn’t reach that computer. Send it again.");
  expect(silent.asked).toHaveLength(4);
  const stuck = setup(Array.from({ length: 20 }, () => ({ attachmentId }) => ({ attachmentId, state: "receiving", received: MIB })));
  await expect(stuck.send(film, new Blob([bytes]))).rejects.toThrow("This file didn’t reach that computer. Send it again.");
  expect(stuck.asked).toEqual(["1.txt 0+0", ...Array(4).fill(`1.txt ${MIB}+${MIB}`)]);
});

it("says in words why a file isn't there", async () => {
  const bytes = new Blob([bytesOf(3)]);
  for (const [reason, words] of [["attachments-full", "This workspace already holds 1 GB of sent files. Start a new workspace to send more."], ["capability-not-granted", "This device may not run agents there."], ["constructor", "This file didn’t reach that computer. Send it again."]] as const)
    await expect(setup([refused(reason)]).send(file(1, 3), bytes)).rejects.toThrow(words);
  const w = setup();
  await expect(w.send(file(1, 100_000_001), bytes)).rejects.toThrow(FILE_TOO_LARGE);
  await expect(w.send(file(1, 3), Object.assign(new Blob([bytesOf(3)]), { arrayBuffer: async () => { throw new Error("moved"); } }))).rejects.toThrow("This file can’t be read any more. Attach it again.");
  expect(w.attach).not.toHaveBeenCalled();
  w.at.connected = false;
  await expect(w.send(file(2, 3), bytes)).rejects.toThrow("Connect to that computer first.");
  expect(w.attach).not.toHaveBeenCalled();
});

it("says that a computer has no space left, and sends the file once there is some again", async () => {
  const w = setup([refused("no-space"), () => undefined, refused("no-space")]), bytes = new Blob([bytesOf(3)]);
  // Asked before the first piece, and met on the way.
  for (let i = 0; i < 2; i++) await expect(w.send(file(1, 3), bytes)).rejects.toThrow(/^There is no space left on studio\. Make some room there, then try again\.$/);
  await w.send(file(1, 3));
  expect(w.there.size).toBe(1);
  await expect(setup([refused("no-space")]).send(file(1, 3), bytes, elsewhere)).rejects.toThrow("There is no space left on that computer.");
});

it("looks whether its computer has a file from before the app's start, and doesn't make one up", async () => {
  const w = setup();
  w.there.set(file(1, 3).attachmentId, bytesOf(3));
  await w.send(file(1, 3));
  await expect(w.send(file(2, 3))).rejects.toThrow("This file isn’t on that computer. Attach it again.");
  expect([w.has.mock.calls.length, w.attach.mock.calls.length]).toEqual([2, 0]);
});

it("sends one file after the other to a computer, whatever became of the one before, and doesn't wait for another computer's", async () => {
  // The two computers are asked at the same time, in either order.
  const first = (piece: AttachmentPiece) => piece.name === "1.txt" ? new RemoteRefusedError("failed") : undefined;
  const w = setup([first, first]), bytes = new Blob([bytesOf(3)]);
  let go = () => {};
  w.at.hold = new Promise(resolve => { go = resolve; });
  const sent = [w.send(file(1, 3), bytes), w.send(file(2, 3), bytes), w.send(file(3, 3), bytes, elsewhere)];
  const settled = Promise.allSettled(sent);
  await vi.waitFor(() => expect([...w.asked].sort()).toEqual(["1.txt 0+0", "3.txt 0+0"]));
  w.at.hold = null;
  go();
  expect((await settled).map(({ status }) => status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
  expect(w.asked.slice(2)).toContain("2.txt 0+0");
});

it("takes a file away again a moment after it left the box, unless it came back", async () => {
  vi.useFakeTimers();
  const w = setup(), bytes = new Blob([bytesOf(3)]), [first, second] = [file(1, 3), file(2, 3)];
  for (const each of [first, second]) await w.send(each, bytes);
  for (const each of [first, second]) w.files.remove(target, each.attachmentId);
  await vi.advanceTimersByTimeAsync(4_999);
  await w.send(first, bytes);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(w.detach.mock.calls.map(([, id]) => id)).toEqual([second.attachmentId]);
  // Put back later it goes there once more, from what this window has of it.
  const { length } = w.asked;
  await w.send(second);
  expect(w.asked.slice(length)).toEqual(["2.txt 0+0", "2.txt 0+3"]);
  // Without a connection it stays there for its week.
  w.at.connected = false;
  w.files.remove(target, first.attachmentId);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(w.detach).toHaveBeenCalledOnce();
});

it("sends no more of a file that was taken out meanwhile", async () => {
  vi.useFakeTimers();
  const bytes = bytesOf(3 * MIB), film = file(1, bytes.length), w = setup([() => undefined, () => { w.files.remove(target, film.attachmentId); return undefined; }]);
  const sent = w.send(film, new Blob([bytes])).catch((error: unknown) => error);
  await vi.waitFor(async () => { await vi.advanceTimersByTimeAsync(1); expect(w.asked).toHaveLength(2); });
  expect(await sent).toBeInstanceOf(RemoteFileTakenOut);
  expect(w.asked).toHaveLength(2);
});

it("keeps nothing for whoever signs in next", async () => {
  vi.useFakeTimers();
  const w = setup(), notes = file(1, 3);
  await w.send(notes, new Blob([bytesOf(3)]));
  expect(w.files.source(notes.attachmentId)).toBeDefined();
  w.files.remove(target, notes.attachmentId);
  w.files.clear();
  await vi.advanceTimersByTimeAsync(10_000);
  expect([w.files.source(notes.attachmentId), w.detach.mock.calls.length]).toEqual([undefined, 0]);
  w.there.clear();
  await expect(w.send(notes)).rejects.toThrow("Attach it again");
});

it("names a file by its id alone, and asks a computer from before files for none", async () => {
  const { attachmentId } = file(1, 3), read = vi.fn();
  expect(messageFile({ id: `att-${attachmentId}`, name: "a/b\u202e.png", mimeType: "Text/plain; charset=utf-8", size: 3 })).toEqual({ attachmentId, name: "a_b_.png", mimeType: "Text/plain", size: 3 });
  const files = await new RemoteMessageFiles().of({ target: { hostId: attachmentId, workspaceId: attachmentId }, supports: async () => false, read } as never, ["sent"]);
  expect([[...files], read.mock.calls]).toEqual([[["sent", []]], []]);
});
