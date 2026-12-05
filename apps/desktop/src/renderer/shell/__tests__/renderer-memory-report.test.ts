// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { useSessionsStore } from "../../features/agent/sessions-store";
import { useWorkspaceStore } from "../../state/workspace-store";
import { useTerminalStore } from "../terminal/terminal-store";
import { collectRendererMemoryCounts } from "../renderer-memory-report";

afterEach(() => { document.body.innerHTML = ""; });

it("counts what the renderer holds, with outermost hidden retained surfaces only", () => {
  const sessions = useSessionsStore.getState().sessions;
  useSessionsStore.setState({ sessions: {
    a: { ...Object.values(sessions)[0], messages: [{}, {}] },
    b: { ...Object.values(sessions)[0], messages: [] },
  } as never });
  useWorkspaceStore.setState({ chats: [{ id: "c1" }, { id: "c2" }, { id: "c3" }] as never });
  useTerminalStore.setState({ sessions: [{ id: "t1" }] as never });
  document.body.innerHTML = `
    <div inert><div inert><div class="xterm"></div></div></div>
    <div inert><div class="cm-editor"></div></div>
    <div><div class="cm-editor"></div><iframe></iframe></div>`;
  const counts = collectRendererMemoryCounts();
  expect(counts).toMatchObject({ chats: 3, agentSessions: 2, residentTranscripts: 1, messages: 2, terminals: 1,
    terminalViews: 1, editors: 2, iframes: 1, hiddenRetainedSurfaces: 2 });
  expect(Object.values(counts).every(value => Number.isSafeInteger(value) && value >= 0)).toBe(true);
});
