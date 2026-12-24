import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { askThroughConnector, serveDirectory } from "../mac-directory";

it("cancels a held directory request on the network side and refuses a late reply for a newer question", async () => {
  const owner = new EventEmitter(), worker = new EventEmitter();
  const send = (value: object) => { worker.emit("message", value); };
  const reply = (value: object) => { owner.emit("message", value); };
  const ask = askThroughConnector(owner, send);
  const question = { payload: "{}", keyId: randomBytes(12).toString("base64url"), signature: randomBytes(64).toString("base64url") };
  const abort = new AbortController();
  let finish!: (value: { answer: string }) => void;
  const read = vi.fn(async (_: unknown, _signal: AbortSignal) => ({ answer: "current" }))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  serveDirectory(worker, reply, read);
  const prior = ask(question, abort.signal);
  abort.abort();
  await expect(prior).rejects.toThrow();
  expect(read.mock.calls[0]![1].aborted).toBe(true);
  const next = ask(question, new AbortController().signal);
  finish({ answer: "old" });
  expect(await next).toEqual({ answer: "current" });
  expect(owner.listenerCount("message")).toBe(0);
});
