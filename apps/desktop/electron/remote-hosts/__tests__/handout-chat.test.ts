import { expect, it } from "vitest";
import { HandoutAnswerSchema, handoutChat } from "../../../shared/agent-handout";
import { HANDOVER_RESULTS } from "../../../shared/agent-handover";

it("tells a computer neither the time of the end nor a stop nor the switch, which an older one would refuse with the whole answer", () => {
  const known = { state: "idle" as const, revision: "2", messages: [{ id: "1", role: "assistant" as const, text: "Done.", createdAt: 1 }] };
  expect(HANDOVER_RESULTS.read.parse({ ...known, endedAt: 5 })).toEqual({ ...known, endedAt: 5 });
  expect(handoutChat({ ...known, endedAt: 5, stopped: true, results: false })).toEqual(known);
  expect(HandoutAnswerSchema.safeParse({ chat: handoutChat({ ...known, endedAt: null }) }).success).toBe(true);
});
