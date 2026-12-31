import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MessageFilesSchema, type MessageFile } from "../../../../../shared/remote-attachment-contract";
import { RemoteChatDrafts, type RemoteDraft, type RemoteDraftAction } from "../remote-chat-drafts";
import { RemoteRefusedError } from "../remote-unavailable";

const CHAT = "remote:host:workspace:chat";
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** Main, with what an earlier start left. */
function main(left: string | null = null, files?: RemoteDraft["files"]) {
  const kept: { text: string | null; files?: RemoteDraft["files"] } = { text: left, files }, asked: string[] = [], refuse = { with: "" };
  const answer = async (_chat: string, action: RemoteDraftAction) => {
    asked.push(action.do === "draft" ? "read" : `keep ${action.text}`);
    if (refuse.with) throw new RemoteRefusedError(refuse.with);
    if (action.do === "keep-draft") Object.assign(kept, { text: action.text || null, files: action.files });
    return kept;
  };
  return { kept, asked, refuse, drafts: new RemoteChatDrafts(answer) };
}

it("keeps what is written a moment later, once for many letters, and reads it after a restart", async () => {
  const { kept, asked, drafts } = main();
  for (const text of ["h", "ha", "half"]) drafts.set(CHAT, text);
  expect([drafts.get(CHAT)?.text, kept.text]).toEqual(["half", null]);
  await vi.advanceTimersByTimeAsync(500);
  expect([kept.text, asked]).toEqual(["half", ["read", "keep half"]]);
  const again = main("half");
  await again.drafts.load(CHAT);
  expect(again.drafts.get(CHAT)).toEqual({ text: "half" });
  again.drafts.set(CHAT, "");
  await vi.advanceTimersByTimeAsync(500);
  expect(again.kept.text).toBeNull();
});

it("saves at once when the app quits", async () => {
  const { kept, drafts } = main();
  await drafts.load(CHAT);
  drafts.set(CHAT, "half");
  await drafts.save();
  expect(kept.text).toBe("half");
});

it("never writes over what an earlier start left, also where main answers late", async () => {
  const { kept, asked, refuse, drafts } = main("from yesterday");
  refuse.with = "revalidating";
  const loaded = drafts.load(CHAT);
  // An empty box says nothing about it.
  drafts.set(CHAT, "");
  drafts.set(CHAT, "typed at once");
  await vi.advanceTimersByTimeAsync(600);
  expect([kept.text, asked.includes("keep typed at once")]).toEqual(["from yesterday", false]);
  refuse.with = "";
  await vi.advanceTimersByTimeAsync(3_000);
  await loaded;
  expect([drafts.get(CHAT)?.text, kept.text]).toEqual(["from yesterday\n\ntyped at once", "from yesterday\n\ntyped at once"]);
});

it("saves with the next letter what couldn't be saved, and asks a locked keychain once", async () => {
  const { kept, refuse, drafts, asked } = main();
  await drafts.load(CHAT);
  refuse.with = "unavailable";
  drafts.set(CHAT, "a");
  await vi.advanceTimersByTimeAsync(500);
  refuse.with = "";
  drafts.set(CHAT, "ab");
  await vi.advanceTimersByTimeAsync(500);
  expect(kept.text).toBe("ab");
  refuse.with = "storage-locked";
  asked.length = 0;
  await expect(drafts.load("other")).rejects.toMatchObject({ reason: "storage-locked" });
  await vi.advanceTimersByTimeAsync(200_000);
  expect(asked).toEqual(["read"]);
});

it("forgets what an earlier start left of a chat that is gone, without reading it", async () => {
  const { kept, asked, drafts } = main("secret");
  drafts.forget(CHAT);
  await vi.advanceTimersByTimeAsync(0);
  expect([kept.text, asked, drafts.get(CHAT)]).toEqual([null, ["keep "], undefined]);
});

it("keeps the files beside the text, also without a word, and drops both together", async () => {
  const file = (n: number) => ({ attachmentId: `00000000-0000-4000-8000-00000000000${n}`, name: `${n}.png`, mimeType: "image/png", size: n });
  const { kept, asked, drafts } = main("from yesterday", [file(1)]);
  drafts.set(CHAT, "", [file(2)]);
  await vi.advanceTimersByTimeAsync(500);
  // What an earlier start left stands in front here too.
  expect(drafts.get(CHAT)).toEqual({ text: "from yesterday", files: [file(1), file(2)] });
  expect(kept).toEqual(drafts.get(CHAT));
  asked.length = 0;
  drafts.set(CHAT, "from yesterday", [file(1), file(2)]);
  await vi.advanceTimersByTimeAsync(500);
  expect(asked).toEqual([]);
  // One was taken away, then the words.
  drafts.set(CHAT, "from yesterday", [file(2)]);
  drafts.set(CHAT, "", [file(2)]);
  await vi.advanceTimersByTimeAsync(500);
  const again = main(kept.text, kept.files);
  await again.drafts.load(CHAT);
  expect(again.drafts.get(CHAT)).toEqual({ text: "", files: [file(2)] });
  again.drafts.set(CHAT, "", []);
  await vi.advanceTimersByTimeAsync(500);
  expect([again.drafts.get(CHAT), again.kept]).toEqual([undefined, { text: null, files: undefined }]);
});

it("counts a draft as read only once its files were looked up, and leaves out one whose reader is gone", async () => {
  const file = { attachmentId: "00000000-0000-4000-8000-000000000001", name: "1.png", mimeType: "image/png", size: 1 }, asked: string[] = [];
  const start = () => {
    let found!: () => void;
    const kept: RemoteDraft[] = [], wait = new Promise<void>(resolve => { found = resolve; });
    const drafts = new RemoteChatDrafts(async (_chat, action) => { if (action.do === "keep-draft") kept.push({ text: action.text }); return { text: "from yesterday", files: [file] }; },
      async (chat, files) => { asked.push(`${chat} ${files.map(({ name }) => name).join()}`); await wait; });
    return { kept, drafts, found };
  };
  const { kept, drafts, found } = start(), load = drafts.load(CHAT);
  drafts.set(CHAT, "typed meanwhile");
  await vi.advanceTimersByTimeAsync(4_000);
  expect([drafts.get(CHAT), kept, asked]).toEqual([{ text: "typed meanwhile" }, [], [`${CHAT} 1.png`]]);
  found();
  await load;
  expect(drafts.get(CHAT)).toEqual({ text: "from yesterday\n\ntyped meanwhile", files: [file] });
  // Only the save waits.
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(500);
  expect(kept).toEqual([{ text: "from yesterday\n\ntyped meanwhile" }]);

  for (const ends of ["clear", "forget"] as const) {
    const at = start(), reading = at.drafts.load(CHAT);
    await vi.advanceTimersByTimeAsync(0);
    at.drafts[ends](CHAT);
    at.found();
    await reading;
    expect([ends, at.drafts.get(CHAT)]).toEqual([ends, undefined]);
  }
});

it("saves what is written on, also when the look for an earlier draft's files never ends or fails after that", async () => {
  const file = { attachmentId: "00000000-0000-4000-8000-000000000001", name: "1.png", mimeType: "image/png", size: 1 };
  let fail!: (error: Error) => void;
  const kept: unknown[] = [], drafts = new RemoteChatDrafts(async (_chat, action) => { if (action.do === "keep-draft") kept.push(action); return { text: "from yesterday", files: [file] }; },
    () => new Promise((_resolve, reject) => { fail = reject; }));
  drafts.set(CHAT, "typed on");
  await vi.advanceTimersByTimeAsync(6_000);
  const all = { text: "from yesterday\n\ntyped on", files: [file] };
  expect([drafts.get(CHAT), kept]).toEqual([all, [{ do: "keep-draft", ...all }]]);
  fail(new Error("too late"));
  await drafts.load(CHAT);
  expect([drafts.get(CHAT), vi.getTimerCount()]).toEqual([all, 0]);
});

it("saves an earlier draft and what was written since, also when they have more files together than a message can have", async () => {
  const file = (n: number, mimeType = "image/png") => ({ attachmentId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, name: `${n}`, mimeType, size: n });
  const earlier = Array.from({ length: 45 }, (_, n) => file(n)), pasted = file(99, "text/plain");
  // The first of the earlier ones stands in the box again.
  const since = [earlier[0]!, ...Array.from({ length: 7 }, (_, n) => file(50 + n)), pasted];
  let kept: { text: string | null; files?: readonly MessageFile[] } = { text: "from yesterday", files: earlier };
  const open = () => new RemoteChatDrafts(async (_chat, action) => {
    // Main takes no more, and none twice.
    if (action.do === "keep-draft") kept = { text: action.text, files: MessageFilesSchema.parse(action.files) };
    return kept;
  });
  const drafts = open();
  drafts.set(CHAT, "typed since", since);
  await drafts.load(CHAT);
  // The box shows all of them, and what is left out is up to the person.
  expect(drafts.get(CHAT)).toEqual({ text: "from yesterday\n\ntyped since", files: [...earlier.slice(1), ...since] });
  await vi.advanceTimersByTimeAsync(500);
  // Of the new ones the last pictures wait for that, and never the words.
  expect(kept).toEqual({ text: "from yesterday\n\ntyped since", files: [...earlier, ...since.slice(1, 5), pasted] });
  const again = open();
  await again.load(CHAT);
  expect(again.get(CHAT)).toEqual(kept);
  // From then on the box says what is kept.
  drafts.set(CHAT, "typed since", [pasted]);
  await vi.advanceTimersByTimeAsync(500);
  expect(kept).toEqual({ text: "typed since", files: [pasted] });

  // Where the earlier one alone has as many, it loses none, whatever came since.
  const all = [...earlier, ...Array.from({ length: 5 }, (_, n) => file(60 + n))];
  kept = { text: "from yesterday", files: all };
  const third = open();
  third.set(CHAT, "typed since", [pasted]);
  await vi.advanceTimersByTimeAsync(500);
  expect([third.get(CHAT)?.files, kept]).toEqual([[...all, pasted], { text: "from yesterday\n\ntyped since", files: all }]);
});

it("still reads for the next one when the one before couldn't be read", async () => {
  const answers: Array<{ resolve(answer: unknown): void; reject(error: Error): void }> = [];
  const drafts = new RemoteChatDrafts(() => new Promise((resolve, reject) => { answers.push({ resolve, reject }); }));
  const before = drafts.load(CHAT);
  drafts.clear();
  const next = drafts.load(CHAT);
  answers[0]!.reject(new RemoteRefusedError("storage-locked"));
  await expect(before).rejects.toMatchObject({ reason: "storage-locked" });
  answers[1]!.resolve({ text: "mine" });
  await next;
  expect([drafts.get(CHAT), answers.length]).toEqual([{ text: "mine" }, 2]);
});
