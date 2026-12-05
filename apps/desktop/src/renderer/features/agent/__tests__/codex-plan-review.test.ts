import { describe, expect, it, vi } from "vitest";

import { implementCodexPlanHere } from "../codex-plan-review";

function steps(left: boolean | Error, active = true) {
  return {
    exitPlanMode: vi.fn(async () => {
      if (left instanceof Error) throw left;
      return left;
    }),
    stillActive: vi.fn(() => active),
    send: vi.fn(async () => {}),
    failed: vi.fn(),
  };
}

describe("implementing an approved Codex plan in this chat", () => {
  it("sends only after Plan mode was left", async () => {
    const s = steps(true);
    await implementCodexPlanHere(s);
    expect(s.exitPlanMode.mock.invocationCallOrder[0]).toBeLessThan(s.send.mock.invocationCallOrder[0]!);
    expect(s.failed).not.toHaveBeenCalled();
  });

  it("does not send while still in Plan mode, and says so", async () => {
    const s = steps(false);
    await implementCodexPlanHere(s);
    expect(s.send).not.toHaveBeenCalled();
    expect(s.failed).toHaveBeenCalledWith("Couldn't leave Plan mode.");
  });

  it("does not send when switching modes fails", async () => {
    const s = steps(new Error("mode refused"));
    await implementCodexPlanHere(s);
    expect(s.send).not.toHaveBeenCalled();
    expect(s.failed).toHaveBeenCalledWith("Couldn't leave Plan mode.");
  });

  it("does not send into a chat the user has left", async () => {
    const s = steps(true, false);
    await implementCodexPlanHere(s);
    expect(s.send).not.toHaveBeenCalled();
    expect(s.failed).not.toHaveBeenCalled();
  });

  it("reports a failed send", async () => {
    const s = steps(true);
    s.send.mockRejectedValueOnce(new Error("offline"));
    await implementCodexPlanHere(s);
    expect(s.failed).toHaveBeenCalledWith("Couldn't implement the plan in this session.");
  });
});
