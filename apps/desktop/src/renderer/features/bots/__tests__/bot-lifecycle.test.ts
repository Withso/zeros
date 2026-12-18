import { beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({ performBotAction: vi.fn(), getBot: vi.fn(), updateBot: vi.fn() }));
vi.mock("../../../platform/cloud-bots", () => client);

import { ControlPlaneError } from "../../team/control-plane";
import { lifecycleErrorText, runBotAction } from "../bot-general";

const scope = { userId: "u", organizationId: "o" };

beforeEach(() => {
  client.performBotAction.mockReset();
  client.getBot.mockReset();
});

describe("lifecycle writes", () => {
  it("sends the confirmed revision once and never replays a stale Stop at a newer revision", async () => {
    client.performBotAction.mockRejectedValue(new ControlPlaneError(409, "bot_revision_conflict", "stale"));
    for (const action of ["stop", "recover", "delete", "archive"] as const) {
      client.performBotAction.mockClear();
      await expect(runBotAction(scope, "b", action, 7)).rejects.toThrow("stale");
      expect(client.performBotAction).toHaveBeenCalledTimes(1);
      expect(client.performBotAction).toHaveBeenCalledWith("o", "b", action, 7);
    }
    expect(client.getBot).not.toHaveBeenCalled();
  });

  it("asks the owner to look again after a stale revision, and keeps actionable server copy", () => {
    expect(lifecycleErrorText(new ControlPlaneError(409, "bot_revision_conflict", ""), "Scout", "x"))
      .toBe("Scout changed. Check it and try again.");
    expect(lifecycleErrorText(new ControlPlaneError(409, "bot_busy", "Scout is finishing a turn."), "Scout", "x"))
      .toBe("Scout is finishing a turn.");
    expect(lifecycleErrorText(new TypeError("offline"), "Scout", "Couldn’t stop")).toBe("Couldn’t stop");
  });
});
