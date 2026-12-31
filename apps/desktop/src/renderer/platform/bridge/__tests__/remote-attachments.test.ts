import { afterEach, expect, it, vi } from "vitest";
import { ATTACHMENT_CHUNK_BYTES } from "@zeros/protocol/attachment-policy";
import type { DeviceFileAction, MessageFile } from "../../../../../shared/remote-attachment-contract";
import { FILE_TOO_LARGE, RemoteAttachments, RemoteFileTakenOut, type FileStanding } from "../remote-attachments";
import { messageFile, RemoteMessageFiles } from "../remote-message-files";
import { RemoteRefusedError } from "../remote-unavailable";

const target = { hostId: "host-1", workspaceId: "workspace-1" };
const file = (n: number, size: number): MessageFile => ({ attachmentId: `66666666-6666-4666-8666-${String(n).padStart(12, "0")}`, name: `${n}.txt`, mimeType: "text/plain", size });
const bytesOf = (size: number) => Uint8Array.from({ length: size }, (_, at) => at * 7 % 251);
const MIB = ATTACHMENT_CHUNK_BYTES;
afterEach(() => { vi.useRealTimers(); });

/** Main, which keeps what it was handed, and a computer that has `there`. */
function setup(refuses: (action: DeviceFileAction) => string | undefined = () => undefined) {
  const here = new Map<string, Uint8Array>(), writing = new Map<string, Uint8Array[]>(), there = new Set<string>(), at = { connected: true, hold: null as Promise<void> | null }, asked: string[] = [];
  const files = vi.fn(async (_target: unknown, action: DeviceFileAction): Promise<unknown> => {
    const id = action.do === "bring" ? "" : action.do === "begin" ? action.file.attachmentId : action.attachmentId;
    const size = action.do === "write" ? Buffer.from(action.base64, "base64").length : "";
    asked.push([action.do, action.do === "bring" ? action.files.map(one => Number(one.attachmentId.slice(-12))) : Number(id.slice(-12)), size].join(" ").trim());
    await at.hold;
    const why = refuses(action);
    if (why) throw new RemoteRefusedError(why);
    if (action.do === "write") writing.get(id)!.push(Buffer.from(action.base64, "base64"));
    if (action.do === "finish") here.set(id, Buffer.concat(writing.get(id)!));
    if (action.do === "remove") here.delete(id);
    if (action.do === "begin" && !here.has(id)) writing.set(id, []);
    if (action.do === "read") return { base64: here.has(id) ? Buffer.from(here.get(id)!.subarray(action.offset, action.offset + action.maxBytes)).toString("base64") : null, size: here.get(id)?.length ?? 0 };
    return action.do === "begin" || action.do === "have" ? { here: here.has(id) } : {};
  });
  const has = vi.fn(async (_target: unknown, attachmentId: string) => there.has(attachmentId)), shown: FileStanding[] = [];
  const held = new RemoteAttachments({ connected: () => at.connected, name: hostId => hostId === target.hostId ? "studio" : undefined, files, has });
  return {
    here, there, at, asked, has, held, shown, files, send: (of: MessageFile, bytes?: Blob) => held.send(target, of, bytes, standing => { shown.push(standing); }),
    told: ({ attachmentId }: MessageFile, standing: FileStanding) => held.told({ ...target, attachmentId, ...standing }),
  };
}

it("hands a file to main once, whether or not its computer is there, and shows how far main is with it", async () => {
  const w = setup(), bytes = bytesOf(2 * MIB + 10), film = file(1, bytes.length);
  w.at.connected = false;
  await w.send(film, new Blob([bytes]));
  expect(w.asked).toEqual(["begin 1", `write 1 ${MIB}`, `write 1 ${MIB}`, "write 1 10", "finish 1"]);
  expect(Buffer.from(w.here.get(film.attachmentId)!).equals(Buffer.from(bytes))).toBe(true);
  // Its computer is there, and main says so.
  w.told(film, { percent: 49 });
  expect(w.held.standing(film.attachmentId)).toEqual({ percent: 49 });
  // Sent with its message meanwhile: nothing is handed over again, and nothing jumps back.
  await w.send(film, new Blob([bytes]));
  expect([w.asked.slice(5), w.held.standing(film.attachmentId)]).toEqual([["have 1"], { percent: 49 }]);
  w.told(film, {});
  w.held.told({ hostId: "host-2", workspaceId: "workspace-2", attachmentId: film.attachmentId, percent: 5 });
  expect([w.shown, w.has.mock.calls.length]).toEqual([[{ percent: 49 }, {}], 0]);
  // An empty one, too.
  await w.send(file(2, 0), new Blob());
  expect(w.asked.slice(6)).toEqual(["begin 2", "finish 2"]);
  // Main had this one from before the window was opened again.
  w.here.set(file(3, 3).attachmentId, bytesOf(3));
  await w.send(file(3, 3), new Blob([bytesOf(3)]));
  expect(w.asked.slice(8)).toEqual(["begin 3"]);
});

it("says in words why this Mac doesn't take a file", async () => {
  const bytes = new Blob([bytesOf(3)]);
  for (const [reason, words] of [
    ["files-full", "1 GB of files already waits on this Mac. Send or delete some first."], ["no-space-here", "There is no space left on this Mac. Make some room there, then try again."],
    ["storage-locked", "Unlock this Mac’s keychain, then try again."], ["constructor", "This file didn’t reach that computer. Send it again."],
  ] as const) for (const step of ["begin", "write", "finish"]) await expect(setup(action => action.do === step ? reason : undefined).send(file(1, 3), bytes)).rejects.toThrow(words);
  const w = setup();
  await expect(w.send(file(1, 100_000_001), bytes)).rejects.toThrow(FILE_TOO_LARGE);
  // Moved, or changed, since it was picked.
  await expect(w.send(file(1, 4), bytes)).rejects.toThrow("This file can’t be read any more. Attach it again.");
  expect(w.asked).toEqual([]);
});

it("says what its computer has against a file, and has main try again when it's sent again", async () => {
  const w = setup(), notes = file(1, 3);
  await w.send(notes, new Blob([bytesOf(3)]));
  for (const [problem, words] of [
    ["no-space", "There is no space left on studio. Make some room there, then try again."], ["attachments-full", "This workspace already holds 1 GB of sent files. Start a new workspace to send more."],
    ["file-not-sent", "This file didn’t reach that computer. Send it again."], ["capability-not-granted", "This device may not run agents there."],
  ] as const) {
    w.told(notes, { problem });
    expect([w.shown.at(-1), w.held.standing(notes.attachmentId)]).toEqual([{ problem: words }, { problem: words }]);
  }
  await w.send(notes);
  expect([w.asked.at(-1), w.held.standing(notes.attachmentId)]).toEqual(["have 1", {}]);
});

it("finds a file from before the app's start here, or else on its computer once that one is there", async () => {
  const w = setup(), [here, there, nowhere] = [file(1, 3), file(2, 3), file(3, 3)];
  w.here.set(here.attachmentId, bytesOf(3));
  w.there.add(there.attachmentId);
  w.at.connected = false;
  await w.send(here);
  for (const one of [there, nowhere]) await expect(w.send(one)).rejects.toThrow("Connect to that computer first.");
  expect(w.has).not.toHaveBeenCalled();
  // Nobody has to press anything.
  w.at.connected = true;
  w.held.connected("host-2");
  w.held.connected(target.hostId);
  await vi.waitFor(() => expect(w.shown).toEqual([{}, { problem: "This file isn’t on that computer. Attach it again." }]));
  w.held.connected(target.hostId);
  expect(w.has).toHaveBeenCalledTimes(2);
  await expect(w.send(nowhere)).rejects.toThrow("This file isn’t on that computer. Attach it again.");
  // What that computer said holds while it is away.
  w.at.connected = false;
  await w.send(there);
});

it("hands one file over after the other, whatever became of the one before", async () => {
  const w = setup(action => action.do === "begin" && action.file.name === "1.txt" ? "files-full" : undefined), bytes = new Blob([bytesOf(3)]);
  let go = () => {};
  w.at.hold = new Promise(resolve => { go = resolve; });
  const settled = Promise.allSettled([w.send(file(1, 3), bytes), w.send(file(2, 3), bytes)]);
  await vi.waitFor(() => expect(w.asked).toEqual(["begin 1"]));
  w.at.hold = null;
  go();
  expect((await settled).map(({ status }) => status)).toEqual(["rejected", "fulfilled"]);
  expect(w.asked.slice(1)).toEqual(["begin 2", "write 2 3", "finish 2"]);
});

it("waits until its files are there for what is asked there itself", async () => {
  const w = setup(action => action.do === "bring" && action.files.length === 1 ? "no-space" : undefined);
  await w.held.bring(target, []);
  await w.held.bring(target, [file(1, 3), file(2, 3)]);
  expect(w.asked).toEqual(["bring 1,2"]);
  await expect(w.held.bring(target, [file(1, 3)])).rejects.toThrow("There is no space left on studio.");
});

it("has main let go of a file a moment after it left the box, unless it came back", async () => {
  vi.useFakeTimers();
  const w = setup(), bytes = new Blob([bytesOf(3)]), [first, second] = [file(1, 3), file(2, 3)];
  for (const each of [first, second]) await w.send(each, bytes);
  // Also while its computer isn't there.
  w.at.connected = false;
  for (const each of [first, second]) w.held.remove(target, each.attachmentId);
  await vi.advanceTimersByTimeAsync(4_999);
  await w.send(first, bytes);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(w.asked.filter(step => step.startsWith("remove"))).toEqual(["remove 2"]);
  // Put back later it is handed over once more, from what this window has of it.
  const { length } = w.asked;
  await w.send(second);
  expect(w.asked.slice(length)).toEqual(["have 2", "begin 2", "write 2 3", "finish 2"]);
});

it("hands over no more of a file that was taken out meanwhile", async () => {
  vi.useFakeTimers();
  const bytes = bytesOf(3 * MIB), film = file(1, bytes.length), w = setup(action => { if (action.do === "write") w.held.remove(target, film.attachmentId); return undefined; });
  const sent = w.send(film, new Blob([bytes])).catch((error: unknown) => error);
  await vi.waitFor(async () => { await vi.advanceTimersByTimeAsync(1); expect(w.asked).toHaveLength(2); });
  expect(await sent).toBeInstanceOf(RemoteFileTakenOut);
  await vi.advanceTimersByTimeAsync(5_000);
  expect([w.asked.slice(2), w.here.size]).toEqual([["remove 1"], 0]);
});

it("hands over what the box calls a file, as far as main takes that", async () => {
  const w = setup(), begun = () => (vi.mocked(w.files).mock.calls.map(([, action]) => action).filter(action => action.do === "begin").at(-1) as { source?: object }).source, bytes = new Blob([bytesOf(3)]);
  await w.held.send(target, file(1, 3), bytes, () => {}, { key: "terminal:1", label: "npm test" });
  expect(begun()).toEqual({ key: "terminal:1", label: "npm test" });
  await w.held.send(target, file(2, 3), bytes, () => {}, { key: "terminal:2", label: "x".repeat(5_000) });
  expect(begun()).toEqual({ key: "terminal:2", label: "x".repeat(1_000) });
  await w.held.send(target, file(3, 3), bytes, () => {}, { key: "k".repeat(5_000), label: "" });
  expect([begun(), w.here.size]).toEqual([undefined, 3]);
});

it("reads a file back from this Mac", async () => {
  const w = setup();
  await w.send(file(1, 3), new Blob([bytesOf(3)]));
  expect(await w.held.read(target, file(1, 3).attachmentId, 1, 10)).toEqual({ base64: Buffer.from(bytesOf(3).subarray(1)).toString("base64"), size: 3 });
  expect(await w.held.read(target, file(2, 3).attachmentId, 0, 10)).toBeNull();
  expect(await setup(() => "storage-locked").held.read(target, file(1, 3).attachmentId, 0, 10)).toBeNull();
});

it("keeps nothing for whoever signs in next", async () => {
  vi.useFakeTimers();
  const w = setup(), notes = file(1, 3);
  await w.send(notes, new Blob([bytesOf(3)]));
  expect(w.held.source(notes.attachmentId)).toBeDefined();
  w.held.remove(target, notes.attachmentId);
  w.held.clear();
  w.here.clear();
  await vi.advanceTimersByTimeAsync(10_000);
  w.told(notes, { percent: 1 });
  expect([w.held.source(notes.attachmentId), w.asked.includes("remove 1"), w.shown]).toEqual([undefined, false, []]);
  await expect(w.send(notes)).rejects.toThrow("Attach it again");
});

it("names a file by its id alone, and asks a computer from before files for none", async () => {
  const { attachmentId } = file(1, 3), read = vi.fn();
  expect(messageFile({ id: `att-${attachmentId}`, name: "a/b\u202e.png", mimeType: "Text/plain; charset=utf-8", size: 3 })).toEqual({ attachmentId, name: "a_b_.png", mimeType: "Text/plain", size: 3 });
  const files = await new RemoteMessageFiles().of({ target: { hostId: attachmentId, workspaceId: attachmentId }, supports: async () => false, read } as never, ["sent"]);
  expect([[...files], read.mock.calls]).toEqual([[["sent", []]], []]);
});
