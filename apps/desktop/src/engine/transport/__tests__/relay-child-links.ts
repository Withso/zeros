import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { deserialize, serialize } from "node:v8";
import { RelayChildLink } from "../relay-child";

/** Both ends of the channel between a computer's engine and its connector's process, without a second process. */
export function childLinks() {
  const ends = [new EventEmitter(), new EventEmitter()] as const;
  const link = (own: EventEmitter, other: EventEmitter) => new RelayChildLink(Object.assign(own, {
    connected: true,
    send(message: unknown, done: (error: Error | null) => void) {
      const sent = serialize(message);
      setImmediate(() => { other.emit("message", deserialize(sent)); done(null); });
      return true;
    },
  }) as unknown as ChildProcess);
  return { engine: link(ends[0], ends[1]), connector: link(ends[1], ends[0]) };
}
