import { describe, expect, it } from "vitest";
import { archiveRefusal, refusalText, restoredOn, restoreRefusal, waitingHere, workingThere } from "../remote-chat-words";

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

describe("a message that computer had no room for", () => {
  it("names the computer and what to do there", () => {
    expect([refusalText("no-space", "studio-linux"), refusalText("no-space")]).toEqual(["There is no space left on studio-linux. Make some room there, then try again.", "There is no space left on that computer. Make some room there, then try again."]);
    expect(refusalText("something-new", "studio-linux")).toBe("That didn’t work. Try again.");
    const refused = { ...view("unsent") as object, problem: "no-space" };
    expect(waitingHere(refused as never, "studio-linux", true)).toBe("There is no space left on studio-linux. Make some room there, then try again.");
    // The message that came back says it already.
    expect(waitingHere({ ...refused, failed: [{}] } as never, "studio-linux", true)).toBeUndefined();
  });
});

describe("a message whose file can't go", () => {
  const stuck = (problem: string, change: object = {}) => ({ ...view("unsent") as object, problem, ...change }) as never;
  it("says so while its computer is away too, where it would otherwise promise to send by itself", () => {
    expect(waitingHere(stuck("file-gone"), "studio", false, { reconnects: true })).toBe("Its file is no longer on this Mac. Attach it again.");
    // What that computer said last may be over once it is back.
    expect(waitingHere(stuck("no-space"), "studio", false, { reconnects: true })).toBe("Sends by itself when studio is back");
  });
  it("names what the person can do", () => {
    expect(["file-not-sent", "attachments-full", "no-space-here", "files-full", "storage-locked", "attachment-missing"].map(reason => refusalText(reason, "studio"))).toEqual([
      "This file didn’t reach that computer. Send it again.", "This workspace already holds 1 GB of sent files. Start a new workspace to send more.", "There is no space left on this Mac. Make some room there, then try again.",
      "1 GB of files already waits on this Mac. Send or delete some first.", "Unlock this Mac’s keychain, then try again.", "A file isn’t on that computer any more. Attach it again.",
    ]);
  });
});

describe("an archive on another computer", () => {
  const person = (name: string | null, agent: boolean) => ({ person: { accountId: "a", name }, agent }) as never;
  it("names whose work it would stop", () => {
    expect([
      [person("Priya", true)], [person("Priya", false)], [person(null, true)], [person("Priya", true), person("Sam", false)],
      [person("Priya", true), person(null, true)], [person("Priya", true), person("Sam", false), person("Kim", true)],
    ].map(workingThere)).toEqual([
      "Priya’s agent is working here.", "Priya is working here.", "Somebody’s agent is working here.", "Priya and Sam are working here.",
      "Priya and somebody else are working here.", "Priya and 2 others are working here.",
    ]);
  });
  it("says on which branch it came back, where that isn't the old one", () => {
    expect([restoredOn("in-use", "zeros/fix", "zeros/fix-2"), restoredOn("in-use", "", "zeros/fix-2"), restoredOn("missing", "zeros/fix", "zeros/fix")]).toEqual([
      'Branch "zeros/fix" is in use in another workspace there, so this one is on a new branch "zeros/fix-2".',
      'Its branch is in use in another workspace there, so this one is on a new branch "zeros/fix-2".',
      'Branch "zeros/fix" was missing, so it was made again from its last commit.',
    ]);
  });
  it("doesn't call it failed when nobody heard the answer", () => {
    for (const reason of ["uncertain", "host-changed"]) expect([archiveRefusal(reason), restoreRefusal(reason)]).toEqual(["No answer came back. The workspace may have been archived.", "No answer came back. The workspace may be back already."]);
    expect([archiveRefusal("not-connected"), archiveRefusal("capability-not-granted")]).toEqual(["Connect to that computer first.", "You may not archive or restore workspaces there now."]);
  });
});
