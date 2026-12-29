import { it } from "vitest";
import { expectSendNowMoves, expectStopEndsMove } from "../../../../../../packages/protocol/src/__tests__/fixtures/claude-send-now";
import { ClaudeDriver } from "../driver";
import { text } from "./fake-query";

const open: Parameters<typeof expectSendNowMoves>[0] = async (fixture, native, emit) => {
  const driver = new ClaudeDriver({ executable: fixture.executable, query: native });
  driver.onEvent(emit);
  await driver.open({ sessionId: "send-now", cwd: fixture.directory, model: "claude-sonnet-5-6", apiKey: "offline-native-fixture-key" });
  return { prompt: value => driver.prompt(text(value)), sendNow: value => driver.steer(text(value), { sendNow: true }),
    stop: () => driver.interrupt(), close: () => driver.dispose() };
};

it.concurrent("lets Claude read a Send now message while its command and its helper go on", () => expectSendNowMoves(open), 25_000);
it.concurrent("ends the command when the person presses Stop in the moment of the move", () => expectStopEndsMove(open), 25_000);
it.concurrent("ends the command with Stop also when Claude Code refuses to end it", () => expectStopEndsMove(open, true), 25_000);
