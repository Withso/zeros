import { join } from "node:path";
import { it } from "vitest";
import { expectCheckerSeesNoNote, expectSendNowMoves, expectStopEndsMove } from "../../../../../../../../packages/protocol/src/__tests__/fixtures/claude-send-now";
import type { AgentAdapterContext } from "../../../types";
import { ClaudeSdkAdapter } from "../adapter";

const open = (mode: string): Parameters<typeof expectSendNowMoves>[0] => async (fixture, native, emit) => {
  const adapter = new ClaudeSdkAdapter({ projectRoot: fixture.directory, mcpServers: [], sessionDirRoot: join(fixture.directory, "sessions"), emit: {
    onSessionUpdate: (_agent, event) => emit(event), onAgentStderr: () => {}, onAgentExit: () => {}, onPermissionRequest: () => {}, onQuestionRequest: () => {},
  } } as AgentAdapterContext, { queryFn: native });
  const { session: { sessionId } } = await adapter.newSession({ cwd: fixture.directory, cliBinary: fixture.executable,
    env: { ...fixture.env, ANTHROPIC_MODEL: "claude-sonnet-5-6", ZEROS_PERMISSION_MODE: mode } });
  const content = (text: string) => [{ type: "text" as const, text }];
  return { prompt: text => adapter.prompt({ sessionId, prompt: content(text) }), sendNow: text => adapter.steer({ sessionId, prompt: content(text), sendNow: true }),
    stop: () => adapter.cancel({ sessionId }), close: () => adapter.dispose() };
};

it.concurrent("lets Claude read a Send now message while its command and its helper go on", () => expectSendNowMoves(open("bypass")), 25_000);
it.concurrent("ends the command when the person presses Stop in the moment of the move", () => expectStopEndsMove(open("bypass")), 25_000);
it.concurrent("ends the command with Stop also when Claude Code refuses to end it", () => expectStopEndsMove(open("bypass"), true), 25_000);
it.concurrent("keeps the note out of what Auto mode's check reads as the person's words", () => expectCheckerSeesNoNote(open("auto")), 25_000);
