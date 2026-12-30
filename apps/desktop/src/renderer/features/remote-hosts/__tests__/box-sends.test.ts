import { expect, it } from "vitest";
import type { RemoteDraft } from "../../../platform/bridge/remote-chat-drafts";
import { sendFromBox, sendingFrom, subscribeSends } from "../box-sends";

const file = (name: string) => ({ attachmentId: name, name, mimeType: "text/plain", size: 1 });
/** Sends `sent` while the draft becomes `now`. */
async function send(sent: RemoteDraft, now: RemoteDraft, { went = true, beside = false } = {}) {
  let draft: RemoteDraft | undefined = sent;
  const told: (string | undefined)[] = [], stop = subscribeSends(chat => told.push(chat));
  const drafts = { get: () => draft, set: (_chat: string, text: string, files?: RemoteDraft["files"]) => { draft = { text, ...(files?.length && { files }) }; } };
  expect(await sendFromBox(drafts, "chat", true, async () => { expect(sendingFrom("chat")).toBe(true); draft = now; return went; }, beside)).toBe(went);
  stop();
  expect(sendingFrom("chat")).toBeUndefined();
  return [draft, told.at(-1)];
}

it.each<[string, RemoteDraft, RemoteDraft, RemoteDraft]>([
  ["nothing, where nothing came", { text: "First", files: [file("a")] }, { text: "First", files: [file("a")] }, { text: "" }],
  ["what was typed on", { text: "First" }, { text: "First\nSecond" }, { text: "Second" }],
  ["words on both sides", { text: "First" }, { text: "Before.First after" }, { text: "Before. after" }],
  ["words on both sides, not run together", { text: "[First]" }, { text: "Before[First]after" }, { text: "Before after" }],
  ["a file that was added", { text: "First", files: [file("a")] }, { text: "First", files: [file("a"), file("b")] }, { text: "", files: [file("b")] }],
  ["words, where only a file was sent", { text: "", files: [file("a")] }, { text: "Why?", files: [file("a")] }, { text: "Why?" }],
  ["everything, where what was sent isn't whole any more", { text: "First", files: [file("a")] }, { text: "Fir and more", files: [file("a")] }, { text: "Fir and more", files: [file("a")] }],
])("leaves %s", async (_name, sent, now, left) => {
  expect(await send(sent, now)).toEqual([left, "chat"]);
});

it("leaves everything where the message didn't go, or went beside the box", async () => {
  expect(await send({ text: "First" }, { text: "First, still" }, { went: false })).toEqual([{ text: "First, still" }, undefined]);
  expect(await send({ text: "First" }, { text: "First" }, { beside: true })).toEqual([{ text: "First" }, undefined]);
});
