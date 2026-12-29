import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendNowCases, startScripted, type OpenScripted } from "../../../../../../../../packages/protocol/src/__tests__/fixtures/claude-send-now-cases";
import type { AgentAdapterContext } from "../../../types";
import { ClaudeSdkAdapter } from "../adapter";

let directory = "";
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "zeros-send-now-")); vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
afterEach(async () => { vi.useRealTimers(); await rm(directory, { recursive: true, force: true }); });

const open: OpenScripted = async (native, mode, emit) => {
  let answer = () => {};
  const adapter = new ClaudeSdkAdapter({ projectRoot: directory, mcpServers: [], sessionDirRoot: directory, emit: {
    onSessionUpdate: (_agent, event) => emit(event), onAgentStderr: () => {}, onAgentExit: () => {},
    onPermissionRequest: (_agent, permissionId) => { answer = () => { adapter.respondToPermission({ permissionId, response: { outcome: { outcome: "selected", optionId: "allow_once" } } }); }; },
    onQuestionRequest: (_agent, questionId) => { answer = () => { adapter.respondToQuestion({ questionId, response: { outcome: { outcome: "answered", answers: [{ questionId: "q0", selectedOptionIds: ["o0"] }] } } }); }; },
  } } as AgentAdapterContext, { queryFn: native });
  const { session: { sessionId } } = await adapter.newSession({ cwd: directory, cliBinary: process.execPath, env: { ZEROS_PERMISSION_MODE: mode === "asks" ? "default" : "bypass" } });
  const content = (text: string) => [{ type: "text" as const, text }];
  return { prompt: text => adapter.prompt({ sessionId, prompt: content(text) }), steer: (text, sendNow) => adapter.steer({ sessionId, prompt: content(text), ...(sendNow === undefined ? {} : { sendNow }) }),
    stop: () => adapter.cancel({ sessionId }), close: () => adapter.dispose(), answer: () => answer() };
};
it.each(sendNowCases)("%s", (_name, run) => run(open));
it("keeps the process and its other background work when Stop ended the moved command", async () => {
  const f = await startScripted(open), message = f.chat.steer("Also the docs.", true); await vi.advanceTimersByTimeAsync(0);
  const stopped = f.chat.stop(); await vi.advanceTimersByTimeAsync(6_000); await stopped; await message;
  expect(f.calls).toEqual(["move A", "interrupt", "stop task-A"]); await f.end();
});
