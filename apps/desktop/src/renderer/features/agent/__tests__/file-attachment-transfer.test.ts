import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ATTACHMENT_CHUNK_BYTES } from "@zeros/protocol/attachment-policy";
const write = vi.hoisted(() => vi.fn());
const nativeSource = vi.hoisted(() => vi.fn(async () => null as string | null));
const computer = vi.hoisted(() => ({ bridge: null as object | null }));
vi.mock("../../../platform/bridge/remote-host-bridge", async (original) => ({ ...await original<object>(), activeRemoteHostBridge: () => computer.bridge }));
vi.mock("../agent-history-client", () => ({ writeContextAttachment: write, createContextAttachmentWriter: () => write }));
vi.mock("../../../platform/runtime", async (original) => ({ ...await original<object>(), prepareNativeAttachmentFile: nativeSource }));
import { toast } from "../../../shared/ui/primitives/elements";
import {
  ensureFileAttachment,
  getFileAttachmentProgress,
  subscribeFileAttachmentProgress,
  resetFileAttachmentTransfersForTests,
} from "../file-attachment-transfer";
import { filesToAttachments } from "../composer-editor/attachment-io";
import type { ComposerAttachment } from "../composer-attachments";
import { attachmentOwner } from "../attachment-owner";

const final = {
  absolutePath: "/repo/.context/local/attachments/att-1/events.jsonl",
  relativePath: ".context/local/attachments/att-1/events.jsonl",
  mimeType: "application/jsonl",
  bytes: 3,
};
const attachment = (
  over: Partial<ComposerAttachment> = {},
): ComposerAttachment => ({
  id: "att-1",
  name: "events.jsonl",
  kind: "file",
  mimeType: "application/jsonl",
  size: 3,
  data: "",
  delivery: "reference",
  sourceFile: new Blob(["abc"]),
  validation: { ok: true },
  ...over,
});
beforeEach(() => {
  nativeSource.mockReset().mockResolvedValue(null);
  resetFileAttachmentTransfersForTests();
  write
    .mockReset()
    .mockImplementation(async (args) =>
      args.uploadId && args.base64 === "" && !args.abort
        ? { ...final, bytes: 0, pending: true }
        : final,
    );
});

describe("file imports", () => {
  it("stages metadata without reading entire files, including at the limit", async () => {
    const file = {
      name: "events.jsonl",
      type: "application/jsonl",
      size: 500_000_000,
      text: vi.fn(() => {
        throw new Error("whole file read");
      }),
      arrayBuffer: vi.fn(() => {
        throw new Error("whole file read");
      }),
    } as unknown as File;
    const [a] = await filesToAttachments([file], {
      agentName: null,
      agentSupportsImage: false,
      modelId: "unknown",
    });
    expect(a).toMatchObject({
      name: file.name,
      delivery: "reference",
      size: file.size,
      data: "",
      validation: { ok: true },
    });
    expect(file.text).not.toHaveBeenCalled();
    expect(file.arrayBuffer).not.toHaveBeenCalled();
  });

  it("rejects unsupported files before reading bytes and retains their explanation", async () => {
    const file = {
      name: "installer.apk",
      type: "",
      size: 5,
      text: vi.fn(),
    } as unknown as File;
    const [a] = await filesToAttachments([file], {
      agentName: null,
      agentSupportsImage: false,
      modelId: null,
    });
    expect(a.validation.ok).toBe(false);
    expect(a.sourceFile).toBeUndefined();
    expect(file.text).not.toHaveBeenCalled();
  });
});

describe("reference attachment staging", () => {
  it("copies native files without reading or encoding renderer bytes", async () => {
    nativeSource.mockResolvedValue("native-source-id");
    const source = new Blob(["abc"]);
    const read = vi.spyOn(source, "arrayBuffer");
    const a = attachment({ sourceFile: source });
    await ensureFileAttachment("/repo", a);
    expect(read).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ nativeSourceId: "native-source-id", base64: "" }));
    expect(a.absolutePath).toBe(final.absolutePath);
  });

  it("isolates out-of-order workspace results and publishes the path before readiness", async () => {
    const pending = new Map<string, (value: typeof final) => void>();
    write.mockImplementation(
      (args) => new Promise((resolve) => pending.set(args.cwd, resolve)),
    );
    const a = attachment({ sourceFile: undefined });
    const b = attachment({ sourceFile: undefined });
    let readyPath: string | undefined;
    const unsubscribe = subscribeFileAttachmentProgress("/a", a.id, () => {
      if (getFileAttachmentProgress("/a", a.id)?.phase === "ready")
        readyPath = a.diskPath;
    });
    const first = ensureFileAttachment("/a", a);
    const second = ensureFileAttachment("/b", b);
    await vi.waitFor(() => expect(pending.size).toBe(2));
    pending.get("/b")!({
      ...final,
      absolutePath: "/b/file",
      relativePath: ".context/shared/attachments/att-1/events.jsonl",
    });
    await second;
    expect(getFileAttachmentProgress("/a", a.id)?.phase).toBe("saving");
    expect(a.diskPath).toBeUndefined();
    pending.get("/a")!(final);
    await first;
    expect(readyPath).toBe(final.relativePath);
    expect(b.diskPath).toContain("/shared/");
    unsubscribe();
  });

  it("shares an in-flight upload for the exact workspace and attachment", async () => {
    let finish!: (value: typeof final) => void;
    write.mockImplementation((args) =>
      args.base64 === ""
        ? Promise.resolve({ ...final, pending: true, bytes: 0 })
        : new Promise((resolve) => {
            finish = resolve;
          }),
    );
    const a = attachment();
    const first = ensureFileAttachment("/repo", a);
    const second = ensureFileAttachment("/repo", a);
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    finish(final);
    expect(await first).toEqual(final);
    expect(await second).toEqual(final);
    expect(a.diskPath).toBe(final.relativePath);
  });

  it("never sends more than one bounded chunk and waits for completion", async () => {
    const size = ATTACHMENT_CHUNK_BYTES * 2 + 3;
    const a = attachment({
      size,
      sourceFile: new Blob([new Uint8Array(size)]),
    });
    write.mockImplementation(async (args) => ({
      ...final,
      bytes: Math.min(
        args.offset + (args.base64 ? ATTACHMENT_CHUNK_BYTES : 0),
        size,
      ),
      ...(!args.base64 || args.offset + ATTACHMENT_CHUNK_BYTES < size
        ? { pending: true }
        : {}),
    }));
    await ensureFileAttachment("/repo", a);
    expect(write.mock.calls.map(([args]) => args.offset)).toEqual([
      0,
      0,
      ATTACHMENT_CHUNK_BYTES,
      ATTACHMENT_CHUNK_BYTES * 2,
    ]);
    expect(
      write.mock.calls.every(
        ([args]) =>
          Buffer.from(args.base64, "base64").length <= ATTACHMENT_CHUNK_BYTES,
      ),
    ).toBe(true);
  });

  it("resolves a restored draft from its stable id without fetching file bytes", async () => {
    const diskPath = ".context/shared/attachments/att-1/events.jsonl";
    await ensureFileAttachment("/repo", attachment({ sourceFile: undefined, diskPath }));
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({
        resolve: true,
        base64: "",
        attachmentId: "att-1",
        diskPath,
      }),
    );
  });

  it("does not share resolution between conflicting saved paths with the same record id", async () => {
    write.mockImplementation(async args => ({ ...final, relativePath: args.diskPath, absolutePath: `/repo/${args.diskPath}` }));
    const local = attachment({ sourceFile: undefined, diskPath: ".context/local/attachments/att-1/events.jsonl" });
    const shared = attachment({ sourceFile: undefined, diskPath: ".context/shared/attachments/att-1/events.jsonl" });
    const paths = [local.diskPath, shared.diskPath];
    const resolved = await Promise.all([ensureFileAttachment("/repo", local), ensureFileAttachment("/repo", shared)]);
    expect(resolved.map(result => result.relativePath)).toEqual(paths);
  });

  it("isolates workspace uploads and aborts failures so a retry can start fresh", async () => {
    const a = attachment();
    write.mockRejectedValueOnce(new Error("disk full"));
    await expect(ensureFileAttachment("/repo", a)).rejects.toThrow(/disk full/);
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ abort: true }),
    );
    await ensureFileAttachment("/other", a);
    expect(write).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: "/other", offset: 0 }),
    );
  });

  it("retains the source after a mid-upload disconnect and retries all bytes with a new upload id", async () => {
    const bytes = new Uint8Array(ATTACHMENT_CHUNK_BYTES + 11).fill(7);
    const a = attachment({ size: bytes.length, sourceFile: new Blob([bytes]) });
    let attempt = 0;
    write.mockImplementation(async (args) => {
      if (args.resolve) throw new Error("The saved attachment is not available");
      if (args.abort || (attempt === 1 && args.offset > 0)) {
        throw new Error("WebSocket connection closed");
      }
      if (!args.base64) {
        attempt += 1;
        return { ...final, bytes: 0, pending: true };
      }
      const received = args.offset + Buffer.from(args.base64, "base64").length;
      return {
        ...final,
        bytes: received,
        ...(received < bytes.length ? { pending: true } : {}),
      };
    });

    await expect(ensureFileAttachment("/repo", a)).rejects.toThrow(
      "WebSocket connection closed",
    );
    expect(getFileAttachmentProgress("/repo", a.id)?.phase).toBe("error");
    const recoveryId = a.sourceRecoveryId;
    expect(recoveryId).toEqual(expect.any(String));
    expect(a.diskPath).toBeUndefined();
    expect(write).toHaveBeenLastCalledWith(
      expect.objectContaining({ abort: true }),
    );

    await ensureFileAttachment("/repo", a);
    const requests = write.mock.calls.map(([args]) => args);
    const starts = requests.filter((args) => !args.abort && !args.resolve && !args.base64);
    expect(starts).toHaveLength(2);
    expect(starts[1].uploadId).not.toBe(starts[0].uploadId);
    const chunks = requests.filter(
      (args) => args.uploadId === starts[1].uploadId && args.base64,
    );
    expect(chunks.map((args) => args.offset)).toEqual([0, ATTACHMENT_CHUNK_BYTES]);
    expect(Buffer.concat(chunks.map((args) => Buffer.from(args.base64, "base64"))))
      .toEqual(Buffer.from(bytes));
    expect(requests.every((args) => args.attachmentId === a.id)).toBe(true);
    expect(a.sourceRecoveryId).toBeUndefined();
    expect(a.sourceFile).toBeUndefined();
    expect(a.diskPath).toBe(final.relativePath);
    expect(getFileAttachmentProgress("/repo", a.id)?.phase).toBe("ready");
  });

  it("resolves a lost final acknowledgement before retrying the file bytes", async () => {
    const a = attachment();
    let saved = false;
    write.mockImplementation(async args => {
      if (args.resolve && saved) return { ...final, skipped: true };
      if (args.abort) return { ...final, bytes: 0, pending: true };
      if (!args.base64) return { ...final, bytes: 0, pending: true };
      saved = true;
      throw new Error("Connection lost after publication");
    });
    await expect(ensureFileAttachment("/repo", a)).rejects.toThrow(/Connection lost/);
    expect(a.sourceFile).toBeDefined();
    expect(await ensureFileAttachment("/repo", a)).toMatchObject({ skipped: true });
    expect(write.mock.calls.filter(([args]) => args.base64)).toHaveLength(1);
    expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ resolve: true }));
  });

  it("keeps a queued destination's source when another destination completes the same attachment", async () => {
    const releases = new Map<string, () => void>();
    write.mockImplementation(async args => {
      if (args.cwd.startsWith("/busy")) await new Promise<void>(resolve => { releases.set(args.cwd, resolve); });
      else if (args.resolve) throw new Error("The saved attachment is not available");
      if (args.nativeSourceId) throw new Error("The original source is unavailable");
      if (!args.resolve && !args.base64) return { ...final, bytes: 0, pending: true };
      return { ...final, absolutePath: `${args.cwd}/${final.relativePath}` };
    });
    const first = ensureFileAttachment("/busy-a", attachment({ sourceFile: undefined }));
    const second = ensureFileAttachment("/busy-b", attachment({ sourceFile: undefined }));
    const shared = attachment();
    const savedA = ensureFileAttachment("/a", shared);
    const between = ensureFileAttachment("/busy-between", attachment({ sourceFile: undefined }));
    const savedB = ensureFileAttachment("/b", shared);
    // Attach a rejection handler immediately so a regression isn't an unhandled
    // rejection while the two deliberate queue blockers are still retiring.
    const outcomeB = savedB.then(value => ({ value }), error => ({ error }));
    releases.get("/busy-a")!(); await first; await savedA;
    await vi.waitFor(() => expect(releases.has("/busy-between")).toBe(true));
    releases.get("/busy-b")!(); await second;
    const outcome = await outcomeB;
    releases.get("/busy-between")!(); await between;
    expect(outcome).toMatchObject({ value: { absolutePath: `/b/${final.relativePath}` } });
  });
});

describe("a file for another computer", () => {
  const cwd = "remote://33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444", [hostId, workspaceId] = cwd.slice(9).split("/");

  it("is handed to main once, and shows how far main is with it from then on", async () => {
    let arrive = () => {};
    let show: (standing: object) => void = () => {};
    const send = vi.fn(async (_target: object, _file: object, _bytes: Blob, shown: typeof show) => { show = shown; await new Promise<void>(resolve => { arrive = resolve; }); }), at = { standing: {}, boxed: true };
    computer.bridge = { attachments: { send, standing: () => at.standing }, queues: { drafts: { names: () => at.boxed } } };
    const [picked] = await filesToAttachments([new File(["abc"], "plan (1).png", { type: "image/png" })], { agentName: null, agentSupportsImage: undefined, modelId: null, computer: true });
    const id = picked!.contextAttachmentId!, sent = ensureFileAttachment(cwd, picked!);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    // Send waits for the one that main still takes.
    const again = ensureFileAttachment(cwd, picked!);
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect(getFileAttachmentProgress(cwd, id)).toMatchObject({ phase: "saving", percent: 0 });
    // Main brings it there already.
    at.standing = { percent: 40 };
    arrive();
    await Promise.all([sent, again]);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ hostId, workspaceId }), { attachmentId: id, name: "plan (1).png", mimeType: "image/png", size: 3 }, picked!.sourceFile, expect.any(Function), undefined);
    const progress = () => getFileAttachmentProgress(cwd, id);
    expect(progress()).toMatchObject({ phase: "saving", percent: 40, diskPath: `.context/attachments/${id}/plan_1_.png` });
    show({});
    expect(progress()).toMatchObject({ phase: "ready" });
    // Once for the box that holds it. Beside a message that waits, its card says so.
    const said = vi.spyOn(toast, "error").mockImplementation(() => "");
    onTestFinished(() => said.mockRestore());
    show({ problem: "No room" });
    at.boxed = false;
    show({ problem: "No room" });
    expect([progress(), said.mock.calls]).toMatchObject([{ phase: "error", error: "No room" }, [["“plan (1).png” isn’t attached", { description: "No room" }]]]);
    expect(picked).toMatchObject({ diskPath: `.context/attachments/${id}/plan_1_.png`, owner: attachmentOwner(cwd) });
    expect([picked!.sourceRecoveryId, write.mock.calls, nativeSource.mock.calls]).toEqual([undefined, [], []]);
  });

  it("is refused by its size before anything is sent, and shows why it didn't arrive", async () => {
    const large = Object.defineProperty(new File(["abc"], "film.mov", { type: "video/quicktime" }), "size", { value: 100_000_001 });
    const [film] = await filesToAttachments([large], { agentName: null, agentSupportsImage: undefined, modelId: null, computer: true });
    expect(film!.validation).toEqual({ ok: false, reason: "File exceeds the 100 MB limit for another computer" });
    const lost = attachment({ contextAttachmentId: "66666666-6666-4666-8666-000000000001" });
    computer.bridge = { attachments: { send: vi.fn(async () => { throw new Error("No answer"); }) } };
    await expect(ensureFileAttachment(cwd, lost)).rejects.toThrow("No answer");
    expect(getFileAttachmentProgress(cwd, lost.contextAttachmentId!)).toMatchObject({ phase: "error", error: "No answer" });
    computer.bridge = null;
    await expect(ensureFileAttachment(cwd, lost)).rejects.toThrow("Connect to that computer first.");
  });
});
