import { randomUUID } from "node:crypto";
import { ATTACHMENT_CHUNK_BYTES as CHUNK } from "@zeros/protocol/attachment-policy";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { UPLOADS_PER_DEVICE } from "../../../shared/remote-checkout-contract";
import { PromptUploads, type FileStanding } from "../prompt-uploads";
import type { RemoteCallResult } from "../controller";
import type { StoredPromptFiles } from "../prompt-files";

const place = { hostId: randomUUID() as string, workspaceId: randomUUID() as string };
const received = (at: number): RemoteCallResult => ({ ok: true, result: { state: "receiving", received: at } });
const attached: RemoteCallResult = { ok: true, result: { state: "attached" } };
const restart: RemoteCallResult = { ok: true, result: { state: "restart" } };
const lost: RemoteCallResult = { ok: false, reason: "uncertain" };
const failed = (code: string): RemoteCallResult => ({ ok: false, reason: "failed", error: { code, message: "" } });

/**
 * A computer that answers each piece as `says` tells, or as one that takes files does: so many half sent from one device and
 * no more, and an older one doesn't say why. Every file here is all zeros.
 */
function fixture(says: (sent: string, turn: number) => RemoteCallResult | undefined | Promise<RemoteCallResult | undefined> = () => undefined) {
  const line = { connected: true, kept: true, /** Places that somebody else has there. */ taken: 0, older: false, most: 0, limit: 60, /** It has the piece, and its answer gets lost. */ loses: false, asked: 0, opens: null as Promise<void> | null }, shown: FileStanding[] = [], had = new Map<string, number>(), half = new Set<string>(), sent: string[] = [], files = new Map<string, { attachmentId: string; name: string; mimeType: string; size: number }>();
  const uploads = new PromptUploads({
    connected: () => line.connected,
    detach: async (_place, id) => {
      sent.push(`${files.get(id)?.name} away`);
      const said = await says(sent.at(-1)!, sent.length);
      if (said) return said;
      half.delete(id);
      had.delete(id);
      return { ok: true, result: { attachmentId: id, detached: true } };
    },
    files: () => ({ open: async (_host: string, id: string) => (line.asked++, await line.opens, line.kept) ? ({ file: files.get(id)!, digest: "d".repeat(64), read: async (offset: number, length: number) => Buffer.alloc(Math.min(length, files.get(id)!.size - offset)) }) : null }) as unknown as StoredPromptFiles,
    send: async (_place, piece) => {
      const bytes = Buffer.from(piece.base64, "base64").length, told = `${piece.name} ${bytes ? piece.offset / CHUNK : "?"}`;
      if (sent.push(told) > line.limit) throw new Error("It never ends");
      const said = await says(told, sent.length);
      if (said) return said;
      if (piece.offset > (had.get(piece.attachmentId) ?? 0)) return restart;
      if (!half.has(piece.attachmentId) && had.get(piece.attachmentId) !== piece.size && half.size + line.taken >= UPLOADS_PER_DEVICE) return failed(line.older ? "host-operation-failed" : "uploads-full");
      const now = Math.max(had.get(piece.attachmentId) ?? 0, piece.offset + bytes);
      had.set(piece.attachmentId, now);
      half[now < piece.size ? "add" : "delete"](piece.attachmentId);
      line.most = Math.max(line.most, half.size);
      if (line.loses && bytes) return lost;
      return now < piece.size ? received(now) : attached;
    },
    show: (_place, _id, standing) => { shown.push(standing); },
  });
  const file = (name: string, chunks: number) => {
    const made = { attachmentId: randomUUID() as string, name, mimeType: "text/plain", size: chunks * CHUNK };
    files.set(made.attachmentId, made);
    return made;
  };
  return { uploads, line, had, half, sent, shown, file };
}

describe("the files on their way to a computer", () => {
  it("go first when a message waits for them, however much is left of the others", async () => {
    const { uploads, sent, file } = fixture(), box = file("box", 2);
    uploads.begin(place, box);
    expect(await uploads.bring(place, [file("large", 4)])).toEqual({ ok: true });
    expect(await uploads.bring(place, [box])).toEqual({ ok: true });
    expect(sent).toEqual(["box ?", "large ?", "large 0", "large 1", "large 2", "large 3", "box 0", "box 1"]);
  });

  it("ask how far they got after each lost line, also when the last piece was answered", async () => {
    const { uploads, line, had, half, sent, file } = fixture(told => { if (told === "a 0") line.connected = false; return undefined; }), a = file("a", 3);
    expect(await uploads.bring(place, [a])).toEqual({ ok: false, reason: "not-connected" });
    // Its computer cleared the half that lay there.
    had.delete(a.attachmentId);
    half.delete(a.attachmentId);
    line.connected = true;
    const from = sent.length;
    uploads.connected(place.hostId);
    await expect.poll(() => had.get(a.attachmentId)).toBe(CHUNK);
    expect(sent.slice(from, from + 2)).toEqual(["a ?", "a 0"]);
  });

  it("are asked for once more with the next connection, since their computer clears what nobody sent", async () => {
    const { uploads, sent, file } = fixture(), a = file("a", 1), elsewhere = { ...place, hostId: randomUUID() as string }, b = file("b", 1);
    await uploads.bring(place, [a]);
    await uploads.bring(elsewhere, [b]);
    await uploads.bring(place, [a]);
    expect(sent).toEqual(["a ?", "a 0", "b ?", "b 0"]);
    uploads.connected(place.hostId);
    await uploads.bring(place, [a]);
    await uploads.bring(elsewhere, [b]);
    expect(sent.slice(4)).toEqual(["a ?"]);
  });

  it("begin again at the start when their computer says so, and not for ever", async () => {
    const once = fixture((told, turn) => told === "a 1" && turn === 3 ? restart : told.endsWith("?") ? received(0) : received(CHUNK * (Number(told.at(-1)) + 1)));
    const ends = once.uploads.bring(place, [once.file("a", 9)]);
    await expect.poll(() => once.sent.length).toBeGreaterThan(5);
    expect(once.sent.slice(0, 5)).toEqual(["a ?", "a 0", "a 1", "a 0", "a 1"]);
    once.uploads.clear();
    await ends;
    const always = fixture(() => restart);
    expect(await always.uploads.bring(place, [always.file("a", 2)])).toEqual({ ok: false, reason: "file-not-sent" });
    expect(always.sent).toEqual(["a ?", "a 0", "a 0", "a 0", "a 0"]);
    // Also when it gets somewhere in between.
    const again = fixture(told => told === "a 1" ? restart : told === "a 0" ? received(CHUNK) : undefined);
    expect(await again.uploads.bring(place, [again.file("a", 2)])).toEqual({ ok: false, reason: "file-not-sent" });
    expect(again.sent.join()).toBe("a ?,a 0,a 1,a 0,a 1,a 0,a 1,a 0,a 1");
  });

  it("ask how far they got after a lost answer, a few times", async () => {
    const { uploads, sent, file } = fixture((told, turn) => told === "a 0" && turn === 2 ? lost : undefined);
    expect(await uploads.bring(place, [file("a", 2)])).toEqual({ ok: true });
    expect(sent).toEqual(["a ?", "a 0", "a ?", "a 0", "a 1"]);
    const never = fixture(() => lost);
    expect(await never.uploads.bring(place, [never.file("a", 2)])).toEqual({ ok: false, reason: "file-not-sent" });
    await expect.poll(() => never.sent).toEqual(["a ?", "a ?", "a ?", "a ?", "a away"]);
    // As often as it takes where every piece got there.
    const further = fixture();
    further.line.loses = true;
    expect(await further.uploads.bring(place, [further.file("a", 9)])).toEqual({ ok: true });
    expect(further.sent).toHaveLength(19);
  });

  it("come back with what somebody can do about, and otherwise with that they didn't get there", async () => {
    for (const [answer, reason] of [[failed("no-space"), "no-space"], [failed("attachments-full"), "attachments-full"], [failed("EIO"), "file-not-sent"], [{ ok: false, reason: "not-authorized" }, "not-authorized"]] as const) {
      const { uploads, shown, file } = fixture(() => answer);
      expect(await uploads.bring(place, [file("a", 1)])).toEqual({ ok: false, reason });
      expect(shown.at(-1)).toEqual({ problem: reason });
    }
    // Without a copy here only that computer knows, so nothing is said against it yet.
    const { uploads, line, shown, sent, file } = fixture();
    line.kept = false;
    expect(await uploads.bring(place, [file("a", 1)])).toEqual({ ok: true });
    expect([shown.at(-1), sent]).toEqual([{}, []]);
  });

  it("are never more half there than their computer takes, and leave one place free", async () => {
    // Each next one is smaller, so it goes ahead of what is on its way.
    let more = () => {};
    const { uploads, line, sent, file } = fixture(told => { if (told.endsWith(" 0")) more(); return undefined; }), files = [9, 7, 5, 3, 2, 2].map((chunks, at) => file("abcdef"[at]!, chunks));
    const ends: Promise<RemoteCallResult>[] = [];
    more = () => { const next = files[ends.length]; if (next) ends.push(uploads.bring(place, [next])); };
    more();
    await expect.poll(() => ends.length).toBe(files.length);
    expect(await Promise.all(ends)).toEqual(files.map(() => ({ ok: true })));
    expect([line.most, sent.filter(told => told.endsWith("?")).join(" ")]).toEqual([UPLOADS_PER_DEVICE - 1, "a ? b ? c ? d ? e ? f ?"]);
  });

  it.each([false, true])("wait for their place where an earlier start of the app left as many half sent as that computer takes (older: %s)", async older => {
    const { uploads, line, had, half, sent, file } = fixture(), before = [4, 5, 6, 7].map((chunks, at) => file("abcd"[at]!, chunks)), small = file("small", 1);
    line.older = older;
    for (const { attachmentId } of before) { had.set(attachmentId, CHUNK); half.add(attachmentId); }
    const ends = [small, ...before].map(one => uploads.bring(place, [one]));
    expect(await Promise.all(ends)).toEqual(ends.map(() => ({ ok: true })));
    // It is asked about first, and goes as soon as one of the others is there.
    expect([sent[0], sent.indexOf("small 0") - sent.indexOf("a 3")]).toEqual(["small ?", 2]);
  });

  it("give their place back when nobody wants them any more, and the next one waits for that", async () => {
    let answer = () => {};
    const { uploads, half, line, sent, file } = fixture(async told => { if (told.endsWith(" 1")) await new Promise<void>(resolve => { answer = resolve; }); return undefined; }), names = "abcde".split("");
    for (const name of names) {
      const one = file(name, 3), end = uploads.bring(place, [one]);
      await expect.poll(() => sent.at(-1)).toBe(`${name} 1`);
      uploads.drop(place, one.attachmentId);
      expect(await end).toEqual({ ok: false, reason: "superseded" });
      // One piece is still on its way. Only after that is it taken away there.
      expect(sent.at(-1)).toBe(`${name} 1`);
      answer();
    }
    await expect.poll(() => half.size).toBe(0);
    expect([line.most, sent]).toEqual([1, names.flatMap(name => ["?", "0", "1", "away"].map(what => `${name} ${what}`))]);
  });

  it("are taken away there with the next connection when they were deleted without one, and not when they came back into the box", async () => {
    let next = () => {};
    const { uploads, line, sent, half, file } = fixture(told => { if (told === "a 0") next(); if (told === "b 0") line.connected = false; return undefined; }), a = file("a", 6), b = file("b", 3);
    next = () => { void uploads.bring(place, [b]); };
    expect(await uploads.bring(place, [a])).toEqual({ ok: false, reason: "not-connected" });
    for (const one of [a, b]) uploads.drop(place, one.attachmentId);
    uploads.begin(place, b);
    expect(half.size).toBe(2);
    const from = sent.length;
    line.connected = true;
    uploads.connected(place.hostId);
    expect(await uploads.bring(place, [b])).toEqual({ ok: true });
    expect(sent.slice(from)).toEqual(["a away", "b ?", "b 1", "b 2"]);

    // The line breaks once more just as it is taken away. Another account has nothing to do with it.
    const other = fixture(told => { if (told === "a 1" || (told === "a away" && other.sent.length === 4)) { other.line.connected = false; return lost; } return undefined; });
    const c = other.file("a", 6);
    await other.uploads.bring(place, [c]);
    other.uploads.drop(place, c.attachmentId);
    for (const more of [1, 1, 0]) {
      const before = other.sent.length;
      other.line.connected = true;
      other.uploads.connected(place.hostId);
      await expect.poll(() => other.uploads["lines"].size).toBe(0);
      expect(other.sent.slice(before)).toEqual(Array(more).fill("a away"));
    }
    other.line.connected = false;
    other.uploads.drop(place, c.attachmentId);
    other.uploads.clear();
    other.line.connected = true;
    other.uploads.connected(place.hostId);
    await expect.poll(() => other.uploads["lines"].size).toBe(0);
    expect(other.sent.filter(told => told === "a away")).toHaveLength(2);
  });

  it("wait too when their computer cleared what was half there, and has no place for it now", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { uploads, line, had, half, sent, file } = fixture(told => { if (told === "a 1" && sent.length === 3) line.connected = false; return undefined; }), a = file("a", 4), end = vi.fn();
    expect(await uploads.bring(place, [a])).toEqual({ ok: false, reason: "not-connected" });
    had.clear();
    half.clear();
    Object.assign(line, { connected: true, taken: UPLOADS_PER_DEVICE });
    uploads.connected(place.hostId);
    void uploads.bring(place, [a]).then(end);
    await vi.advanceTimersByTimeAsync(1_000);
    expect([end.mock.calls, sent.at(-1)]).toEqual([[], "a ?"]);
    // The connection ends, and with the next one it needn't wait before it asks.
    line.connected = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(end.mock.calls).toEqual([[{ ok: false, reason: "not-connected" }]]);
    Object.assign(line, { connected: true, taken: 0 });
    uploads.connected(place.hostId);
    void uploads.bring(place, [a]).then(end);
    await vi.advanceTimersByTimeAsync(100);
    expect(end.mock.calls[1]).toEqual([{ ok: true }]);
  });

  it("begin at once where one of this device's own gives its place back", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    let answer = () => {};
    const { uploads, line, sent, file } = fixture(async told => { if (/^a [1-9]/.test(told)) await new Promise<void>(resolve => { answer = resolve; }); return undefined; }), a = file("a", 9), end = vi.fn();
    line.taken = UPLOADS_PER_DEVICE - 1;
    void uploads.bring(place, [a]);
    await vi.advanceTimersByTimeAsync(10);
    void uploads.bring(place, [file("b", 2)]).then(end);
    answer();
    await vi.advanceTimersByTimeAsync(10);
    // It gets no place, so the large one goes on.
    expect(sent.slice(-3)).toEqual(["a 1", "b ?", "a 2"]);
    uploads.drop(place, a.attachmentId);
    answer();
    await vi.advanceTimersByTimeAsync(100);
    expect([end.mock.calls, sent.slice(sent.indexOf("a away"))]).toEqual([[[{ ok: true }]], ["a away", "b ?", "b 0", "b 1"]]);
  });

  it("stay for a week when they are there and their message is deleted, and go when they are taken out of the box", async () => {
    const { uploads, line, sent, file } = fixture(), [a, b, c] = [file("a", 1), file("b", 1), file("c", 1)];
    await uploads.bring(place, [a, b, c]);
    const from = sent.length;
    uploads.drop(place, a.attachmentId);
    uploads.drop(place, b.attachmentId, true);
    await expect.poll(() => sent.slice(from)).toEqual(["b away"]);
    line.connected = false;
    uploads.drop(place, c.attachmentId, true);
    line.connected = true;
    uploads.connected(place.hostId);
    await uploads.bring(place, [file("d", 1)]);
    expect(sent.slice(from)).toEqual(["b away", "d ?", "d 0"]);
  });

  it("wait while others have every place there, and come back when that doesn't end", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { uploads, line, sent, file } = fixture(), a = file("a", 1), end = vi.fn();
    Object.assign(line, { taken: UPLOADS_PER_DEVICE, limit: 500 });
    void uploads.bring(place, [a]).then(end);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([end.mock.calls, sent.length > 5, sent.length < 20]).toEqual([[], true, true]);
    line.taken = 3;
    await vi.advanceTimersByTimeAsync(5_100);
    expect(end.mock.calls).toEqual([[{ ok: true }]]);

    line.taken = 4;
    const [b, c] = [file("b", 1), file("c", 1)], never = vi.fn();
    void uploads.bring(place, [b]).then(never);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(never).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(never.mock.calls).toEqual([[{ ok: false, reason: "file-not-sent" }]]);

    // Deleted meanwhile, it leaves nobody waiting, nor when the account is left.
    const gone = vi.fn(), left = vi.fn();
    void uploads.bring(place, [c]).then(gone);
    await vi.advanceTimersByTimeAsync(1_000);
    // One that comes meanwhile is asked for first, and at once.
    const from = sent.length, d = file("d", 2);
    uploads.begin(place, d);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent.slice(from)).toEqual(["d ?"]);
    uploads.drop(place, c.attachmentId);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent.slice(from)).toEqual(["d ?", "c away", "d ?"]);
    void uploads.bring(place, [d]).then(left);
    await vi.advanceTimersByTimeAsync(1_000);
    uploads.clear();
    await vi.advanceTimersByTimeAsync(10);
    expect([gone.mock.calls, left.mock.calls, vi.getTimerCount()]).toEqual([[[{ ok: false, reason: "superseded" }]], [[{ ok: false, reason: "host-changed" }]], 0]);
  });

  it("come back at once when an older computer refuses them and none is half there", async () => {
    const { uploads, line, sent, file } = fixture();
    Object.assign(line, { older: true, taken: UPLOADS_PER_DEVICE });
    expect(await Promise.all([file("a", 1), file("b", 2)].map(one => uploads.bring(place, [one])))).toEqual([1, 2].map(() => ({ ok: false, reason: "file-not-sent" })));
    expect(sent).toEqual(["a ?", "b ?", "a ?"]);
  });

  it.each([3, 4, 6])("come back when the line broke and their computer takes none of them after that, with %s on their way", async count => {
    // Each next one is smaller, so three of them are half there. The others wait for a place.
    let more = () => {}, refuses = false;
    const { uploads, line, half, sent, file } = fixture(told => {
      if (refuses && !told.endsWith("away")) return failed("host-operation-failed");
      if (told.endsWith(" 0")) more();
      if (told === "c 1") line.connected = false;
      return undefined;
    }), files = [18, 15, 12, 9, 6, 3].slice(0, count).map((chunks, at) => file("abcdef"[at]!, chunks)), first: Promise<RemoteCallResult>[] = [];
    more = () => { const next = files[first.length]; if (next) first.push(uploads.bring(place, [next])); };
    more();
    await expect.poll(() => line.connected).toBe(false);
    for (const one of files.slice(first.length)) uploads.begin(place, one);
    expect([await Promise.all(first), half.size]).toEqual([first.map(() => ({ ok: false, reason: "not-connected" })), 3]);
    Object.assign(line, { connected: true, limit: 200 });
    refuses = true;
    const from = sent.length;
    uploads.connected(place.hostId);
    expect(await Promise.all(files.map(one => uploads.bring(place, [one])))).toEqual(files.map(() => ({ ok: false, reason: "file-not-sent" })));
    await expect.poll(() => half.size).toBe(0);
    // Each is asked for once, and once more whenever one of the three gave its place back.
    expect(sent.length - from).toBeLessThanOrEqual(4 * count);
    // Nothing of that is left behind for the next one.
    refuses = false;
    expect(await uploads.bring(place, [file("g", 2)])).toEqual({ ok: true });
  });

  it("each end after so many tries, whatever their computer answers", async () => {
    let seed = 9;
    const random = (below: number) => (seed = seed * 16_807 % 2_147_483_647) % below;
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    // One that finds no place asks for eleven minutes. All else is a few tries for each.
    const most = 200;
    for (let day = 0; day < 100; day++) {
      const moods = [undefined, lost, restart, attached, received(0), received(CHUNK), failed("host-operation-failed"), failed("uploads-full"), failed("no-space"), { ok: false, reason: "not-connected" }, { ok: true }];
      // One mood for as long as a line holds, so that the same answer comes again and again. The last line holds for ever.
      const last = random(3);
      let breaks = 0, mood = random(6) ? undefined : moods[random(moods.length)];
      const { uploads, line, sent, file } = fixture(() => {
        const says = mood;
        if (breaks < last && !random(20)) { line.connected = false; mood = moods[random(moods.length)]; }
        return says;
      }), ends = vi.fn(), count = 1 + random(4) + random(4);
      line.taken = random(3) ? 0 : random(UPLOADS_PER_DEVICE + 1);
      for (let at = 0; at < count; at++) {
        // Often each next one is smaller, so more of them are half there.
        void uploads.bring(place, [file(`f${at}`, random(4) ? 10 - at : 1 + random(4))]).then(ends);
        for (let turns = random(60); turns; turns--) await Promise.resolve();
      }
      for (; breaks < 40 && uploads["uploads"].size; breaks++) {
        line.connected = true;
        line.limit = sent.length + most * count;
        uploads.connected(place.hostId);
        await vi.advanceTimersByTimeAsync(breaks < 3 ? 20 : 60 * 60_000);
        if (sent.length > line.limit) expect.fail(`day ${day}: more than ${most * count} requests for ${count} files over one line, at the end ${sent.slice(-12).join(", ")}`);
      }
      await vi.advanceTimersByTimeAsync(10);
      expect([day, uploads["uploads"].size, ends.mock.calls.length, vi.getTimerCount()]).toEqual([day, 0, count, 0]);
    }
  });

  it.each(["a 0", "a 1"])("come back at once and give their place back when their computer refuses the rest, from %s on", async at => {
    const { uploads, half, sent, file } = fixture(told => told === at ? failed("EIO") : undefined), b = uploads.bring(place, [file("b", 9)]);
    expect(await uploads.bring(place, [file("a", 3)])).toEqual({ ok: false, reason: "file-not-sent" });
    expect(sent).not.toContain("b 8");
    expect(await b).toEqual({ ok: true });
    expect([half.size, sent[sent.indexOf(at) + 1]]).toEqual([0, "a away"]);
  });

  it("don't fail over connections that break again and again while they get further, nor over one that breaks at once", async () => {
    let pieces = 0;
    const { uploads, line, had, shown, sent, file } = fixture(told => { if (!told.endsWith("?") && ++pieces % 2 === 0) line.connected = false; return undefined; }), a = file("a", 12);
    for (let breaks = 0; had.get(a.attachmentId) !== a.size && breaks < 12; breaks++) {
      line.connected = true;
      uploads.connected(place.hostId);
      await uploads.bring(place, [a]);
    }
    expect([had.get(a.attachmentId), shown.filter(({ problem }) => problem)]).toEqual([a.size, []]);
    const at = fixture(() => { at.line.connected = false; return lost; }), b = at.file("b", 2);
    for (let breaks = 0; breaks < 6; breaks++) {
      at.line.connected = true;
      at.uploads.connected(place.hostId);
      expect(await at.uploads.bring(place, [b])).toEqual({ ok: false, reason: "not-connected" });
    }
    expect([at.sent.length, at.shown.filter(({ problem }) => problem), sent.length > 12]).toEqual([6, [], true]);
  });

  it("don't go over the next account's connection when the account is left while the keychain is asked", async () => {
    const { uploads, line, sent, file } = fixture(), a = file("a", 1), b = file("b", 1);
    let open = () => {};
    line.opens = new Promise(resolve => { open = resolve; });
    const end = uploads.bring(place, [a]);
    await expect.poll(() => line.asked).toBe(1);
    uploads.clear();
    open();
    expect(await end).toEqual({ ok: false, reason: "host-changed" });
    expect(await uploads.bring(place, [b])).toEqual({ ok: true });
    expect(sent).toEqual(["b ?", "b 0"]);
  });

  it("leave nobody waiting when the account is left", async () => {
    const { uploads, file } = fixture(() => new Promise(() => {})), waits = uploads.bring(place, [file("a", 1)]);
    uploads.clear();
    expect(await waits).toEqual({ ok: false, reason: "host-changed" });
  });
});
