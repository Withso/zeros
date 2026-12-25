import { describe, expect, it } from "vitest";
import { waitingHere } from "../remote-chat-words";

const view = (state: string, change: object = {}) => ({ messages: [{ operationId: "a", text: "Go", state, ...change }], failed: [], problem: undefined }) as never;

describe("a message that waits on this device", () => {
  it("says that it goes out by itself, so that nobody looks for a button", () => {
    expect(waitingHere(view("unsent"), "studio-linux", false, { reconnects: true })).toBe("Sends by itself when studio-linux is back");
    expect(waitingHere(view("unsent"), "studio-linux", false, { reconnects: true, paused: true })).toBe("Sends by itself after the pause");
    // One set up on this Mac has no such mark, and the app connects it by itself.
    expect(waitingHere(view("unsent"), "studio", false, { local: true })).toBe("Sends by itself when studio is back");
    // Nothing brings that connection back by itself, or by Connect.
    expect(waitingHere(view("unsent"), "studio-linux", false, { takenOff: true })).toBe("studio-linux isn’t added on this Mac any more.");
    // Disconnected by hand: it stays so until they connect it.
    expect(waitingHere(view("unsent"), "studio-linux", false, {})).toBe("Sends when you connect studio-linux again");
    // Nothing of it once the message is there, or the computer is.
    expect([waitingHere(view("waiting"), "studio-linux", false), waitingHere(view("unsent"), "studio-linux", true)]).toEqual([undefined, undefined]);
  });

  it("says that other agents come first, and what holds this device's own before that", () => {
    const behind = (state: string, change?: object) => ({ ...view(state, change) as object, waitsForOthers: true }) as never;
    expect(waitingHere(behind("waiting"), "studio-linux", true)).toBe("Starts when other agents on studio-linux are done.");
    expect(waitingHere(behind("unsent", { held: "workspace-changed" }), "studio-linux", true)).toBe("This workspace changed. Remove this message and send it again.");
  });
});
