import { beforeEach, expect, it } from "vitest";
import { BLANK, useSessionsStore } from "../sessions-store";
import type { AgentTextMessage } from "../use-agent-session";

const row = (id: string, extra: Partial<AgentTextMessage> = {}): AgentTextMessage =>
  ({ id, kind: "text", role: "user", text: id, createdAt: 1, ...extra });

beforeEach(() => useSessionsStore.getState().clearAll());

// A send typed over a cached Local paint appends its waiting prompt to the
// provisional rows. If that append made the slot resident, the engine window
// would be skipped and the cached copy would stand in for history.
it.each(["/personal/repo", "/organization/repo"])("keeps a provisional slot provisional when a message is appended in %s", (cwd) => {
  const store = useSessionsStore.getState();
  store.setSession("chat", { ...BLANK, cwd, transcriptState: "loading", transcriptPresentation: { source: "cache" },
    messages: [row("cached")] });
  store.patchSession("chat", { messages: [row("cached"), row("queued", { queued: true })] });
  expect(useSessionsStore.getState().sessions.chat).toMatchObject({
    transcriptState: "loading", transcriptPresentation: { source: "cache" },
  });
  // The engine window names its state explicitly and still publishes.
  store.patchSession("chat", { messages: [row("engine")], transcriptState: "resident", transcriptPresentation: null });
  expect(useSessionsStore.getState().sessions.chat).toMatchObject({ transcriptState: "resident", transcriptPresentation: null });
});

it("still makes a non-provisional loading slot resident on a local message change", () => {
  const store = useSessionsStore.getState();
  store.setSession("chat", { ...BLANK, cwd: "/repo", transcriptState: "loading" });
  store.patchSession("chat", { messages: [row("new")] });
  expect(useSessionsStore.getState().sessions.chat?.transcriptState).toBe("resident");
});
