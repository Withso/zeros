import { expect, it } from "vitest";
import type { RemoteDraft } from "../../../platform/bridge/remote-chat-drafts";
import { boxContent } from "../remote-box-files";
import { boxInHand, goesOnFrom, sendFromBox, sendingFrom, subscribeSends, type SendingBox } from "../box-sends";

const file = (name: string) => ({ attachmentId: name, name, mimeType: "text/plain", size: 1 });
/** A chat's draft, and a send from there that goes on until `end`. */
function chat(...draft: RemoteDraft[]) {
  const kept = new Map(draft.map(one => ["chat", one])), told: (boolean | undefined)[] = [];
  const drafts = { get: (key: string) => kept.get(key), set: (key: string, text: string, files?: RemoteDraft["files"]) => { if (text || files?.length) kept.set(key, { text, files }); else kept.delete(key); } };
  const start = (...box: [] | [SendingBox]) => {
    let end!: (went: boolean) => Promise<boolean>;
    const work = new Promise<boolean>(resolve => { end = went => { resolve(went); return sent; }; });
    const stop = subscribeSends(() => told.push(sendingFrom("chat"))), sent = sendFromBox(drafts, "chat", true, () => work, ...box).finally(stop);
    return end;
  };
  return { drafts, kept, told, start };
}
const box = () => {
  const ended: boolean[] = [];
  return { ended, hands: () => boxContent("Mine"), ends: (went: boolean) => { expect(sendingFrom("chat")).toBeUndefined(); ended.push(went); } };
};

it.each([true, false])("asks the box that was opened last, and says that the chat is free again (went: %s)", async went => {
  const first = box(), second = box(), { told, start } = chat({ text: "First" }), end = start(first);
  expect([sendingFrom("chat"), goesOnFrom("chat", second), goesOnFrom("another", first)]).toEqual([true, true, false]);
  expect(await end(went)).toBe(went);
  expect([first.ended, second.ended, told]).toEqual([[], [went], [true, undefined]]);
  expect([goesOnFrom("chat", first), boxInHand("chat")]).toEqual([false, undefined]);
});

it("takes a message that was written elsewhere out of its chat's draft once it is out, and only that one", async () => {
  const message = { text: "First", files: [file("a")] };
  const gone = chat(message), end = gone.start();
  expect(boxInHand("chat")).toEqual(boxContent("First", message.files));
  await end(true);
  expect(gone.kept.size).toBe(0);

  const back = chat(message);
  await back.start()(false);
  expect(back.kept.get("chat")).toBe(message);

  const changed = chat(message), over = changed.start();
  changed.drafts.set("chat", "First of all", message.files);
  expect(boxInHand("chat")).toBeUndefined();
  await over(true);
  expect(changed.kept.get("chat")).toEqual({ text: "First of all", files: message.files });
});
