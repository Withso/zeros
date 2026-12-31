import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage, AgentTextMessage } from "@zeros/protocol/agent-messages";
import type { ChatThread } from "../../../state/store";
import type { SessionsActions } from "../sessions-context";
import type { ComposerAttachment } from "../composer-attachments";
import { compactAndRetryAgentTurn, retryAgentTurn } from "../retry-agent-turn";
import { BLANK } from "../sessions-store";
import { groupMessagesIntoTurns } from "../turn-grouping";
import type { AgentSessionState } from "../use-agent-session";

const { encode, transcript } = vi.hoisted(() => ({
  encode: vi.fn(),
  transcript: vi.fn(),
}));
vi.mock("../encode-attachments", () => ({ encodeAttachments: encode }));
vi.mock("../chat-transcript-attach", async (original) => ({
  ...(await original<typeof import("../chat-transcript-attach")>()),
  loadTranscriptSnapshot: transcript,
}));

const prompt: AgentTextMessage = {
  id: "u1",
  kind: "text",
  role: "user",
  text: "Fix `a.ts`",
  retryText: "Fix the original expanded file context",
  createdAt: 1,
};
const source: ChatThread = {
  id: "source",
  folder: "/repo",
  agentId: "codex",
  agentName: "Codex",
  model: "chosen-model",
  effort: "high",
  permissionMode: "tool-approval",
  title: "Fix race",
  createdAt: 1,
  updatedAt: 2,
};

const output: AgentTextMessage = {
  id: "a1", kind: "text", role: "agent", text: "Work completed so far", createdAt: 2,
};

/** Another chat ended while this one worked, and its note joined the running turn. */
const joinedNote: AgentTextMessage = {
  id: "note", kind: "text", role: "user", text: 'Chat "Research" finished its turn: completed.', createdAt: 3, steeredTurnId: prompt.id,
  localNote: { chatId: "child", title: "Research", agentId: "codex", link: "zeros://chat/child", event: "done", status: "completed" },
};

function harness(initial: Partial<AgentSessionState> = {}) {
  const chats = new Map([[source.id, source]]);
  let slot: AgentSessionState = {
    ...BLANK, agentId: "codex", agentRole: "code", cwd: "/repo",
    messages: [prompt], status: "ready", ...initial,
  };
  let generation = 0;
  const sessions = {
    getSendGeneration: vi.fn(() => generation),
    getSession: vi.fn((id: string): AgentSessionState => id === source.id ? slot : {
      ...BLANK, agentId: "codex", agentRole: "code", cwd: slot.cwd, status: "ready",
    }),
    getCloseActivity: vi.fn(() => ({ running: false, queuedCount: 0 })),
    prepareForSend: vi.fn<() => Promise<void> | null>(() => null),
    ensureSession: vi.fn(async () => {}),
    sendPrompt: vi.fn(async () => {}),
    recoverCloudPrompt: vi.fn(async () => false),
  };
  const dependencies = {
    sessions: sessions as unknown as SessionsActions,
    getChat: (id: string) => chats.get(id),
    askAutoFix: vi.fn(async (_chatId: string) => {}),
    publishChat: vi.fn((chat: ChatThread) => chats.set(chat.id, chat)),
  };
  return {
    chats,
    sessions,
    dependencies,
    cancel: () => {
      generation += 1;
    },
    advance: () => {
      slot = { ...slot, messages: [...slot.messages, { ...prompt, id: "u2" }] };
    },
    update: (patch: Partial<AgentSessionState>) => { slot = { ...slot, ...patch }; },
  };
}

beforeEach(() => {
  encode
    .mockReset()
    .mockResolvedValue({
      blocks: [{ type: "text", text: "file bytes" }],
      bubbleAttachments: [{ kind: "text", name: "a.txt" }],
      skipped: [],
    });
  transcript
    .mockReset()
    .mockResolvedValue({
      text: "User: fix race\nAgent: inspected a.ts",
      count: 2,
      complete: true,
    });
});

describe("explicit failed-turn recovery", () => {
  it("retries an earlier refused durable message from its saved bytes while later work remains queued", async () => {
    const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const h = harness({ cwd: folder, status: "ready", cloudOutbox: { rows: [prompt], states: {}, pendingCount: 1, waiting: false } });
    h.chats.set(source.id, { ...source, folder }); h.advance(); h.sessions.getCloseActivity.mockReturnValue({ running: true, queuedCount: 1 });
    h.sessions.recoverCloudPrompt.mockResolvedValue(true);
    await retryAgentTurn({ chatId: source.id, prompt, events: [], newChat: false }, h.dependencies);
    expect(h.sessions.recoverCloudPrompt).toHaveBeenCalledExactlyOnceWith(source.id, prompt.id, true);
    expect(h.sessions.ensureSession).not.toHaveBeenCalled(); expect(h.sessions.prepareForSend).not.toHaveBeenCalled();
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled(); expect(encode).not.toHaveBeenCalled();
  });
  it("retries two refused messages together, coalescing only another click on the same message", async () => {
    const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const second = { ...prompt, id: "u2" };
    const h = harness({ cwd: folder, cloudOutbox: { rows: [prompt, second], states: {}, pendingCount: 0, waiting: false } });
    h.chats.set(source.id, { ...source, folder });
    const retry = (row: AgentTextMessage) => retryAgentTurn({ chatId: source.id, prompt: row, events: [], newChat: false }, h.dependencies);
    await Promise.all([retry(prompt), retry(second), retry(prompt)]);
    expect(h.sessions.recoverCloudPrompt.mock.calls).toEqual([[source.id, prompt.id, true], [source.id, second.id, true]]);
    await retry(prompt);
    expect(h.sessions.recoverCloudPrompt).toHaveBeenCalledTimes(3);
  });
  it("resumes a cloud message only through the saved outbox, under the id every device picks", async () => {
    const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const request = { chatId: source.id, prompt, events: [output], newChat: false, resumeAs: { id: "resume-1-u1", lastStop: null } };
    const h = harness({ cwd: folder, status: "ready", cloudOutbox: { rows: [prompt], states: {}, pendingCount: 0, waiting: false } });
    h.chats.set(source.id, { ...source, folder });
    await retryAgentTurn(request, h.dependencies);
    expect(h.sessions.recoverCloudPrompt).toHaveBeenCalledExactlyOnceWith(source.id, prompt.id, true, { id: "resume-1-u1", lastStop: null });
    // Without its saved copy another device can't be ruled out.
    const other = harness({ cwd: folder, status: "ready" }); other.chats.set(source.id, { ...source, folder });
    await retryAgentTurn(request, other.dependencies);
    expect(other.sessions.recoverCloudPrompt).not.toHaveBeenCalled(); expect(other.sessions.sendPrompt).not.toHaveBeenCalled();
    const local = harness();
    await retryAgentTurn(request, local.dependencies);
    expect(local.sessions.sendPrompt).toHaveBeenCalledOnce();
  });
  it.each([false, true])("observes an unconfirmed cloud command before Retry can prepare or fork (new chat: %s)", async newChat => {
    const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const h = harness({ cwd: folder, status: "failed" }); h.chats.set(source.id, { ...source, folder });
    let confirm!: (handled: boolean) => void;
    h.sessions.recoverCloudPrompt.mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
    const request = { chatId: source.id, prompt, events: [output], newChat };
    const first = retryAgentTurn(request, h.dependencies), duplicate = retryAgentTurn(request, h.dependencies);
    try {
      expect(h.sessions.recoverCloudPrompt).toHaveBeenCalledExactlyOnceWith(source.id, prompt.id);
      expect(h.sessions.prepareForSend).not.toHaveBeenCalled(); expect(h.sessions.ensureSession).not.toHaveBeenCalled();
      expect(h.sessions.sendPrompt).not.toHaveBeenCalled(); expect(h.dependencies.publishChat).not.toHaveBeenCalled();
    } finally { confirm(true); await Promise.all([first, duplicate]); }
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled(); expect(encode).not.toHaveBeenCalled();
  });

  it("never falls through to a fresh send when the original cloud receipt is unavailable", async () => {
    const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const h = harness({ cwd: folder, status: "failed" }); h.chats.set(source.id, { ...source, folder });
    h.sessions.recoverCloudPrompt.mockRejectedValueOnce(new Error("original command unavailable"));
    await expect(retryAgentTurn({ chatId: source.id, prompt, events: [output], newChat: false }, h.dependencies))
      .rejects.toThrow("original command unavailable");
    expect(h.sessions.prepareForSend).not.toHaveBeenCalled(); expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
  });

  describe.each([
    { owner: "Local", folder: "/repo", offWindow: true },
    { owner: "organization-local", folder: "/organization/repo", offWindow: true },
    { owner: "cloud", folder: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", offWindow: false },
  ])("$owner", ({ folder, offWindow }) => {
    it.each([false, true])("retries the confirmed opening prompt, new chat: %s", async (newChat) => {
      const h = harness({
        cwd: folder, transcriptState: "resident",
        messages: offWindow ? [output] : [prompt, output],
        leadingPrompt: offWindow ? prompt : null,
      });
      h.chats.set(source.id, { ...source, folder });
      await retryAgentTurn({ chatId: source.id, prompt, events: [output], newChat }, h.dependencies);
      expect(h.sessions.sendPrompt).toHaveBeenCalledOnce();
      const args = h.sessions.sendPrompt.mock.calls[0] as unknown[];
      expect(args[0]).toBe(newChat ? h.dependencies.publishChat.mock.calls[0][0].id : source.id);
      expect(args[1]).toContain(prompt.retryText);
      expect(transcript).toHaveBeenCalledTimes(newChat ? 1 : 0);
    });

    it.each([false, true])("sends the person's own message again when another chat's note joined the turn, new chat: %s", async (newChat) => {
      const h = harness({
        cwd: folder, transcriptState: "resident",
        messages: offWindow ? [output, joinedNote] : [prompt, output, joinedNote],
        leadingPrompt: offWindow ? prompt : null,
      });
      h.chats.set(source.id, { ...source, folder });
      await retryAgentTurn({ chatId: source.id, prompt, events: [output, joinedNote], newChat }, h.dependencies);
      expect(h.sessions.sendPrompt).toHaveBeenCalledOnce();
      const [, sent, shown] = h.sessions.sendPrompt.mock.calls[0] as unknown[];
      expect(sent).toContain(prompt.retryText); expect(sent).not.toContain("Research"); expect(shown).toBe("Continue");
    });
  });

  it("offers the person's last own message for a turn that a note joined, and still leaves a newer message alone", async () => {
    const steer = { ...prompt, id: "u2", text: "Only in a.ts", retryText: undefined, steeredTurnId: prompt.id, createdAt: 2 };
    const messages = [prompt, output, steer, joinedNote];
    const turn = groupMessagesIntoTurns(messages).at(-1)!;
    const h = harness({ messages });
    await retryAgentTurn({ chatId: source.id, prompt: turn.userPrompt!, events: turn.providerEvents, newChat: false }, h.dependencies);
    expect((h.sessions.sendPrompt.mock.calls[0] as unknown[])[1]).toContain("Only in a.ts");
    // A note that opened its own turn is newer than the message whose Retry was clicked.
    const later = harness({ messages: [prompt, output, { ...joinedNote, steeredTurnId: undefined }] });
    await retryAgentTurn({ chatId: source.id, prompt, events: [output], newChat: false }, later.dependencies);
    expect(later.sessions.sendPrompt).not.toHaveBeenCalled();
  });

  it.each(["cold", "loading"] as const)("does not retry an off-window prompt from a %s transcript", async (transcriptState) => {
    const h = harness({
      messages: [output], leadingPrompt: prompt, transcriptState,
      transcriptPresentation: { source: "cache" },
    });
    await retryAgentTurn({ chatId: source.id, prompt, events: [output], newChat: false }, h.dependencies);
    expect(h.sessions.prepareForSend).not.toHaveBeenCalled();
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
  });

  it.each(["newer turn", "changed opening", "eviction", "cached presentation", "workspace change", "cancellation"] as const)(
    "revalidates an off-window opening after attachment reads: %s",
    async (change) => {
      const h = harness({ messages: [output], leadingPrompt: prompt, transcriptState: "resident" });
      let release!: () => void;
      encode.mockReturnValueOnce(new Promise(resolve => {
        release = () => resolve({ blocks: [], bubbleAttachments: [], skipped: [] });
      }));
      const retry = retryAgentTurn({ chatId: source.id, prompt, events: [output], newChat: false }, h.dependencies);
      try {
        expect(encode).toHaveBeenCalledOnce();
        switch (change) {
          case "newer turn": h.advance(); break;
          case "changed opening": h.update({ leadingPrompt: { ...prompt, id: "u2" } }); break;
          case "eviction": h.update({ transcriptState: "cold", messages: [], leadingPrompt: null }); break;
          case "cached presentation": h.update({ transcriptState: "loading", transcriptPresentation: { source: "cache" } }); break;
          case "workspace change": h.chats.set(source.id, { ...source, folder: "/another-repo" }); break;
          case "cancellation": h.cancel(); break;
        }
      } finally {
        release();
        await retry;
      }
      expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
    },
  );

  it("uses the same cloud wake identity for preparation and the queued retry", async () => {
    const h = harness();
    h.chats.set(source.id, { ...source, folder: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" });
    await retryAgentTurn({ chatId: source.id, prompt, events: [], newChat: false }, h.dependencies);
    const prepared = h.sessions.prepareForSend.mock.calls[0] as unknown[];
    const sent = h.sessions.sendPrompt.mock.calls[0] as unknown[];
    expect(prepared[1]).toEqual({ id: expect.any(String) });
    expect(sent[9]).toBe(prepared[1]);
  });
  it.each([false, true])("prepares cloud use before admission and honors cancellation: %s", async cancel => {
    const h = harness();
    let ready!: () => void;
    h.sessions.prepareForSend.mockReturnValue(new Promise<void>(resolve => { ready = resolve; }));
    const retry = retryAgentTurn({ chatId: "source", prompt, events: [], newChat: false }, h.dependencies);
    try {
      await Promise.resolve();
      expect(h.sessions.prepareForSend).toHaveBeenCalledExactlyOnceWith("source");
      expect(h.sessions.ensureSession).not.toHaveBeenCalled();
      expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
      if (cancel) h.cancel();
    } finally { ready(); await retry; }
    expect(h.sessions.ensureSession).toHaveBeenCalledTimes(cancel ? 0 : 1);
    expect(h.sessions.sendPrompt).toHaveBeenCalledTimes(cancel ? 0 : 1);
    expect(h.sessions.getSession("source").messages).toEqual([prompt]);
  });
  it("refreshes inline attachment metadata without changing text or mention order", async () => {
    const oldPath = ".context/local/attachments/attachment/report.pdf";
    const newPath = ".context/shared/attachments/attachment/report.pdf";
    const attachment = {
      kind: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      delivery: "reference" as const,
      attachmentId: "attachment",
      diskPath: oldPath,
    };
    const before = { type: "text" as const, text: "Read " };
    const after = { type: "mention" as const, label: "a.ts", path: "a.ts", kind: "file" as const };
    const withAttachment: AgentTextMessage = {
      ...prompt,
      attachments: [attachment],
      segments: [before, { type: "attachment", ...attachment }, after],
    };
    const h = harness();
    h.sessions.getSession.mockImplementation(() => ({ ...BLANK, agentId: "codex", agentRole: "code", cwd: "/repo", messages: [withAttachment], status: "ready" }));
    const refreshed = { ...attachment, diskPath: newPath, size: 42 };
    encode.mockResolvedValue({ blocks: [{ type: "text", text: "current file reference" }], bubbleAttachments: [refreshed], skipped: [] });
    await retryAgentTurn({ chatId: "source", prompt: withAttachment, events: [], newChat: false }, h.dependencies);
    expect(h.sessions.sendPrompt).toHaveBeenCalledOnce();
    const args = h.sessions.sendPrompt.mock.calls[0] as unknown[];
    expect(args[4]).toEqual([refreshed]);
    expect(args[5]).toEqual([before, { type: "attachment", ...refreshed }, after]);
  });

  it("retains the source transcript through repeated recovery of a segmented prompt", async () => {
    const segmentedPrompt: AgentTextMessage = { ...prompt, segments: [{ type: "text", text: prompt.text }] };
    const h = harness();
    const messages = new Map<string, AgentTextMessage[]>([["source", [segmentedPrompt]]]);
    h.sessions.getSession.mockImplementation((id: string) => ({ ...BLANK, agentId: "codex", agentRole: "code", cwd: "/repo", messages: messages.get(id) ?? [], status: "ready" }));
    encode.mockImplementation(async (attachments: ComposerAttachment[]) => ({
      blocks: attachments.map(a => ({ type: "text", text: a.text || a.name })),
      bubbleAttachments: attachments.map(a => ({ kind: a.kind, name: a.name, mimeType: a.mimeType, delivery: "reference", attachmentId: a.contextAttachmentId ?? a.id, diskPath: a.diskPath ?? `.context/local/attachments/${a.id}/transcript.txt` })),
      skipped: [],
    }));
    await retryAgentTurn({ chatId: "source", prompt: segmentedPrompt, events: [], newChat: true }, h.dependencies);
    const first = h.sessions.sendPrompt.mock.calls[0] as unknown as Parameters<SessionsActions["sendPrompt"]>;
    const chatId = first[0];
    const retriedPrompt: AgentTextMessage = { ...segmentedPrompt, id: "retry-1", attachments: first[4], segments: first[5] };
    messages.set(chatId, [retriedPrompt]);
    expect(retriedPrompt.attachments).toHaveLength(1);
    await retryAgentTurn({ chatId, prompt: retriedPrompt, events: [], newChat: false }, h.dependencies);
    expect(encode).toHaveBeenCalledTimes(2);
    expect(encode.mock.calls[1][0]).toHaveLength(1);
    expect(encode.mock.calls[1][0][0]).toMatchObject({ contextAttachmentId: retriedPrompt.attachments![0].attachmentId });
    const second = h.sessions.sendPrompt.mock.calls[1] as unknown[];
    expect(second[4]).toEqual(first[4]);
    expect(second[5]).toEqual([{ type: "text", text: prompt.text }, { type: "attachment", ...retriedPrompt.attachments![0] }]);
  });

  it("resends the undelivered expanded request with its attachments", async () => {
    const h = harness();
    await retryAgentTurn(
      { chatId: "source", prompt, events: [], newChat: false },
      h.dependencies,
    );
    expect(h.sessions.sendPrompt).toHaveBeenCalledWith(
      "source",
      prompt.retryText,
      prompt.text,
      [{ type: "text", text: "file bytes" }],
      [{ kind: "text", name: "a.txt" }],
      undefined,
      undefined,
    );
  });

  it("continues partial work and sends a concise transcript in a fresh chat", async () => {
    const h = harness();
    const pending = retryAgentTurn(
      {
        chatId: "source",
        prompt,
        events: [
          {
            id: "a1",
            kind: "text",
            role: "agent",
            text: "I fixed the first file",
            createdAt: 2,
          },
        ],
        newChat: true,
      },
      h.dependencies,
    );
    expect(h.dependencies.publishChat).toHaveBeenCalledTimes(1);
    const fresh = h.dependencies.publishChat.mock.calls[0][0];
    expect(fresh).toMatchObject({
      sourceChatId: "source",
      model: "chosen-model",
    });
    expect(fresh.providerBinding).toBeUndefined();
    await pending;
    expect(transcript).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: "source",
        mode: "concise",
        throughMessageId: "u1",
      }),
    );
    expect(encode.mock.calls[0][0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "text",
          text: expect.stringContaining("inspected a.ts"),
        }),
      ]),
    );
    expect(h.sessions.sendPrompt).toHaveBeenCalledWith(
      fresh.id,
      expect.stringContaining("Continue the interrupted request"),
      "Continue",
      expect.any(Array),
      expect.any(Array),
      undefined,
      undefined,
    );
  });

  it("deduplicates clicks and abandons preparation if the source moves to a newer turn", async () => {
    const h = harness();
    let release!: (value: unknown) => void;
    encode.mockReturnValueOnce(
      new Promise((r) => {
        release = r;
      }),
    );
    const first = retryAgentTurn(
      { chatId: "source", prompt, events: [], newChat: false },
      h.dependencies,
    );
    await retryAgentTurn(
      { chatId: "source", prompt, events: [], newChat: true },
      h.dependencies,
    );
    expect(h.dependencies.publishChat).not.toHaveBeenCalled();
    h.advance();
    release({ blocks: [], bubbleAttachments: [], skipped: [] });
    await first;
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
  });

  it("does not send an incomplete retry when an attachment cannot be read", async () => {
    const h = harness();
    encode.mockResolvedValueOnce({
      blocks: [],
      bubbleAttachments: [],
      skipped: [{ name: "a.txt", reason: "unavailable" }],
    });
    await expect(
      retryAgentTurn(
        { chatId: "source", prompt, events: [], newChat: false },
        h.dependencies,
      ),
    ).rejects.toThrow("a.txt");
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
  });

  it("abandons a deleted destination without sending into another chat", async () => {
    const h = harness();
    transcript.mockImplementationOnce(async () => {
      h.chats.clear();
      return { text: "history", count: 1, complete: true };
    });
    await retryAgentTurn(
      { chatId: "source", prompt, events: [], newChat: true },
      h.dependencies,
    );
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
  });

  it("honors Stop or close while retry preparation is awaiting attachment reads", async () => {
    const h = harness();
    encode.mockImplementationOnce(async () => {
      h.cancel();
      return { blocks: [], bubbleAttachments: [], skipped: [] };
    });
    await retryAgentTurn(
      { chatId: "source", prompt, events: [], newChat: false },
      h.dependencies,
    );
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
  });
});

describe("compact and retry after a full context", () => {
  afterEach(() => { vi.useRealTimers(); });

  const compaction = (status: "in_progress" | "completed" | "failed", rawOutput?: unknown): AgentMessage => ({
    id: "compact-1", kind: "tool", toolCallId: "compact-1", toolKind: "compaction", title: "Compacting", status,
    createdAt: 3, ...(rawOutput ? { rawOutput } : {}),
  } as unknown as AgentMessage);

  function compactHarness(initial: Partial<AgentSessionState> = {}) {
    const h = harness({ sessionId: "native", messages: [prompt, output], ...initial });
    const compactContext = vi.fn();
    const dependencies = { ...h.dependencies, sessions: { ...h.dependencies.sessions, compactContext } as unknown as SessionsActions };
    const run = () => compactAndRetryAgentTurn({ chatId: source.id, prompt, events: [output] }, dependencies);
    return { ...h, compactContext, run };
  }

  it("retries ahead of failed Local follow-ups while keeping active and stopped queues blocked", async () => {
    const h = harness({ messages: [prompt, { ...prompt, id: "next", queued: true }] });
    const run = () => retryAgentTurn({ chatId: source.id, prompt, events: [output], newChat: false }, h.dependencies);
    h.sessions.getCloseActivity.mockReturnValue({ running: false, queuedCount: 1 });
    await run();
    h.update({ queuePaused: true, queuePauseReason: "stop" });
    await run();
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
    h.update({ queuePauseReason: "turn-failed" });
    await Promise.all([run(), run()]);
    expect(h.sessions.sendPrompt).toHaveBeenCalledOnce();
  });

  it("does not let an automatic limit resume release a queue paused by reload", async () => {
    const h = harness({ queuePaused: true, queuePauseReason: "reload" });
    h.sessions.getCloseActivity.mockReturnValue({ running: false, queuedCount: 1 });
    await retryAgentTurn({ chatId: source.id, prompt, events: [], newChat: false, resumeAs: { id: "resume-1-u1" } }, h.dependencies);
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
  });

  it("compacts, waits for the row and an idle chat, then resends the same turn", async () => {
    vi.useFakeTimers();
    const h = compactHarness();
    h.update({ queuePaused: true, queuePauseReason: "turn-failed" });
    h.sessions.getCloseActivity.mockReturnValue({ running: false, queuedCount: 2 });
    const done = h.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.compactContext).toHaveBeenCalledExactlyOnceWith(source.id);
    h.update({ messages: [prompt, output, compaction("in_progress")] });
    await vi.advanceTimersByTimeAsync(1_000);
    h.update({ messages: [prompt, output, compaction("completed")] });
    h.sessions.getCloseActivity.mockReturnValue({ running: true, queuedCount: 0 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
    h.sessions.getCloseActivity.mockReturnValue({ running: false, queuedCount: 2 });
    await vi.advanceTimersByTimeAsync(250);
    await done;
    expect(h.sessions.sendPrompt).toHaveBeenCalledOnce();
    expect(h.sessions.sendPrompt.mock.calls[0]).toEqual(expect.arrayContaining([source.id, "Continue"]));
    expect(String((h.sessions.sendPrompt.mock.calls[0] as unknown[])[1])).toContain(prompt.retryText);
  });

  it("resends the person's own message when another chat's note joined the turn", async () => {
    vi.useFakeTimers();
    const h = compactHarness({ messages: [prompt, output, joinedNote] });
    const done = h.run();
    await vi.advanceTimersByTimeAsync(0);
    h.update({ messages: [prompt, output, joinedNote, compaction("completed")] });
    await vi.advanceTimersByTimeAsync(250);
    await done;
    expect(String((h.sessions.sendPrompt.mock.calls[0] as unknown[])[1])).toContain(prompt.retryText);
  });

  it("ignores an earlier compaction row and sends nothing when this one fails", async () => {
    vi.useFakeTimers();
    const earlier = { ...compaction("completed"), id: "compact-0" } as AgentMessage;
    const h = compactHarness({ messages: [prompt, output, earlier] });
    const done = h.run();
    const failure = expect(done).rejects.toThrow("Not enough messages to compact.");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
    h.update({ messages: [prompt, output, earlier, compaction("failed", { error: "Not enough messages to compact." })] });
    await vi.advanceTimersByTimeAsync(250);
    await failure;
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
  });

  it("reports a compaction that never starts", async () => {
    vi.useFakeTimers();
    const h = compactHarness();
    const failure = expect(h.run()).rejects.toThrow("Compaction didn't start");
    await vi.advanceTimersByTimeAsync(60_250);
    await failure;
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
  });

  it("abandons quietly when Stop ends the compaction", async () => {
    vi.useFakeTimers();
    const h = compactHarness();
    const done = h.run();
    await vi.advanceTimersByTimeAsync(250);
    h.cancel();
    h.update({ messages: [prompt, output, compaction("completed")] });
    await vi.advanceTimersByTimeAsync(250);
    await expect(done).resolves.toBeUndefined();
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
  });

  it("wakes and resumes a cloud chat before compacting it", async () => {
    vi.useFakeTimers();
    const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const h = compactHarness({ cwd: folder, sessionId: null });
    h.chats.set(source.id, { ...source, folder });
    h.sessions.ensureSession.mockImplementation(async () => { h.update({ sessionId: "native" }); });
    const done = h.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sessions.prepareForSend).toHaveBeenCalledWith(source.id, { id: expect.any(String) });
    expect(h.sessions.ensureSession).toHaveBeenCalledWith(source.id, "codex", expect.objectContaining({ cwd: folder }));
    expect(h.compactContext).toHaveBeenCalledOnce();
    h.update({ messages: [prompt, output, compaction("completed")] });
    await vi.advanceTimersByTimeAsync(250);
    await done;
    expect(h.sessions.recoverCloudPrompt).toHaveBeenCalledWith(source.id, prompt.id);
    expect(h.sessions.sendPrompt).toHaveBeenCalledOnce();
  });
});

describe("a note of Auto-fix about a failed check", () => {
  const note: AgentTextMessage = {
    id: "note", kind: "text", role: "user", text: "Check failed: test on #42", createdAt: 3,
    localNote: { chatId: source.id, title: "Fix race", agentId: "codex", link: "zeros://chat/source", event: "check", cardTitle: "test on #42" },
  };
  const joined = { ...note, steeredTurnId: prompt.id };
  const retry = (h: ReturnType<typeof harness>, of: AgentTextMessage, extra: object = {}) =>
    retryAgentTurn({ chatId: source.id, prompt: of, events: [output], newChat: false, ...extra }, h.dependencies);

  it.each([["Retry", {}], ["Resume", { resumeAs: { id: "resume-1-note" } }], ["Retry in new chat", { newChat: true }]])("is never sent by %s, which asks Auto-fix instead", async (_name, extra) => {
    const h = harness({ messages: [prompt, output, note] });
    await retry(h, note, extra);
    expect(h.dependencies.askAutoFix).toHaveBeenCalledExactlyOnceWith(source.id);
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
    expect(h.dependencies.publishChat).not.toHaveBeenCalled();
  });

  it.each([["Retry", {}], ["Resume", { resumeAs: { id: "resume-1-note" } }]])("is asked for by %s also when another chat's note joined its turn", async (_name, extra) => {
    const h = harness({ messages: [prompt, output, note, { ...joinedNote, id: "joined", steeredTurnId: note.id }] });
    await retry(h, note, extra);
    expect(h.dependencies.askAutoFix).toHaveBeenCalledExactlyOnceWith(source.id);
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
  });

  it("isn't asked for while the chat works, or once the person wrote again", async () => {
    const h = harness({ messages: [note] });
    h.sessions.getCloseActivity.mockReturnValue({ running: true, queuedCount: 0 });
    await retry(h, note);
    h.sessions.getCloseActivity.mockReturnValue({ running: false, queuedCount: 0 });
    h.advance();
    await retry(h, note);
    expect(h.dependencies.askAutoFix).not.toHaveBeenCalled();
    expect(h.sessions.sendPrompt).not.toHaveBeenCalled();
  });

  it("says in the usual words when the engine can't be asked, and can be tried again", async () => {
    const h = harness({ messages: [note] });
    h.dependencies.askAutoFix.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(retry(h, note)).rejects.toThrow("Could not retry. Please try again.");
    await retry(h, note);
    expect(h.dependencies.askAutoFix).toHaveBeenCalledTimes(2);
  });

  it("that joined a turn leaves that turn's own message the one to send again", async () => {
    const h = harness({ messages: [prompt, output, joined] });
    await retry(h, prompt);
    expect(h.sessions.sendPrompt).toHaveBeenCalledOnce();
    expect(String((h.sessions.sendPrompt.mock.calls[0] as unknown[])[1])).toContain(prompt.retryText);
    expect(h.dependencies.askAutoFix).not.toHaveBeenCalled();
  });
});
