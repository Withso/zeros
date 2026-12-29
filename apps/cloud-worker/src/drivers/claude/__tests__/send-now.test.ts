import { afterEach, beforeEach, it, vi } from "vitest";
import { sendNowCases, type OpenScripted } from "../../../../../../packages/protocol/src/__tests__/fixtures/claude-send-now-cases";
import { ClaudeDriver } from "../driver";
import { input, text } from "./fake-query";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
afterEach(() => { vi.useRealTimers(); });

const open: OpenScripted = async (native, mode, emit) => {
  let answer = () => {};
  const driver = new ClaudeDriver({ query: native, executable: "/fixture/claude" });
  driver.onEvent(emit);
  await driver.open({ ...input, nativeSessionId: undefined, modeId: mode === "asks" ? "plan" : "bypass",
    onPermission: () => new Promise(resolve => { answer = () => resolve({ outcome: { outcome: "selected", optionId: "allow_once" } }); }),
    onQuestion: () => new Promise(resolve => { answer = () => resolve({ outcome: { outcome: "answered", answers: [{ questionId: "q0", selectedOptionIds: ["o0"] }] } }); }) });
  return { prompt: value => driver.prompt(text(value)), steer: (value, sendNow) => driver.steer(text(value), sendNow === undefined ? undefined : { sendNow }),
    stop: () => driver.interrupt(), close: () => driver.dispose(), answer: () => answer() };
};
it.each(sendNowCases)("%s", (_name, run) => run(open));
