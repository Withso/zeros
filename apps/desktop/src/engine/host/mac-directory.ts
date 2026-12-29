import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import { RemoteSignedTextSchema } from "@zeros/protocol/remote-directory";
import { z } from "zod";
import { DirectoryNotAnswered, type AskDirectory } from "./directory-requests";

const channel = "mac-directory";
const envelope = z.strictObject({ channel: z.literal(channel), id: z.uuid() });
const request = envelope.extend({ signed: RemoteSignedTextSchema.nullable(), showing: z.boolean().optional() });
/** `refused`: Zeros' own status, which decides when it is asked again. `paused`: it paused connections for everyone. */
const reply = envelope.extend({ result: z.unknown(), refused: z.int().optional(), paused: z.boolean().optional() });
type Send = (value: object) => void;

export function askThroughConnector(child: EventEmitter, send: Send): AskDirectory {
  return async (signed, signal, showing) => {
    signal.throwIfAborted();
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener("abort", cancel);
        child.off("message", receive);
        child.off("exit", cancel);
      };
      const cancel = () => {
        cleanup();
        reject(new Error("Directory request ended"));
        send({ channel, id, signed: null });
      };
      const receive = (value: unknown) => {
        if (!value || typeof value !== "object" || !("channel" in value) || value.channel !== channel) return;
        const answer = reply.safeParse(value);
        if (!answer.success || answer.data.id !== id) return;
        cleanup();
        if (answer.data.refused !== undefined) reject(new DirectoryNotAnswered(answer.data.refused, answer.data.paused));
        else if (answer.data.result == null) reject(new Error("Directory unavailable"));
        else resolve(answer.data.result);
      };
      child.once("exit", cancel);
      child.on("message", receive);
      signal.addEventListener("abort", cancel, { once: true });
      send({ channel, id, signed, ...(showing !== undefined && { showing }) });
    });
  };
}

/** Only the child does network I/O. The engine signs the question and
 * checks every answer, including the response to a held request. */
export function serveDirectory(parent: EventEmitter, send: Send, ask: AskDirectory) {
  let pending: { id: string; stop: AbortController } | undefined;
  parent.on("message", (value: unknown) => {
    if (!value || typeof value !== "object" || !("channel" in value) || value.channel !== channel) return;
    const message = request.safeParse(value);
    if (!message.success) return;
    const { id, signed } = message.data;
    if (!signed) {
      if (pending?.id === id) pending.stop.abort();
      return;
    }
    pending?.stop.abort();
    const stop = new AbortController();
    pending = { id, stop };
    void ask(signed, stop.signal, message.data.showing).then(result => ({ result }), (error: unknown) =>
      ({ result: null, ...(error instanceof DirectoryNotAnswered && { refused: error.status, paused: error.paused }) })).then(answer => {
      if (stop.signal.aborted) return;
      pending = undefined;
      send({ channel, id, ...answer });
    });
  });
}
