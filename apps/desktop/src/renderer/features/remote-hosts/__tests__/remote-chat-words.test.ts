import { describe, expect, it } from "vitest";
import { waitingHere } from "../remote-chat-words";

const view = (state: string, change: object = {}) => ({ messages: [{ operationId: "a", text: "Go", state, ...change }], failed: [], problem: undefined }) as never;

describe("a message that waits on this device", () => {
  it("says that it goes out by itself, so that nobody looks for a button", () => {
    expect(waitingHere(view("unsent"), "studio-linux", false, { reconnects: true })).toBe("Sends by itself when studio-linux is back");
    expect(waitingHere(view("unsent"), "studio-linux", false, { reconnects: true, paused: true })).toBe("Sends by itself after the pause");
    // Disconnected by hand: it stays so until they connect it.
    expect(waitingHere(view("unsent"), "studio-linux", false, {})).toBe("Sends when you connect studio-linux again");
    // Nothing of it once the message is there, or the computer is.
    expect([waitingHere(view("waiting"), "studio-linux", false), waitingHere(view("unsent"), "studio-linux", true)]).toEqual([undefined, undefined]);
  });
});
