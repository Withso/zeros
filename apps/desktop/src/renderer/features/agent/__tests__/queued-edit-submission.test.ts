import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { isSubmittedComposerDocument } from "../composer-submission";
import { replaceAutomaticDesignFrameAttachments } from "../refresh-prompt-attachments";

// Exercise the actual handlers with a failing transport, without mounting the
// provider/session tree. The save result and its Send now caller are one contract.
const source = readFileSync(
  new URL("../agent-chat.tsx", import.meta.url),
  "utf8",
);
const ast = ts.createSourceFile(
  "agent-chat.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const handlers = new Map<string, string>();
function visit(node: ts.Node): void {
  if (
    ts.isVariableDeclaration(node) &&
    ["saveQueuedEdit", "sendNowQueued", "deleteQueued"].includes(node.name.getText(ast))
  ) {
    handlers.set(node.name.getText(ast), `const ${node.getText(ast)};`);
  }
  ts.forEachChild(node, visit);
}
visit(ast);
const code = ts.transpileModule([...handlers.values()].join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function fixture() {
  const draft = {
    json: { type: "doc", content: [{ type: "text", text: "edited instructions" }] },
    displayText: "edited instructions",
    attachments: [{ delivery: "reference" }],
    segments: [],
  };
  const environment = {
    editingQueuedRef: { current: "queued-1" as string | null },
    optionsBlockSend: false,
    composerStreaming: false,
    followUpPolicy: undefined,
    queueSelectedRef: { current: "queued-1" },
    queueSaveInFlightRef: { current: false },
    queueEditGenerationRef: { current: 0 },
    queuedMessages: [{ id: "queued-1" }, { id: "queued-2" }] as Array<{
      id: string;
      queuedDelivery?: "sending" | "unconfirmed";
    }>,
    serializeComposerState: () => structuredClone(draft),
    composerAttachmentsReading: vi.fn().mockReturnValue(false),
    waitForComposerAttachmentReads: vi.fn().mockResolvedValue(undefined),
    isSubmittedComposerDocument,
    browserPickerSelection: null,
    expandMentionsInText: (text: string) => text,
    encodeComposerAttachments: vi
      .fn()
      .mockResolvedValue({
        blocks: [],
        bubbleAttachments: [],
        bubbleAttachmentById: new Map(),
        skipped: [],
      }),
    reportSkippedAttachments: vi.fn(),
    toMessageSegments: () => [],
    exitQueuedEdit: vi.fn(),
    session: {
      editQueued: vi.fn(),
      steerQueued: vi.fn().mockResolvedValue(true),
      removeQueued: vi.fn(),
      releaseQueue: vi.fn(),
    },
    setQueueSelectedId: vi.fn(),
    toast: { error: vi.fn(), warning: vi.fn() },
    cloudComputerV2: false,
    isCloudWorkspace: () => false,
    chatThread: undefined,
    designFrameContext: { capture: vi.fn().mockReturnValue(null) },
    resetFrameDismissal: vi.fn(),
    capabilitiesBridge: {},
    prepareDesignFrameAttachments: vi.fn().mockResolvedValue([]),
    replaceAutomaticDesignFrameAttachments,
    parkedRowTurnId: (id: string) => id.startsWith("parked:") ? id.slice("parked:".length) : null,
    parkedSendingId: null,
    drainParkedTurns: vi.fn(async () => {}),
    dockQueue: [{ id: "parked:a" }, { id: "parked:b" }, { id: "queued-1" }],
    chatId: "chat",
    dispatch: vi.fn(),
  };
  const bind = new Function(
    "environment",
    `const { ${Object.keys(environment).join(", ")} } = environment;\n${code}\nreturn { saveQueuedEdit, sendNowQueued, deleteQueued };`,
  );
  const actions = bind(environment) as {
    saveQueuedEdit: () => Promise<boolean>;
    sendNowQueued: (id: string) => Promise<void>;
    deleteQueued: (id: string) => void;
  };
  return { ...environment, ...actions, draft };
}

describe("parked rows", () => {
  it("routes Send now to the parked rows in order and Delete to only that row, never to the session queue", async () => {
    const f = fixture();
    f.queueSelectedRef.current = "parked:b";
    await f.sendNowQueued("parked:b");
    expect(f.drainParkedTurns).toHaveBeenCalledOnce();
    expect(f.session.steerQueued).not.toHaveBeenCalled();
    f.deleteQueued("parked:b");
    expect(f.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "CLEAR_PARKED_TURN", chatId: "chat", id: "b" });
    expect(f.session.removeQueued).not.toHaveBeenCalled();
    expect(f.setQueueSelectedId).toHaveBeenCalledWith("queued-1");
  });
});

describe("saving a queued edit before Send now", () => {
  it("keeps an empty queued edit unsendable even with a selected frame", async () => {
    const f = fixture();
    f.draft.displayText = " ";
    f.draft.attachments.length = 0;
    f.designFrameContext.capture.mockReturnValue({ frame: "phone.html" });
    expect(await f.saveQueuedEdit()).toBe(false);
    expect(f.session.editQueued).not.toHaveBeenCalled();
    expect(f.prepareDesignFrameAttachments).not.toHaveBeenCalled();
  });
  it("waits for a dropped attachment to enter the edited document before sending", async () => {
    const f = fixture();
    let finish!: () => void;
    f.composerAttachmentsReading.mockReturnValue(true);
    f.waitForComposerAttachmentReads.mockImplementation(() => new Promise<void>(resolve => {
      finish = () => {
        f.draft.attachments.push({ delivery: "reference" });
        f.composerAttachmentsReading.mockReturnValue(false);
        resolve();
      };
    }));
    const sent = f.sendNowQueued("queued-1");
    expect(f.waitForComposerAttachmentReads).toHaveBeenCalledOnce();
    expect(f.session.steerQueued).not.toHaveBeenCalled();
    finish();
    await sent;
    expect(f.encodeComposerAttachments).toHaveBeenCalledWith(f.draft.attachments);
    expect(f.session.steerQueued).toHaveBeenCalledWith("queued-1", undefined);
  });
  it.each(["sending", "unconfirmed"] as const)(
    "keeps a %s command owned when keyboard Remove bypasses its disabled button",
    (queuedDelivery) => {
      const f = fixture();
      f.queuedMessages[0].queuedDelivery = queuedDelivery;
      f.deleteQueued("queued-1");
      expect(f.session.removeQueued).not.toHaveBeenCalled();
      expect(f.exitQueuedEdit).not.toHaveBeenCalled();
      expect(f.setQueueSelectedId).not.toHaveBeenCalled();
    },
  );

  it("does not repeat a pending command through keyboard Send now", async () => {
    const f = fixture();
    f.queuedMessages[0].queuedDelivery = "sending";
    await f.sendNowQueued("queued-1");
    expect(f.session.editQueued).not.toHaveBeenCalled();
    expect(f.session.steerQueued).not.toHaveBeenCalled();
    expect(f.session.releaseQueue).not.toHaveBeenCalled();
    expect(f.toast.error).not.toHaveBeenCalled();
  });

  it("removes the edited message before releasing an idle queue", () => {
    const f = fixture();
    const pending = new Set(["queued-1", "queued-2"]);
    const dispatched: string[] = [];
    f.session.removeQueued.mockImplementation(id => pending.delete(id));
    f.exitQueuedEdit.mockImplementation(() => {
      const next = pending.values().next().value;
      if (next) dispatched.push(next);
    });
    f.deleteQueued("queued-1");
    expect(dispatched).toEqual(["queued-2"]);
    expect(f.session.removeQueued).toHaveBeenCalledExactlyOnceWith("queued-1");
  });

  it("keeps the queue held until Send now has selected the saved edit", async () => {
    const f = fixture();
    const dispatched: string[] = [];
    let selected = "earlier message";
    f.session.releaseQueue.mockImplementation(() => { dispatched.push(selected); });
    f.exitQueuedEdit.mockImplementation((releaseQueue = true) => {
      if (releaseQueue) f.session.releaseQueue();
    });
    f.session.steerQueued.mockImplementation(async id => { selected = id; return true; });
    await f.sendNowQueued("queued-1");
    expect(dispatched).toEqual(["queued-1"]);
    expect(f.session.releaseQueue).toHaveBeenCalledOnce();
  });

  it("releases the edit hold before awaiting native delivery", async () => {
    const f = fixture();
    let deliver!: (value: boolean) => void;
    f.session.steerQueued.mockImplementation(() => new Promise(resolve => { deliver = resolve; }));
    const pending = f.sendNowQueued("queued-1");
    await vi.waitFor(() => expect(f.session.steerQueued).toHaveBeenCalledOnce());
    expect(f.session.releaseQueue).toHaveBeenCalledOnce();
    // A later edit can acquire its own hold while this receipt is pending.
    deliver(true);
    await pending;
    expect(f.session.releaseQueue).toHaveBeenCalledOnce();
  });

  it.each(["typing", "attachment replacement", "switch", "cancel", "cancel and reopen"])(
    "preserves the current editor when %s occurs during attachment preparation",
    async (change) => {
      const f = fixture();
      let finish!: (value: unknown) => void;
      f.encodeComposerAttachments.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
      const pending = f.sendNowQueued("queued-1");
      if (change === "typing" || change === "attachment replacement") {
        f.draft.json.content = [{ type: "text", text: change }];
      } else {
        f.queueEditGenerationRef.current++;
        f.editingQueuedRef.current = change === "switch" ? "queued-2" : change === "cancel" ? null : "queued-1";
      }
      finish({ blocks: [], bubbleAttachments: [], bubbleAttachmentById: new Map(), skipped: [] });
      await pending;
      expect(f.session.editQueued).not.toHaveBeenCalled();
      expect(f.session.steerQueued).not.toHaveBeenCalled();
      expect(f.exitQueuedEdit).not.toHaveBeenCalled();
      expect(f.queueSaveInFlightRef.current).toBe(false);
    },
  );

  it("keeps the draft and does not dispatch stale instructions after an upload failure", async () => {
    const f = fixture();
    f.encodeComposerAttachments.mockRejectedValue(new Error("disk full"));
    await f.sendNowQueued("queued-1");
    expect(f.toast.error).toHaveBeenCalledWith("Queued message wasn't saved", {
      description: "disk full",
    });
    expect(f.session.editQueued).not.toHaveBeenCalled();
    expect(f.session.steerQueued).not.toHaveBeenCalled();
    expect(f.exitQueuedEdit).not.toHaveBeenCalled();
    expect(f.setQueueSelectedId).not.toHaveBeenCalled();
    expect(f.queueSaveInFlightRef.current).toBe(false);
  });

  it("does not dispatch while another save owns the edited entry", async () => {
    const f = fixture();
    f.queueSaveInFlightRef.current = true;
    await f.sendNowQueued("queued-1");
    expect(f.session.steerQueued).not.toHaveBeenCalled();
  });

  it("keeps an invalid attachment edit unsent instead of dispatching the old entry", async () => {
    const f = fixture();
    f.encodeComposerAttachments.mockResolvedValue({
      blocks: [],
      bubbleAttachments: [],
      bubbleAttachmentById: new Map(),
      skipped: [{ name: "archive.zip", reason: "unsupported" }],
    });
    await f.sendNowQueued("queued-1");
    expect(f.session.editQueued).not.toHaveBeenCalled();
    expect(f.session.steerQueued).not.toHaveBeenCalled();
    expect(f.exitQueuedEdit).not.toHaveBeenCalled();
    expect(f.queueSaveInFlightRef.current).toBe(false);
  });

  it("does not dispatch the original entry when the edited draft is empty", async () => {
    const f = fixture();
    f.draft.displayText = "";
    f.draft.attachments = [];
    await f.sendNowQueued("queued-1");
    expect(f.session.steerQueued).not.toHaveBeenCalled();
  });

  it("saves the edited instructions before dispatching and restores the composer", async () => {
    const f = fixture();
    await f.sendNowQueued("queued-1");
    expect(f.session.editQueued).toHaveBeenCalledWith(
      "queued-1",
      expect.objectContaining({ text: "edited instructions" }),
    );
    expect(f.session.editQueued.mock.invocationCallOrder[0]).toBeLessThan(
      f.session.steerQueued.mock.invocationCallOrder[0],
    );
    expect(f.exitQueuedEdit).toHaveBeenCalledOnce();
    expect(f.session.steerQueued).toHaveBeenCalledWith("queued-1", undefined);
  });

  it("captures the latest canvas selection when saving a queued edit", async () => {
    const f = fixture();
    const selected = { workspaceId: "ws", directoryId: "design", frame: "welcome.html", intent: "design" };
    f.designFrameContext.capture.mockReturnValue(selected);
    await f.saveQueuedEdit();
    expect(f.prepareDesignFrameAttachments).toHaveBeenCalledWith(f.capabilitiesBridge, selected);
    expect(f.session.editQueued).toHaveBeenCalledOnce();
  });

  it("prepares a current selection for an unedited queued Send now", async () => {
    const f = fixture();
    f.editingQueuedRef.current = null;
    const selected = { workspaceId: "ws", directoryId: "design", frame: "welcome.html", intent: "design" };
    f.designFrameContext.capture.mockReturnValue(selected);
    await f.sendNowQueued("queued-1");
    const prepare = f.session.steerQueued.mock.calls[0][1];
    expect(f.resetFrameDismissal).toHaveBeenCalledOnce();
    await prepare({});
    expect(f.prepareDesignFrameAttachments).toHaveBeenCalledWith(f.capabilitiesBridge, selected);
  });
});
