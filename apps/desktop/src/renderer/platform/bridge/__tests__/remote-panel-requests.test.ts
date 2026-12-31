import { PendingPanelChange, panelFailure } from "../remote-unavailable";
import { runSessionId, isRunSessionId } from "../../workspace-run-identity";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { parseRemoteWorkspaceKey, remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { remoteTranscriptPrefix } from "@zeros/protocol/remote-agents";
import { REMOTE_BASE_OPERATIONS } from "@zeros/protocol/remote-operation-catalog";
import type { WorkspaceScope } from "@zeros/protocol/workspace-client";
import { RuntimeClient } from "../ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "../workspace-runtime-client";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../remote-host-bridge";
import {
  bridgeFileRead, bridgeFileTree, bridgeFileWrite, bridgeGitPush, bridgeGitPull, bridgeGitChangeCounts, bridgeGitChangeLineCounts, bridgeGitDiff, bridgeGitHasChanges, bridgeGitLog, bridgeGitStatus,
  bridgeIgnoredEntries, bridgeMessageSearch, bridgeMessageWindowOlder, bridgeMessageWindowSnapshot, bridgeTurnsList, bridgeWorkspaceFileListing, bridgeWorkspaceGet, workspaceOp,
} from "../workspace-bridge";
import { bridgePtyTerminals } from "../pty-bridge";
import { setActiveBridge } from "../active-bridge";
import { readWorkspaceFile, readWorkspaceImageThumbnail, writeWorkspaceFile } from "../../files";
import { listIgnoredEntries, listWorkspaceFiles } from "../../git";
import { onRemoteRouterChange, setRemoteRouter } from "../remote-router";
import { loadWorkspaceFileListing, loadWorkspaceFiles, peekWorkspaceFileListing, primeWorkspaceFiles } from "../../../shell/workspace-files-cache";
import { diff, readFile, remoteWorkspaceRow, status as gitStatus } from "../remote-panel-requests";
import type { gitDiff, StatusResult, Workspace } from "../../git";
import type { ReadFileResult } from "../../files";
import { filePillPath } from "../../../shell/workbench/file-pill-navigation";
import { gated } from "./main-gate";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROFILE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DEVICE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const WS = "22222222-2222-4222-8222-222222222222";
const CHAT = "44444444-4444-4444-8444-444444444444";
const TERMINAL = "66666666-6666-4666-8666-666666666666";
const TURN = (n: number) => `55555555-5555-4555-8555-${String(n).padStart(12, "0")}`;
const target = { hostId: HOST, workspaceId: WS };
const key = remoteWorkspaceKey(target);
const chatKey = remoteScopedId(target, CHAT);
const row = { workspaceId: WS, branch: "zeros/fix", title: "Fix it", status: "ready", repository: { repositoryId: "web", name: "web" } };
const digest = "d".repeat(64);

const scope = (change: Partial<Extract<WorkspaceScope, { placement: "remote" }>> = {}): WorkspaceScope => ({
  placement: "remote", accountId: "acct_1", owner: "personal", ownerId: "acct_1", projectId: "web", repositoryId: "web", workspaceId: WS, chatId: WS,
  hostId: HOST, profileId: PROFILE, deviceId: DEVICE, grantEpoch: 1, pairingId: "alias", bindingGeneration: 3, accessRevision: "grant-1", ...change,
});
const view = (change: Partial<RemoteHostView> = {}): RemoteHostView => ({
  hostId: HOST, name: "studio", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: true, state: null,
  grant: { repositories: { web: ["read"] } }, pairing: "a".repeat(32), ...change,
});

type Answer = { ok: boolean; reason?: string; result?: unknown };
type Read = (operation: string, params: Record<string, unknown>) => Answer | Promise<Answer>;

/** `revisions`: what a host with a list of its operations says of each; null for one from before the list. */
function setup(read: Read, open = vi.fn(async (): Promise<Answer> => ({ ok: true, result: { scope: scope(), workspace: row } })), revisions: Record<string, number> | null = null) {
  const reads = vi.fn(async (_host: string, operation: string, _destination: unknown, params: Record<string, unknown>) => read(operation, params));
  const catalog = vi.fn(async (): Promise<Answer> => revisions ? ok({ operations: [...new Set([...REMOTE_BASE_OPERATIONS, ...Object.keys(revisions)])].map(operation =>
    ({ operation, revision: revisions[operation] ?? 1, state: "available" })) }) : { ok: false, reason: "not-available" });
  const refused = vi.fn(async () => ({ ok: false, reason: "not-available" }));
  const commands = {
    list: vi.fn(async () => ({ enabled: true, hosts: [view()] })), open, connect: refused,
    read: reads, operations: catalog, operate: refused, answer: refused, pending: refused,
    resync: refused, uncertain: async () => ok({ sends: [], pairing: view().pairing, unreadable: 0 }), checkStatus: refused, retry: refused, dismiss: refused,
  } as unknown as RemoteHostCommands;
  const chatStarted = vi.fn(), chatFinished = vi.fn();
  const bridge = new RemoteHostBridge({ commands: gated(commands), active: () => true, now: () => 1_000, chatStarted, chatFinished });
  bridge.apply({ kind: "hosts", enabled: true, hosts: [view()] });
  setRemoteRouter(bridge);

  const nativeInvoke = vi.fn();
  vi.stubGlobal("window", { __ZEROS_NATIVE__: { invoke: nativeInvoke, on: () => () => {} } });
  const local = [vi.spyOn(RuntimeClient.prototype, "request"), vi.spyOn(RuntimeClient.prototype, "requestConnected"), vi.spyOn(RuntimeClient.prototype, "send")];
  const openPeer = vi.fn(async () => { throw new Error("cloud"); }) as unknown as () => Promise<CloudPeer>;
  runtime = new WorkspaceRuntimeClient({ open: openPeer, workspaces: () => [] });
  elsewhere = () => [nativeInvoke, ...local, openPeer as never];
  return { bridge, reads, open, catalog, runtime, commands, chatStarted, chatFinished };
}
let runtime: WorkspaceRuntimeClient;
let elsewhere: () => ReturnType<typeof vi.fn>[];

beforeEach(() => { elsewhere = () => []; });
afterEach(() => {
  // Whatever a panel asked, this computer and the cloud were never asked instead.
  for (const call of elsewhere()) expect(call).not.toHaveBeenCalled();
  setActiveBridge(null);
  setRemoteRouter(null);
  runtime?.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const ok = (result: unknown): Answer => ({ ok: true, result });

it("answers in the shapes the panels already read", () => {
  // The electron program also compiles the translation, so it can't import these types itself.
  expectTypeOf<ReturnType<typeof remoteWorkspaceRow>>().toExtend<Workspace>();
  expectTypeOf<Awaited<ReturnType<typeof readFile>>>().toExtend<ReadFileResult>();
  expectTypeOf<Awaited<ReturnType<typeof gitStatus>>>().toExtend<StatusResult>();
  expectTypeOf<Awaited<ReturnType<typeof diff>>>().toExtend<Awaited<ReturnType<typeof gitDiff>>>();
});

describe("Files", () => {
  it.each([20_000, 20_001])("preserves whether a listing of %i files was cut", async count => {
    const files = Array.from({ length: count }, (_, i) => `src/${i}.ts`);
    setup((_, { offset, limit }) => {
      const end = Number(offset) + Number(limit);
      return ok({ paths: files.slice(Number(offset), end), truncated: end < count });
    });
    const listing = await bridgeWorkspaceFileListing(runtime, key);
    expect(listing.files).toHaveLength(20_000);
    expect(!!listing.truncated).toBe(count > 20_000);
  });

  it("lists every tracked file, page by page, and no ignored ones", async () => {
    const files = Array.from({ length: 450 }, (_, n) => `src/${String(n).padStart(3, "0")}.ts`);
    const { reads } = setup((operation, { offset = 0, limit = 200 }) => {
      expect(operation).toBe("checkout.list");
      const start = offset as number, end = start + (limit as number);
      return ok({ paths: files.slice(start, end), truncated: end < files.length });
    });
    expect(await bridgeWorkspaceFileListing(runtime, key)).toEqual({ files });
    expect(await bridgeFileTree(runtime, key, 210)).toEqual(files.slice(0, 210));
    expect(await bridgeIgnoredEntries(runtime, key)).toEqual([]);
    for (const [host, , destination] of reads.mock.calls) expect([host, destination]).toEqual([HOST, { kind: "workspace", ...target }]);
  });

  describe("made since the last commit", () => {
    const made = (names: string[], { tracked = ["a.ts", "staged.ts"], may = true } = {}): Read => (operation, { offset = 0, limit = 200, includeUntracked }) => {
      const from = offset as number, to = from + (limit as number);
      if (operation === "checkout.list") return ok({ paths: tracked.slice(from, to), truncated: to < tracked.length });
      expect([operation, includeUntracked]).toEqual(["git.status", true]);
      const extra = may ? names : [], changed = [{ path: "staged.ts", index: "A", worktree: " " }];
      return ok({ indexFingerprint: digest, files: changed.slice(from, to), truncated: to < 1 + extra.length, ...(may && { untracked: extra.slice(Math.max(0, from - 1), Math.max(0, to - 1)) }) });
    };
    const NAMES = { "git.status": 3 };
    const files = async (limit?: number) => (await bridgeWorkspaceFileListing(runtime, key, limit)).files;

    it("omits working tree deletions until restored, keeping moved destinations and Changes", async () => {
      const old = 'session "ä".ts';
      const paths = [old, "gone.ts", "added.ts", "conflict.ts"];
      let missing = true;
      setup(operation => operation === "checkout.list" ? ok({ paths, truncated: false }) : ok({
        indexFingerprint: digest, truncated: false, untracked: ["new.ts", "recreated.ts"],
        files: [
          { path: old, index: " ", worktree: "D" },
          ...(missing ? [{ path: "gone.ts", index: " ", worktree: "D" }] : []),
          { path: "added.ts", index: "A", worktree: "D" },
          { path: "conflict.ts", index: "U", worktree: "D" },
          { path: "recreated.ts", index: "D", worktree: " " },
        ],
      }), undefined, NAMES);
      expect(await files()).toEqual(["conflict.ts", "new.ts", "recreated.ts"]);
      expect((await bridgeGitStatus(runtime, key, { includeTracking: false })).unstaged)
        .toContainEqual({ path: "gone.ts", status: "deleted" });
      missing = false;
      expect(await bridgeFileTree(runtime, key)).toEqual(["gone.ts", "conflict.ts", "new.ts", "recreated.ts"]);
    });

    it("lists them with the others, wherever a page ends", async () => {
      const many = Array.from({ length: 450 }, (_, n) => `new/${String(n).padStart(3, "0")}.ts`);
      for (const names of [["hello.txt"], many]) {
        setup(made(names), undefined, NAMES);
        expect(await bridgeWorkspaceFileListing(runtime, key)).toEqual({ files: ["a.ts", "staged.ts", ...names] });
        expect(await files(3)).toEqual(["a.ts", "staged.ts", names[0]]);
        expect(await files(2)).toEqual(["a.ts", "staged.ts"]);
        runtime.dispose();
        setRemoteRouter(null);
      }
    });

    it("lists none where the host may not name them, and never asks an older one", async () => {
      setup(made(["hello.txt"], { may: false }), undefined, NAMES);
      expect(await files()).toEqual(["a.ts", "staged.ts"]);
      runtime.dispose();
      setRemoteRouter(null);
      const { reads } = setup(made(["hello.txt"]), undefined, { "git.status": 2 });
      expect(await files()).toEqual(["a.ts", "staged.ts"]);
      expect(reads.mock.calls.map(call => call[1])).toEqual(["checkout.list"]);
    });

    it("still lists the others while an agent makes so many that the list never stands still", async () => {
      let now = 0;
      const { reads } = setup((operation, params) => {
        const answer = made(Array.from({ length: 450 }, (_, n) => `out/${now}-${n}.ts`))(operation, params) as { ok: true; result: object };
        return operation === "git.status" ? ok({ ...answer.result, indexFingerprint: String(now++).padStart(64, "0") }) : answer;
      }, undefined, NAMES);
      expect(await files()).toEqual(["a.ts", "staged.ts"]);
      expect(reads.mock.calls.filter(call => call[1] === "git.status").length).toBeGreaterThan(3);
    });

    it("still lists the others when there are too many of them, but never without access", async () => {
      setup(made(Array.from({ length: 20_000 }, (_, n) => `build/${n}.o`)), undefined, NAMES);
      expect(await bridgeWorkspaceFileListing(runtime, key)).toEqual({ files: ["a.ts", "staged.ts"], truncated: true });
      runtime.dispose();
      setRemoteRouter(null);
      setup((operation, params) => operation === "git.status" ? { ok: false, reason: "revoked" } : made([])(operation, params), undefined, NAMES);
      await expect(files()).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "revoked" });
    });
  });

  it("opens a file the chat names inside the checkout, and none outside it", () => {
    setup(() => ({ ok: false, reason: "failed" }));
    setActiveBridge(runtime);
    for (const [path, opens] of [["hello.txt", "hello.txt"], ["./src/a.ts", "src/a.ts"], ["~/notes.md", null], ["/home/me/web/hello.txt", null], ["../x.ts", null], [`${key}/a.ts`, null]] as const)
      expect(filePillPath(key, path)).toBe(opens);
    expect(filePillPath("remote://not-a-host", "hello.txt")).toBeNull();
  });

  describe("a file that came with a message", () => {
    const ID = "77777777-7777-4777-8777-777777777777", at = (name: string) => `.context/attachments/${ID}/${name}`, TAKES = { "chats.attachment": 1, "chats.attach": 1 };
    /** A computer that has one file, and gives it out piece by piece. */
    const having = (bytes: Buffer, change = (piece: object, _offset: number): object => piece): Read => (operation, { attachmentId, offset, maxBytes }) => {
      expect([operation, attachmentId]).toEqual(["chats.attachment", ID]);
      const from = offset as number;
      return ok(change({ attachmentId, digest, size: bytes.length, offset, encoding: "base64", base64: bytes.subarray(from, from + (maxBytes as number)).toString("base64") }, from));
    };

    it("is read whole, however many pieces that takes, and shown as what it is", async () => {
      const picture = Buffer.from(Uint8Array.from({ length: 2_500_001 }, (_, n) => n * 7 % 256)), { reads } = setup(having(picture), undefined, TAKES);
      const shown = await bridgeFileRead(runtime, key, at("plan.png")) as { kind: string; bytes: number; dataUrl: string };
      expect([shown.kind, shown.bytes]).toEqual(["image", picture.length]);
      expect(Buffer.from(shown.dataUrl.replace("data:image/png;base64,", ""), "base64").equals(picture)).toBe(true);
      expect(reads.mock.calls.map(call => call[3].offset)).toEqual([0, 1_048_575, 2_097_150]);
    });

    it("is text where it is text, and too large before the rest of it is asked for", async () => {
      setup(having(Buffer.from("# Notes")), undefined, TAKES);
      expect(await bridgeFileRead(runtime, key, at("notes.md"))).toMatchObject({ kind: "text", content: "# Notes" });
      for (const [name, size] of [["log.txt", 2 * 1024 * 1024 + 1], ["film.mov", 25_000_001]] as const) {
        runtime.dispose();
        setRemoteRouter(null);
        const { reads } = setup(having(Buffer.from("start"), piece => ({ ...piece, size })), undefined, TAKES);
        expect(await bridgeFileRead(runtime, key, at(name))).toEqual({ kind: "too-large", path: at(name), bytes: size });
        expect(reads).toHaveBeenCalledOnce();
      }
    });

    it("isn't put together from two files, and can be gone", async () => {
      setup(having(Buffer.alloc(1_100_000), (piece, offset) => offset ? { ...piece, digest: "e".repeat(64) } : piece), undefined, TAKES);
      expect(await bridgeFileRead(runtime, key, at("plan.png"))).toMatchObject({ kind: "error" });
      runtime.dispose();
      setRemoteRouter(null);
      setup(() => ({ ok: false, reason: "failed" }), undefined, TAKES);
      expect(await bridgeFileRead(runtime, key, at("plan.png"))).toMatchObject({ kind: "error" });
      runtime.dispose();
      setRemoteRouter(null);
      setup(() => ({ ok: false, reason: "revoked" }), undefined, TAKES);
      await expect(bridgeFileRead(runtime, key, at("plan.png"))).rejects.toMatchObject({ reason: "revoked" });
    });

    it("isn't read back from where this window just sent it, unless it is gone here", async () => {
      const { bridge, reads } = setup(having(Buffer.from("there")), undefined, TAKES), own = vi.spyOn(bridge.attachments, "source");
      own.mockReturnValue(new Blob(["here"]));
      expect(await bridgeFileRead(runtime, key, at("notes.md"))).toMatchObject({ kind: "text", content: "here" });
      expect([own.mock.calls, reads.mock.calls]).toEqual([[[ID]], []]);
      own.mockReturnValue(new Blob([new Uint8Array(2 * 1024 * 1024 + 1)]));
      expect(await bridgeFileRead(runtime, key, at("log.txt"))).toMatchObject({ kind: "too-large", bytes: 2 * 1024 * 1024 + 1 });
      expect(reads).not.toHaveBeenCalled();
      own.mockReturnValue(Object.assign(new Blob(["here"]), { arrayBuffer: async () => { throw new Error("moved"); } }));
      expect(await bridgeFileRead(runtime, key, at("notes.md"))).toMatchObject({ kind: "text", content: "there" });
    });

    it("is read from this Mac while it waits here, however large it is", async () => {
      const { commands, reads } = setup(having(Buffer.from("there")), undefined, TAKES), bytes = Buffer.from("line\n".repeat(300_000));
      commands.files = vi.fn(async (_place, action) => action.do === "read" && action.attachmentId === ID
        ? ok({ base64: bytes.subarray(action.offset, action.offset + action.maxBytes).toString("base64"), size: bytes.length }) : { ok: false, reason: "unavailable" });
      expect(await bridgeFileRead(runtime, key, at("notes.md"))).toMatchObject({ kind: "text", content: bytes.toString() });
      expect(vi.mocked(commands.files).mock.calls.map(([place, action]) => [place, "offset" in action && action.offset])).toEqual([[target, 0], [target, 1_048_575]]);
      commands.files = async () => ok({ base64: "eA==", size: 25_000_001 });
      expect(await bridgeFileRead(runtime, key, at("film.mov"))).toMatchObject({ kind: "too-large", bytes: 25_000_001 });
      expect(reads).not.toHaveBeenCalled();
      commands.files = async () => ({ ok: false, reason: "storage-locked" });
      expect(await bridgeFileRead(runtime, key, at("notes.md"))).toMatchObject({ kind: "text", content: "there" });
    });

    it("is handed to main for the folder that the box is in, whether or not its computer is there, and main says how far it is", async () => {
      const { bridge, commands, reads } = setup((_operation, params) => params.attachmentId === ID ? having(Buffer.from("x"))("chats.attachment", params) : { ok: false, reason: "failed" }, undefined, TAKES);
      const file = { attachmentId: ID, name: "notes.md", mimeType: "text/markdown", size: 5 }, at = parseRemoteWorkspaceKey(key)!, shown: object[] = [], hosts = (connected: boolean) =>
        bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected, grant: { repositories: { web: ["read", "run-agent"] } } })] });
      const files = commands.files = vi.fn(async () => ok({ here: false }));
      hosts(false);
      await bridge.attachments.send(at, file, new Blob(["notes"]), standing => { shown.push(standing); });
      expect(files.mock.calls).toEqual([{ do: "begin", file }, { do: "write", attachmentId: ID, base64: "bm90ZXM=" }, { do: "finish", attachmentId: ID }].map(action => [target, action]));
      for (const standing of [{ percent: 40 }, { problem: "attachments-full" }, {}]) bridge.apply({ kind: "file", ...at, attachmentId: ID, ...standing });
      expect(shown).toEqual([{ percent: 40 }, { problem: "This workspace already holds 1 GB of sent files. Start a new workspace to send more." }, {}]);
      // Without its bytes, as after the app's start, and not here: whether it is there, as soon as somebody can say.
      const [other, nowhere] = [{ ...file, attachmentId: TERMINAL }, { ...file, attachmentId: CHAT }], words: object[] = [];
      for (const each of [other, nowhere]) await expect(bridge.attachments.send(at, each, undefined, standing => { words.push(standing); })).rejects.toThrow("Connect to that computer first.");
      reads.mockImplementation(async (_host, _operation, _to, params) => params.attachmentId === TERMINAL ? having(Buffer.from("x"))("chats.attachment", { ...params, attachmentId: ID }) : { ok: false, reason: "failed" });
      hosts(true);
      await vi.waitFor(() => expect(words).toContainEqual({ problem: "This file isn’t on that computer. Attach it again." }));
      files.mockResolvedValue({ ok: false, reason: "files-full" } as never);
      await expect(bridge.attachments.send(at, { ...file, attachmentId: CHAT }, new Blob(["notes"]), () => {})).rejects.toThrow("1 GB of files already waits on this Mac.");
      // The feature ended: nothing it says counts.
      bridge.apply({ kind: "hosts", enabled: false, hosts: [] });
      bridge.apply({ kind: "file", ...at, attachmentId: ID, percent: 1 });
      expect(shown).toHaveLength(3);
    });

    it("is asked for as any other file where its computer knows none by id, or where it only lies in such a folder", async () => {
      const file = (_operation: string, { path }: Record<string, unknown>) => ok({ path, digest, encoding: "base64", base64: "eA==", offset: 0, size: 1 }), { reads } = setup(file);
      await bridgeFileRead(runtime, key, at("notes.md"));
      runtime.dispose();
      setRemoteRouter(null);
      const now = setup(file, undefined, TAKES);
      await bridgeFileRead(runtime, key, ".context/attachments/not-an-id/notes.md");
      expect([...reads.mock.calls, ...now.reads.mock.calls].map(call => call[1])).toEqual(["checkout.read", "checkout.read"]);
    });
  });

  it("opens text, images and other files, and says when one is too large", async () => {
    const contents: Record<string, Uint8Array> = {
      "a.ts": new TextEncoder().encode("const é = 1;\n"), "logo.png": Uint8Array.of(1, 2, 3), "blob.bin": Uint8Array.of(0, 1),
    };
    const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
    setup((operation, params) => {
      expect(operation).toBe("checkout.read");
      const path = params.path as string;
      if (path === "big.log") return params.offset === undefined ? { ok: false, reason: "failed" }
        : ok({ path, digest, encoding: "base64", base64: base64(Uint8Array.of(1)), offset: 0, size: 5_000_000 });
      return contents[path] ? ok({ path, digest, encoding: "base64", base64: base64(contents[path]) }) : { ok: false, reason: "failed" };
    });
    expect(await bridgeFileRead(runtime, key, "a.ts")).toEqual({ kind: "text", path: "a.ts", bytes: 14, content: "const é = 1;\n" });
    expect(await bridgeFileRead(runtime, key, "logo.png", true, true)).toEqual({ kind: "image", path: "logo.png", bytes: 3, dataUrl: "data:image/png;base64,AQID" });
    expect(await bridgeFileRead(runtime, key, "blob.bin")).toEqual({ kind: "binary", path: "blob.bin", bytes: 2 });
    expect(await bridgeFileRead(runtime, key, "big.log")).toEqual({ kind: "too-large", path: "big.log", bytes: 5_000_000 });
    expect(await bridgeFileRead(runtime, key, "gone.ts")).toMatchObject({ kind: "error", path: "gone.ts", bytes: 0 });
  });

  it("does not show lost access as a broken file", async () => {
    setup(() => ({ ok: false, reason: "revoked" }));
    await expect(bridgeFileRead(runtime, key, "a.ts")).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "revoked" });
  });
});

describe("Git", () => {
  const status = (files: { path: string; index: string; worktree: string }[], extra = {}) => ok({ indexFingerprint: digest, files, truncated: false, ...extra });

  it("sorts the host's status into staged, unstaged and conflicted files", async () => {
    const { reads } = setup(() => status([
      { path: "both.ts", index: "M", worktree: "M" }, { path: "new.ts", index: "A", worktree: " " }, { path: "gone.ts", index: " ", worktree: "D" },
      { path: "clash.ts", index: "U", worktree: "U" }, { path: "added-twice.ts", index: "A", worktree: "A" },
    ], { operation: { kind: "merge", target: "e".repeat(40) } }));
    expect(await bridgeGitStatus(runtime, key, { includeTracking: true })).toEqual({
      indexFingerprint: digest,
      staged: [{ path: "both.ts", status: "modified" }, { path: "new.ts", status: "added" }],
      unstaged: [{ path: "both.ts", status: "modified" }, { path: "gone.ts", status: "deleted" }],
      untracked: [], trackedOnly: true, conflicted: [{ path: "clash.ts", status: "conflicted" }, { path: "added-twice.ts", status: "conflicted" }], conflictState: "merge",
      ahead: null, behind: null,
    });
    expect(reads.mock.calls[0]![3]).toEqual({ includeOperation: true });
  });

  it("says how far the branch and GitHub are apart where the host does, and keeps the files when it can't", async () => {
    let target: Answer = ok({ base: "main", published: "zeros/fix", tracking: { ahead: 2, behind: 1 }, agentsPush: true });
    const answer: Read = operation => operation === "git.target" ? target : status([{ path: "a.ts", index: " ", worktree: "M" }]);
    const { reads } = setup(answer, undefined, { "git.target": 3 });
    expect(await bridgeGitStatus(runtime, key, { includeTracking: true })).toMatchObject({ unstaged: [{ path: "a.ts" }], ahead: 2, behind: 1 });
    expect(reads.mock.calls.find(call => call[1] === "git.target")![3]).toEqual({ published: true, tracking: true });
    target = { ok: false, reason: "failed" };
    expect(await bridgeGitStatus(runtime, key, { includeTracking: true })).toMatchObject({ unstaged: [{ path: "a.ts" }], ahead: null, behind: null });
    reads.mockClear();
    await bridgeGitStatus(runtime, key, { includeTracking: false });
    expect(reads.mock.calls.map(call => call[1])).toEqual(["git.status"]);
    runtime.dispose();
    setRemoteRouter(null);
    // One that names the branch but doesn't count is asked for no more than it knows.
    target = ok({ base: "main", published: "zeros/fix" });
    const older = setup(answer, undefined, { "git.target": 2 });
    expect(await bridgeGitStatus(runtime, key, { includeTracking: true })).toMatchObject({ ahead: null, behind: null });
    expect(older.reads.mock.calls.find(call => call[1] === "git.target")![3]).toEqual({ published: true });
  });

  it("never shows part of a long list as all of it", async () => {
    setup(operation => operation === "git.status" ? ok({ indexFingerprint: digest, files: [], truncated: true })
      : ok({ files: Array.from({ length: 200 }, (_, n) => ({ path: `${n}`, additions: 1, deletions: 0 })), patch: "", truncated: true }));
    await expect(bridgeGitStatus(runtime, key)).rejects.toMatchObject({ code: "REMOTE_TOO_LARGE" });
    await expect(bridgeGitDiff(runtime, { workspaceId: key, mode: "worktree-vs-head", rawPatch: true })).rejects.toMatchObject({ code: "REMOTE_TOO_LARGE" });
  });

  const patchA = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
  const patchB = "diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-diff --git a/x b/x\n+y\n";
  const files = [{ path: "a.ts", additions: 1, deletions: 1 }, { path: "b.ts", additions: 1, deletions: 1 }];

  it("shows uncommitted changes, whole or for one file", async () => {
    setup(() => ok({ files, patch: patchA + patchB, truncated: false }));
    expect(await bridgeGitDiff(runtime, { workspaceId: key, mode: "worktree-vs-head", rawPatch: true, summaryLimit: 100 }))
      .toEqual({ hunks: [], patch: patchA + patchB });
    expect(await bridgeGitDiff(runtime, { workspaceId: key, against: "HEAD", filePath: "b.ts", rawPatch: true })).toEqual({ hunks: [], patch: patchB });
    expect(await bridgeGitDiff(runtime, { workspaceId: key, mode: "worktree-vs-head", filePath: "same.ts" })).toEqual({ hunks: [], patch: "" });
  });

  it("lists the files of a change too large to show, and opens the ones that came whole", async () => {
    setup(() => ok({ files: [...files, { path: "c.png", additions: null, deletions: null }], patch: patchA + patchB.slice(0, 60), truncated: true }));
    expect(await bridgeGitDiff(runtime, { workspaceId: key, mode: "worktree-vs-head", rawPatch: true })).toEqual({ hunks: [], summary: true, files: [
      { path: "a.ts", status: "modified", additions: 1, deletions: 1, binary: false },
      { path: "b.ts", status: "modified", additions: 1, deletions: 1, binary: false },
      { path: "c.png", status: "modified", additions: 0, deletions: 0, binary: true },
    ] });
    expect(await bridgeGitDiff(runtime, { workspaceId: key, mode: "worktree-vs-head", filePath: "a.ts" })).toEqual({ hunks: [], patch: patchA });
    await expect(bridgeGitDiff(runtime, { workspaceId: key, mode: "worktree-vs-head", filePath: "b.ts" })).rejects.toMatchObject({ code: "REMOTE_TOO_LARGE" });
  });

  describe("on a host that answers for one file and pages its status", () => {
    const REVISIONS = { "git.diff": 2, "git.status": 2 };
    const LIMIT = 256 * 1024;
    type Changed = { path: string; index: string; worktree: string; patch?: string };
    /** As the host serves it: 200 files and 256 KB at most, for the whole checkout or for one file. */
    const host = (changed: () => Changed[], fingerprint = () => digest): Read => (operation, { path, offset = 0, limit = 200 }) => {
      const at = offset as number, files = changed();
      if (operation === "git.status") return ok({
        indexFingerprint: fingerprint(), files: files.slice(at, at + (limit as number)).map(({ patch: _, ...file }) => file), truncated: at + (limit as number) < files.length,
      });
      expect(operation).toBe("git.diff");
      const asked = files.filter(file => path === undefined || file.path === path);
      const patch = asked.map(patchOf).join("");
      return ok({ files: asked.slice(0, 200).map(file => ({ path: file.path, additions: 1, deletions: 1 })), patch: patch.slice(0, LIMIT), truncated: asked.length > 200 || patch.length > LIMIT });
    };
    const patchOf = ({ path, patch }: Changed) => `diff --git a/${path} b/${path}\n${patch ?? "@@ -1 +1 @@\n-old\n+new\n"}`;
    const many = (count: number): Changed[] => Array.from({ length: count }, (_, n) => ({ path: `src/${String(n).padStart(4, "0")}.ts`, index: " ", worktree: "M" }));
    const summary = async () => (await bridgeGitDiff(runtime, { workspaceId: key, mode: "worktree-vs-head", rawPatch: true })).files!;
    const patch = async (filePath: string) => (await bridgeGitDiff(runtime, { workspaceId: key, mode: "worktree-vs-head", filePath, rawPatch: true })).patch;

    it("opens a one-line change beside a large lock file, and says only the lock file is too large", async () => {
      const changed = [{ path: "package-lock.json", index: " ", worktree: "M", patch: "+x\n".repeat(LIMIT) }, { path: "src/app.ts", index: " ", worktree: "M" }];
      const { reads } = setup(host(() => changed), undefined, REVISIONS);
      expect((await summary()).map(file => file.path)).toEqual(["package-lock.json", "src/app.ts"]);
      reads.mockClear();
      expect(await patch("src/app.ts")).toBe(patchOf(changed[1]!));
      expect(reads.mock.calls.map(call => [call[1], call[3]])).toEqual([["git.diff", { path: "src/app.ts" }]]);
      await expect(patch("package-lock.json")).rejects.toMatchObject({ code: "REMOTE_TOO_LARGE" });
      expect(await patch("src/same.ts")).toBe("");
    });

    it("reaches every one of 201 files, and of 1,500", async () => {
      for (const count of [201, 1_500]) {
        const changed = many(count);
        setup(host(() => changed), undefined, REVISIONS);
        const { unstaged } = await bridgeGitStatus(runtime, key);
        expect(unstaged.map(file => file.path)).toEqual(changed.map(file => file.path));
        const files = await summary();
        expect(files.map(file => file.path)).toEqual(changed.map(file => file.path));
        // The host counted lines in the first 200 only.
        expect(files.map(file => file.lineCountsKnown !== false)).toEqual(changed.map((_, n) => n < 200));
        expect(await patch(changed.at(-1)!.path)).toBe(patchOf(changed.at(-1)!));
        runtime.dispose();
        setRemoteRouter(null);
      }
    });

    describe("and names what Git doesn't track", () => {
      /** Counts both lists as one, tracked first. */
      const listed = (changed: () => Changed[], names: () => string[], allowed = true): Read => (operation, { includeUntracked, offset = 0, limit = 200 }) => {
        expect(operation).toBe("git.status");
        const tracked = changed(), from = offset as number, to = from + (limit as number), shown = !!includeUntracked && allowed;
        const untracked = shown ? names() : [];
        return ok({
          indexFingerprint: digest, files: tracked.slice(from, to), ...(shown && { untracked: untracked.slice(Math.max(0, from - tracked.length), Math.max(0, to - tracked.length)) }),
          truncated: to < tracked.length + untracked.length,
        });
      };
      const names = (count: number) => Array.from({ length: count }, (_, n) => `new/${String(n).padStart(4, "0")}.ts`);

      it("reaches all of them, wherever a page ends", async () => {
        for (const [tracked, untracked] of [[0, 3], [0, 450], [199, 2], [200, 1], [201, 900], [450, 0]] as const) {
          const { reads } = setup(listed(() => many(tracked), () => names(untracked)), undefined, { ...REVISIONS, "git.status": 3 });
          const status = await bridgeGitStatus(runtime, key);
          expect(status.unstaged.map(file => file.path)).toEqual(many(tracked).map(file => file.path));
          expect(status.untracked).toEqual(names(untracked));
          expect(status).not.toHaveProperty("trackedOnly");
          expect(status).toMatchObject({ indexFingerprint: digest });
          expect(reads.mock.calls.every(call => (call[3] as { includeUntracked?: boolean }).includeUntracked === true)).toBe(true);
          runtime.dispose();
          setRemoteRouter(null);
        }
      });

      it("shows 20,000 and refuses one more, also in the last pages it asks for together", async () => {
        for (const [tracked, untracked] of [[0, 20_000], [19_000, 1_001], [20_001, 0]] as const) {
          setup(listed(() => many(tracked), () => names(untracked)), undefined, { ...REVISIONS, "git.status": 3 });
          const status = bridgeGitStatus(runtime, key);
          if (tracked + untracked > 20_000) await expect(status).rejects.toMatchObject({ code: "REMOTE_TOO_LARGE" });
          else expect((await status).untracked).toHaveLength(untracked);
          runtime.dispose();
          setRemoteRouter(null);
        }
      });

      it("starts again when one is gone between two pages", async () => {
        let left = names(450), asked = 0;
        const { reads } = setup(listed(() => many(10), () => left), undefined, { ...REVISIONS, "git.status": 3 });
        const answer = reads.getMockImplementation()!;
        reads.mockImplementation(async (...call) => {
          const result = await answer(...call);
          if ((asked += 1) === 1) left = left.slice(3);
          return result;
        });
        expect((await bridgeGitStatus(runtime, key)).untracked).toEqual(left);
      });

      it("shows only the asked paths, and none where the host may not name them", async () => {
        setup(listed(() => many(2), () => names(3)), undefined, { ...REVISIONS, "git.status": 3 });
        expect((await bridgeGitStatus(runtime, key, { paths: ["new/0001.ts"] })).untracked).toEqual(["new/0001.ts"]);
        runtime.dispose();
        setRemoteRouter(null);
        setup(listed(() => many(2), () => names(3), false), undefined, { ...REVISIONS, "git.status": 3 });
        expect(await bridgeGitStatus(runtime, key)).toMatchObject({ untracked: [], trackedOnly: true, unstaged: [{}, {}] });
      });

      it("never asks an older host for them", async () => {
        const { reads } = setup(host(() => many(2)), undefined, REVISIONS);
        await bridgeGitStatus(runtime, key);
        expect(reads.mock.calls.map(call => call[3])).toEqual([{ includeOperation: true, offset: 0, limit: 200 }]);
      });
    });

    it("starts the list again when it changed between two pages, and never shows one with a hole", async () => {
      let changed = many(450), asked = 0;
      const { reads } = setup(host(() => changed), undefined, REVISIONS);
      const answer = reads.getMockImplementation()!;
      reads.mockImplementation(async (...call) => {
        const result = await answer(...call);
        asked += 1;
        if (asked === 1) changed = changed.slice(3);
        return result;
      });
      expect((await bridgeGitStatus(runtime, key)).unstaged).toHaveLength(447);
      runtime.dispose();
      setRemoteRouter(null);

      let count = 0;
      setup(host(() => many(450), () => String(count++ % 10).repeat(64)), undefined, REVISIONS);
      await expect(bridgeGitStatus(runtime, key)).rejects.toMatchObject({ code: "REMOTE_REFUSED" });
    });

    it("leaves out a file added and deleted again, which has no change to show", async () => {
      const changed = [...many(201), { path: "z.ts", index: "A", worktree: "D" }];
      setup(host(() => changed), undefined, REVISIONS);
      expect((await summary()).map(file => file.path)).not.toContain("z.ts");
    });

    it("asks once what the host offers, and asks an older host only what it knows", async () => {
      for (const revisions of [null, {}]) {
        const { reads, catalog } = setup(host(() => many(201)), undefined, revisions as Record<string, number> | null);
        await expect(bridgeGitStatus(runtime, key)).rejects.toMatchObject({ code: "REMOTE_TOO_LARGE" });
        await expect(summary()).rejects.toMatchObject({ code: "REMOTE_TOO_LARGE" });
        await expect(patch("src/0001.ts")).rejects.toMatchObject({ code: "REMOTE_TOO_LARGE" });
        expect(reads.mock.calls.map(call => call[3])).toEqual([{ includeOperation: true }, {}, {}]);
        expect(catalog).toHaveBeenCalledOnce();
        runtime.dispose();
        setRemoteRouter(null);
      }
    });

    it("opens nothing when what the host offers can't be read, and asks again on the next request", async () => {
      const { reads, catalog } = setup(host(() => many(1)), undefined, REVISIONS);
      catalog.mockResolvedValueOnce({ ok: false, reason: "no-answer" });
      await expect(bridgeGitStatus(runtime, key)).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "no-answer" });
      expect(reads).not.toHaveBeenCalled();
      expect((await bridgeGitStatus(runtime, key)).unstaged).toHaveLength(1);
    });
  });

  it("counts changes", async () => {
    setup(operation => ok(operation === "git.changeCounts" ? { all: 4, uncommitted: 2, staged: 1, unstaged: 1 }
      : operation === "git.hasChanges" ? { changed: true } : { additions: 9, deletions: 2 }));
    expect(await bridgeGitChangeCounts(runtime, key)).toEqual({ all: 4, uncommitted: 2, staged: 1, unstaged: 1 });
    expect(await bridgeGitChangeLineCounts(runtime, key)).toEqual({ additions: 9, deletions: 2 });
    expect(await bridgeGitHasChanges(runtime, key)).toBe(true);
  });

  it("counts committed work as changes too, also when it is too much to count", async () => {
    let all: Answer = ok({ all: 0, uncommitted: 0, staged: 0, unstaged: 0 });
    setup(operation => operation === "git.changeCounts" ? all : ok({ changed: false }));
    expect(await bridgeGitHasChanges(runtime, key)).toBe(false);
    all = ok({ all: 3, uncommitted: 0, staged: 0, unstaged: 0 });
    expect(await bridgeGitHasChanges(runtime, key)).toBe(true);
    all = { ok: false, reason: "failed" };
    expect(await bridgeGitHasChanges(runtime, key)).toBe(true);
    all = { ok: false, reason: "revoked" };
    await expect(bridgeGitHasChanges(runtime, key)).rejects.toMatchObject({ reason: "revoked" });
  });

  it("says what a host can't answer yet, without asking it or anything else", async () => {
    const { reads } = setup(() => { throw new Error("asked"); });
    for (const refused of [
      () => bridgeGitDiff(runtime, { workspaceId: key, mode: "worktree-vs-base", base: "main" }), () => bridgeGitDiff(runtime, { workspaceId: key }),
      () => bridgeGitDiff(runtime, { workspaceId: key, mode: "worktree-vs-head", ignoreWhitespace: true }),
      () => bridgeGitLog(runtime, { workspaceId: key, base: "main" }), () => bridgeTurnsList(runtime, key),
      () => runtime.request({ type: "WORKSPACE_REQUEST", op: "workspace.archive", params: { workspaceId: key } } as never),
      () => runtime.request({ type: "WORKSPACE_REQUEST", op: "constructor", params: { workspaceId: key } } as never),
      () => runtime.request({ type: "AGENT_PROMPT", chatId: chatKey, prompt: "hi" } as never),
    ]) await expect(refused()).rejects.toMatchObject({ code: "REMOTE_UNSUPPORTED" });
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("Chat", () => {
  const entry = (seq: number, turn: number, rest: object) => ({ seq, turnId: TURN(turn), recordedAt: seq * 10, ...rest });
  const history = [
    entry(1, 1, { kind: "user", text: "first" }), entry(2, 1, { kind: "text", text: "Hello" }), entry(3, 1, { kind: "done", stopReason: "end_turn" }),
    entry(4, 2, { kind: "user", text: "second" }),
    entry(5, 2, { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit a.ts", kind: "edit", status: "in_progress" } }),
    entry(6, 2, { kind: "update", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "diff", path: "a.ts", oldText: "a", newText: "b" }] } }),
    entry(7, 2, { kind: "update", update: { sessionUpdate: "agent_message_chunk", messageId: "m1", text: "Do" } }),
    entry(8, 2, { kind: "update", update: { sessionUpdate: "agent_message_chunk", messageId: "m1", text: "ne." } }),
    entry(9, 2, { kind: "done", stopReason: "end_turn" }),
  ];
  const prefix = remoteTranscriptPrefix(HOST, WS, 3, CHAT);
  /** The host's own paging, `size` entries at a time. */
  const paged = (size: number): Read => (operation, { before = Infinity, chatId }) => {
    expect(operation).toBe("messages.window");
    const older = history.filter(item => item.seq < (before as number));
    return ok({ chatId, entries: older.slice(-size), hasOlder: older.length > size });
  };

  it("shows a whole turn from its prompt, however the host pages it", async () => {
    setup(paged(2));
    const page = await bridgeMessageWindowSnapshot(runtime, chatKey, 2);
    expect(page.messages.map(({ msgId, kind, createdAt, payload }) => ({ msgId, kind, createdAt, ...pick(JSON.parse(payload)) }))).toEqual([
      { msgId: `${prefix}4`, kind: "text", createdAt: 40, id: `${prefix}4`, role: "user", text: "second", turnId: TURN(2) },
      { msgId: `${prefix}5`, kind: "tool", createdAt: 50, id: `${prefix}5`, status: "completed", turnId: `${prefix}4`,
        content: [{ type: "diff", path: "a.ts", oldText: "a", newText: "b" }], updatedAt: 60 },
      { msgId: `${prefix}7`, kind: "text", createdAt: 70, id: `${prefix}7`, role: "agent", text: "Done.", turnId: `${prefix}4`, updatedAt: 80 },
    ]);
    const older = await bridgeMessageWindowOlder(runtime, chatKey, 50, page.messages[0]!.msgId);
    expect(older.map(({ msgId, payload }) => [msgId, JSON.parse(payload).text])).toEqual([[`${prefix}1`, "first"], [`${prefix}2`, "Hello"]]);
    expect(await bridgeMessageWindowOlder(runtime, chatKey, 50, older[0]!.msgId)).toEqual([]);
  });

  it("refuses a cursor from another chat or an earlier binding of this workspace", async () => {
    const { reads } = setup(paged(50));
    for (const cursor of [`${remoteTranscriptPrefix(HOST, WS, 2, CHAT)}4`, "row-1", `${prefix}x`])
      await expect(bridgeMessageWindowOlder(runtime, chatKey, 50, cursor)).rejects.toMatchObject({ code: "REMOTE_REFUSED" });
    expect(reads).not.toHaveBeenCalled();
  });

  it("finds words in the workspace's chats", async () => {
    setup(() => ok({ workspaceId: WS, bindingGeneration: 3, incomplete: false, truncated: false, hits: [{ chatId: CHAT, seq: 4, recordedAt: 40, text: "second" }] }));
    const [hit] = await bridgeMessageSearch(runtime, "second", 20, key);
    expect(hit).toMatchObject({ chatId: chatKey, msgId: `${prefix}4`, createdAt: 40 });
    expect(JSON.parse(hit!.payload)).toMatchObject({ kind: "text", text: "second" });
  });
  function pick({ id, role, text, turnId, status, content, updatedAt }: Record<string, unknown>) {
    return JSON.parse(JSON.stringify({ id, role, text, turnId, status, content, updatedAt })) as object;
  }
});

describe("Terminal and workspace", () => {
  it("lists the host's terminals under this workspace", async () => {
    setup(operation => { expect(operation).toBe("PTY_LIST"); return ok({ terminals: [{ terminalId: TERMINAL }] }); });
    expect(await bridgePtyTerminals(runtime, key)).toEqual([{ sessionId: remoteScopedId(target, TERMINAL), workspaceId: key, cwd: key, createdAt: 0 }]);
  });

  it("describes the workspace without a path on this computer", async () => {
    setup(() => ok(row));
    expect(await bridgeWorkspaceGet(runtime, key)).toMatchObject({
      id: key, placement: "remote", path: key, repoRoot: key, title: "Fix it", branch: "zeros/fix", archivedAt: null,
    });
  });
});

describe("one connection to one workspace", () => {
  const counts = ok({ all: 0, uncommitted: 0, staged: 0, unstaged: 0 });

  it("opens the workspace once and asks for its scope again only after access changed", async () => {
    const { bridge, open } = setup(() => counts);
    await Promise.all([bridgeGitChangeCounts(runtime, key), bridgeGitChangeCounts(runtime, key)]);
    await bridgeGitChangeCounts(runtime, key);
    expect(open).toHaveBeenCalledExactlyOnceWith(HOST, WS);
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ grant: { repositories: { web: ["read", "edit"] } } })] });
    await bridgeGitChangeCounts(runtime, key);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("says why it could not open, and opens on the next request", async () => {
    const open = vi.fn(async (): Promise<Answer> => ({ ok: true, result: { scope: scope(), workspace: row } })).mockResolvedValueOnce({ ok: false, reason: "unknown-workspace" });
    const { reads } = setup(() => counts, open);
    await expect(bridgeGitChangeCounts(runtime, key)).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "unknown-workspace" });
    expect(reads).not.toHaveBeenCalled();
    expect(await bridgeGitChangeCounts(runtime, key)).toMatchObject({ all: 0 });
  });

  it("refuses a scope naming another workspace or host", async () => {
    for (const change of [{ workspaceId: HOST }, { hostId: WS }]) {
      const { reads } = setup(() => counts, vi.fn(async () => ok({ scope: scope(change), workspace: row })));
      await expect(bridgeGitChangeCounts(runtime, key)).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "invalid-response" });
      expect(reads).not.toHaveBeenCalled();
      runtime.dispose();
      setRemoteRouter(null);
    }
  });

  it("drops an answer that arrives after access to the host changed, and one refused host-side ends the connection", async () => {
    let release!: (answer: Answer) => void;
    const { bridge, open } = setup(() => new Promise<Answer>(resolve => { release = resolve; }));
    const pending = bridgeGitChangeCounts(runtime, key);
    await vi.waitFor(() => expect(release).toBeDefined());
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false })] });
    release(counts);
    await expect(pending).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "host-changed" });
    await expect(bridgeGitChangeCounts(runtime, key)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(open).toHaveBeenCalledOnce();
  });
});

describe("the app's own file calls", () => {
  it("shares the project and workspace listing from the first connected notification", async () => {
    const { bridge, reads } = setup(() => ok({ paths: ["favicon.png"], truncated: false }));
    setActiveBridge(runtime);
    const { repoRoot, path } = remoteWorkspaceRow(target, row);
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false })] });
    expect(bridge.fileListKey(repoRoot)).toBeUndefined();
    let iconFiles: Promise<string[]> | undefined;
    const stop = onRemoteRouterChange(() => {
      if (bridge.connected(repoRoot)) iconFiles = loadWorkspaceFiles(repoRoot);
    });
    try {
      bridge.apply({ kind: "hosts", enabled: true, hosts: [view()] });
    } finally {
      stop();
    }
    expect(await iconFiles).toEqual(["favicon.png"]);
    expect((await loadWorkspaceFileListing(path)).files).toBe(peekWorkspaceFileListing(repoRoot)?.files);
    expect(reads.mock.calls.filter(([, operation]) => operation === "checkout.list")).toHaveLength(1);
    primeWorkspaceFiles(path, ["new.ts"]);
    expect(peekWorkspaceFileListing(repoRoot)?.files).toEqual(["new.ts"]);
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ noAccess: true })] });
    expect(peekWorkspaceFileListing(repoRoot)).toBeNull();
  });

  it("read a remote folder from its host, and still refuse to write there or to leave the workspace", async () => {
    setup((operation, { path }) => operation === "checkout.list" ? ok({ paths: ["a.ts"], truncated: false })
      : ok({ path, digest, encoding: "base64", base64: Buffer.from("hi").toString("base64") }));
    setActiveBridge(runtime);
    expect(await readWorkspaceFile(key, "a.ts")).toMatchObject({ kind: "text", content: "hi" });
    expect(await readWorkspaceImageThumbnail(key, "a.png")).toMatchObject({ kind: "image" });
    expect(await listWorkspaceFiles(key)).toEqual(["a.ts"]);
    expect(await listIgnoredEntries(key)).toEqual([]);
    await expect(writeWorkspaceFile(key, "a.ts", "x")).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    await expect(readWorkspaceFile(key, chatKey)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    await expect(readWorkspaceFile("/Users/me/web", key)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
  });

  it("refuse a client that can't reach a paired host", async () => {
    setup(() => ok({}));
    const request = vi.fn();
    await expect(bridgeGitStatus({ request, supportsEngineCapability: () => false } as unknown as RuntimeClient, key)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(request).not.toHaveBeenCalled();
  });
});

describe("what the window is told", () => {
  const BOOT = "77777777-7777-4777-8777-777777777777", STREAM = "88888888-8888-4888-8888-888888888888";
  const order = (sequence: number) => ({ bootId: BOOT, sequence });
  const sync = { kind: "sync" as const, hostId: HOST, stream: STREAM, seq: 0, mode: "resynced" as const, requests: [], snapshot: {
    order: order(1), workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false,
  } };
  const event = (seq: number, body: object) => ({
    kind: "event" as const, hostId: HOST, stream: STREAM, seq, order: order(seq + 1), event: { workspaceId: WS, chatId: CHAT, turnId: TURN(1), ...body },
  });

  it("follows the host's connection, not the Local engine's, and gives each access its own key", () => {
    const { bridge } = setup(() => ok({}));
    const heard = vi.fn();
    const stop = runtime.onWorkspaceStatusChange(key, heard);
    expect(runtime.statusForWorkspace(key)).toBe("connected");
    const first = runtime.workspaceAccessKey(key);
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false })] });
    expect(runtime.statusForWorkspace(key)).toBe("disconnected");
    expect(heard).toHaveBeenCalledOnce();
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view()] });
    expect(runtime.statusForWorkspace(key)).toBe("connected");
    expect(new Set([first, runtime.workspaceAccessKey(key), runtime.workspaceAccessKey(remoteWorkspaceKey({ hostId: WS, workspaceId: WS }))]).size).toBe(3);
    stop();
    setRemoteRouter(null);
    expect(runtime.statusForWorkspace(key)).toBe("disconnected");
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it("passes a failed ending from another computer", () => {
    const { bridge, chatFinished } = setup(() => ok({}));
    bridge.apply(sync);
    bridge.apply(event(1, { kind: "done", stopReason: "failed" }));
    expect(chatFinished.mock.calls).toEqual([[chatKey, "failed"]]);
  });

  it("says once that a chat's agent ended its turn, and nothing after a Stop", () => {
    const { bridge, chatStarted, chatFinished } = setup(() => ok({}));
    bridge.apply(sync);
    bridge.apply(event(1, { kind: "text", text: "a" }));
    expect(chatStarted.mock.calls).toEqual([[chatKey]]);
    expect(chatFinished).not.toHaveBeenCalled();
    bridge.apply(event(2, { kind: "done", stopReason: "end_turn" }));
    expect(chatFinished.mock.calls).toEqual([[chatKey, "done"]]);
    bridge.apply(sync);
    bridge.apply(event(1, { kind: "text", text: "a" }));
    bridge.apply(event(2, { kind: "done", stopReason: "cancelled" }));
    expect(chatFinished).toHaveBeenCalledOnce();
  });

  it("rereads a chat at most once a second while its turn runs, and everything once it ends", () => {
    vi.useFakeTimers();
    const { bridge } = setup(() => ok({}));
    const told: unknown[] = [];
    runtime.on("DB_CHANGED", message => told.push(message));
    bridge.apply(sync);
    for (let n = 1; n <= 20; n += 1) bridge.apply(event(n, { kind: "text", text: "a" }));
    expect(told).toEqual([]);
    vi.advanceTimersByTime(1_000);
    const messages = { type: "DB_CHANGED", kinds: ["messages"], workspaceId: key, chatIds: [chatKey] };
    expect(told).toEqual([messages]);
    bridge.apply(event(21, { kind: "text", text: "b" }));
    bridge.apply(event(22, { kind: "done", stopReason: "end_turn" }));
    expect(told.slice(1)).toEqual([messages, { type: "DB_CHANGED", kinds: ["workspaces"], workspaceIds: [key] }]);
    vi.runAllTimers();
    expect(told).toHaveLength(3);
  });

  it.each(["hidden", "another workspace"])("refreshes dirty files once on return from %s", away => {
    vi.useFakeTimers();
    const { bridge } = setup(() => ok({}));
    const looks: string[] = [];
    runtime.on("DB_CHANGED", message => {
      const change = message as { kinds: string[]; workspaceIds: string[] };
      if (change.kinds[0] === "workspaces") looks.push(...change.workspaceIds);
    });
    bridge.apply(sync);
    const focus = (home: boolean) => bridge.apply({ kind: "focus", hostId: HOST, stream: STREAM,
      chats: !home && away === "hidden" ? [] : [{ workspaceId: home ? WS : TURN(2), chatId: CHAT }] });
    focus(true);
    focus(false);
    focus(true);
    expect(looks).toEqual([]);
    focus(false);
    bridge.apply(event(1, { kind: "deferred" }));
    bridge.apply(event(2, { kind: "done", stopReason: "end_turn" }));
    expect(looks).toEqual([]);
    focus(true);
    focus(false);
    focus(true);
    expect(looks).toEqual([key]);
    focus(false);
    bridge.apply(event(3, { kind: "deferred", turnId: TURN(3) }));
    focus(true);
    expect(looks).toEqual([key, key]);
    bridge.close();
  });

  it("checks files every fifteen seconds only while an unseen chat works beside the visible one", () => {
    vi.useFakeTimers();
    const { bridge } = setup(() => ok({}));
    const looks: string[] = [];
    runtime.on("DB_CHANGED", message => {
      const change = message as { kinds: string[]; workspaceIds: string[] };
      if (change.kinds[0] === "workspaces") looks.push(...change.workspaceIds);
    });
    bridge.apply(sync);
    const focus = (workspaceId?: string) => bridge.apply({ kind: "focus", hostId: HOST, stream: STREAM,
      chats: workspaceId ? [{ workspaceId, chatId: TURN(2) }] : [] });
    focus(WS);
    bridge.apply(event(1, { kind: "deferred" }));
    vi.advanceTimersByTime(30_000);
    expect(looks).toEqual([key, key]);
    focus();
    vi.advanceTimersByTime(30_000);
    focus(TURN(3));
    vi.advanceTimersByTime(30_000);
    expect(looks).toEqual([key, key]);
    focus(WS);
    bridge.apply(event(2, { kind: "done", stopReason: "end_turn" }));
    expect(looks).toEqual([key, key, key, key]);
    vi.advanceTimersByTime(30_000);
    expect(looks).toHaveLength(4);
    bridge.close();
  });

  it("looks at the files again while a turn runs, a second after a tool ended and at most every five", () => {
    vi.useFakeTimers();
    const { bridge } = setup(() => ok({}));
    const looks: number[] = [], began = Date.now();
    runtime.on("DB_CHANGED", message => { if ((message as { kinds: string[] }).kinds[0] === "workspaces") looks.push(Date.now() - began); });
    bridge.apply(sync);
    let seq = 0;
    const tool = (status: string, sessionUpdate = "tool_call_update") =>
      bridge.apply(event(++seq, { kind: "update", update: { sessionUpdate, toolCallId: "t1", ...(sessionUpdate === "tool_call" && { title: "Write" }), status } }));
    tool("in_progress", "tool_call");
    bridge.apply(event(++seq, { kind: "text", text: "a" }));
    vi.advanceTimersByTime(10_000);
    expect(looks).toEqual([]);
    for (let n = 0; n < 8; n += 1) {
      tool(n % 2 ? "failed" : "completed");
      vi.advanceTimersByTime(1_000);
    }
    expect(looks).toEqual([11_000, 16_000]);
    // The turn's end looks at once, and nothing is left to do after it.
    bridge.apply(event(++seq, { kind: "done", stopReason: "end_turn" }));
    vi.runAllTimers();
    expect(looks).toEqual([11_000, 16_000, 18_000]);
  });

  it("rereads what is open once the host is back", async () => {
    const { bridge } = setup(() => ok({ all: 0, uncommitted: 0, staged: 0, unstaged: 0 }));
    await bridgeGitChangeCounts(runtime, key);
    const told: unknown[] = [];
    runtime.on("DB_CHANGED", message => told.push(message));
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false })] });
    expect(told).toEqual([]);
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view()] });
    expect(told).toEqual([{ type: "DB_CHANGED", kinds: ["workspaces", "messages"], workspaceId: key, workspaceIds: [key] }]);
  });
});

describe("changes through a paired workspace", () => {
  const project = "acme/web", head = "a".repeat(40), sha = "b".repeat(40), branch = "zeros/" + WS;
  const access = { workspaceId: WS, accessRevision: "grant-1", github: project, sharing: null,
    may: { capabilities: ["read", "edit", "commit-local", "push-publish"], agents: true, share: false, terminal: "full", untrackedFiles: true } };
  const revisions = { "workspace.access": 2, "git.fetch": 2, "git.push": 2, "git.merge": 2, "git.discard": 1, "git.clean": 1, "git.diff": 2 };
  const read = (op: string) => op === "workspace.access" ? ok(access) : ok({ commits: [{ sha: head, subject: "A" }], truncated: false });
  it("keeps an unknown refusal code in diagnostics and out of the person's message", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(panelFailure("host-operation-failed").message).toBe("The other computer refused this action.");
      expect(warning).toHaveBeenCalledWith(expect.any(String), "host-operation-failed");
      panelFailure("raw details from a transport");
      expect(warning).not.toHaveBeenCalledWith(expect.anything(), "raw details from a transport");
    } finally { warning.mockRestore(); }
  });

  it("says what to do when the other computer has no Git name", () => {
    expect(panelFailure("git-identity-missing").message).toBe("Git has no name and email on that computer. Set them there, then try again.");
  });

  it("names the computer that has no space left, for a change and for a read", async () => {
    const said = "There is no space left on studio. Make some room there, then try again.", full = { ok: false, reason: "failed", operationId: "op-1", error: { code: "no-space", message: "There is no space left on this computer." } };
    expect([panelFailure("no-space", "studio").message, panelFailure("no-space").message]).toEqual([said, said.replace("studio", "that computer")]);
    const { commands, bridge } = setup(read, undefined, revisions);
    commands.operate = vi.fn(async (_host, op) => op === "git.fetch" ? ok({ project, branch, sha: null, state: "missing" }) : full);
    await expect(bridgeGitPush(runtime, { workspaceId: key })).rejects.toThrow(said);
    commands.read = vi.fn(async () => full);
    await expect(bridgeGitPush(runtime, { workspaceId: key })).rejects.toThrow(said);
    await expect(bridge.agents(HOST, { refresh: true })).rejects.toMatchObject({ reason: "no-space" });
  });

  it("fetches the current destination once after each reconnect before pushing", async () => {
    const { commands, bridge } = setup(read, undefined, revisions);
    const calls: string[] = [];
    let remote = sha;
    commands.operate = vi.fn(async (_host, op, _destination, input) => {
      calls.push(op);
      if (op === "git.fetch") return ok({ project, branch, sha: remote, state: "fetched" });
      if (input.expectedRemote !== remote) return ok({ project, branch, sha: remote, state: "conflict" });
      remote = head;
      return ok({ project, branch, sha: head, state: "published" });
    });
    const push = () => bridgeGitPush(runtime, { workspaceId: key });
    await push();
    await push();
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false })] });
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view()] });
    await push();
    expect(calls).toEqual(["git.fetch", "git.push", "git.push", "git.fetch", "git.push"]);
  });

  it("checks an unresolved Push before a reconnect can trigger even the preliminary fetch", async () => {
    const { commands } = setup(read, undefined, revisions);
    commands.uncertain = async () => ok({ pairing: view().pairing, unreadable: 0, sends: [{
      operation: "git.push", operationId: TURN(6), destination: { kind: "workspace", ...target }, status: "sent", sentAt: 1,
    }] });
    await expect(bridgeGitPush(runtime, { workspaceId: key })).rejects.toMatchObject({ operationId: TURN(6) });
    expect(commands.operate).not.toHaveBeenCalled();
  });

  it("does not push on a refused fetch", async () => {
    const { commands } = setup(read, undefined, revisions);
    commands.operate = vi.fn(async () => ({ ok: false, reason: "fetch-refused" }));
    await expect(bridgeGitPush(runtime, { workspaceId: key })).rejects.toThrow(/GitHub/);
    expect(commands.operate).toHaveBeenCalledExactlyOnceWith(HOST, "git.fetch", expect.anything(), { project });
  });

  it("checks a missing push reply by the host's operation id, never by repeating the push", async () => {
    const { commands } = setup(read, undefined, revisions);
    const send = vi.fn<RemoteHostCommands["operate"]>(async () => ({ ok: false, reason: "uncertain", operationId: TURN(1) }));
    commands.operate = async (_, op, dest, params) => op === "git.fetch" ? ok({ project, branch, sha: null, state: "missing" }) : send(_, op, dest, params);
    commands.checkStatus = vi.fn(async () => ok({ state: "succeeded", result: { project, branch, sha: head, state: "published" } }));
    expect(await bridgeGitPush(runtime, { workspaceId: key })).toMatchObject({ remoteRef: branch });
    expect(send).toHaveBeenCalledExactlyOnceWith(HOST, "git.push", { kind: "workspace", ...target }, { project, expectedHead: head, expectedRemote: null });
    expect(commands.checkStatus).toHaveBeenCalledExactlyOnceWith(HOST, TURN(1));
  });

  it.each([
    ["git.push", { project, expectedHead: head, expectedRemote: null }],
    ["git.discard", { paths: ["a.ts"], expectedDigests: [null], expectedIndexFingerprint: "f".repeat(64) }],
    ["git.clean", { paths: ["a.ts"], expectedDigests: ["d".repeat(64)], expectedIndexFingerprint: "f".repeat(64) }],
  ])("keeps %s unresolved until checked, without sending another change", async (operation, params) => {
    const { bridge, commands } = setup(read, undefined, revisions);
    const pending = { operation, operationId: TURN(1), destination: { kind: "workspace", ...target }, status: "accepted", sentAt: 1 };
    const sends: typeof pending[] = [];
    commands.uncertain = async () => ok({ sends, pairing: view().pairing, unreadable: 0 });
    commands.operate = vi.fn(async () => {
      sends.push(pending);
      return { ok: false, reason: "uncertain", operationId: pending.operationId };
    });
    commands.checkStatus = vi.fn(async () => ok({ state: "accepted" }));
    const panel = bridge.panelHost(key);
    await expect(panel.change(operation, params)).rejects.toMatchObject({ operationId: pending.operationId });
    const error = await panel.change(operation, params).catch(error => error);
    if (!(error instanceof PendingPanelChange)) throw error;
    expect(error.operationId).toBe(pending.operationId);
    commands.checkStatus = vi.fn(async () => ok({ state: "succeeded" }));
    expect(await error.check()).toBe("succeeded");
    expect(commands.checkStatus).toHaveBeenCalledExactlyOnceWith(HOST, pending.operationId);
    expect(commands.operate).toHaveBeenCalledOnce();
  });

  it("fetches the selected project and merges its commit into the original head", async () => {
    const { commands } = setup(read, undefined, revisions);
    commands.operate = vi.fn(async (_, op) => ok(op === "git.fetch" ? { project, branch, sha, state: "fetched" } : { state: "dirty", sha: head }));
    await expect(bridgeGitPull(runtime, { workspaceId: key })).rejects.toThrow(/Commit or discard/);
    expect(commands.operate).toHaveBeenLastCalledWith(HOST, "git.merge", { kind: "workspace", ...target },
      { mode: "merge", expectedHead: head, expectedTarget: sha });
  });

  it("retires a pending pull and its controls when access changes during the fetch", async () => {
    const { commands, bridge } = setup(read, undefined, revisions);
    const before = bridge.accessKey(key);
    commands.operate = vi.fn(async () => {
      bridge.apply({ kind: "access", hostId: HOST, changed: [WS], removed: [] });
      return ok({ project, branch, sha, state: "fetched" });
    });
    await expect(bridgeGitPull(runtime, { workspaceId: key })).rejects.toThrow();
    expect(commands.operate).toHaveBeenCalledOnce();
    expect(bridge.accessKey(key)).not.toBe(before);
  });

  it("sends nothing after lost access, a mismatched reply or a force request", async () => {
    const { commands } = setup(op => op === "workspace.access" ? ok({ ...access, workspaceId: CHAT }) : read(op), undefined, revisions);
    commands.operate = vi.fn();
    await expect(bridgeGitPush(runtime, { workspaceId: key })).rejects.toThrow();
    await expect(bridgeGitPush(runtime, { workspaceId: key, force: true })).rejects.toThrow();
    expect(commands.operate).not.toHaveBeenCalled();
  });

  it("saves only the exact editor baseline or creates exclusively, and never retries an uncertain write", async () => {
    const { commands } = setup(read, undefined, revisions);
    setActiveBridge(runtime);
    const path = "example.ts", text = "é\r\n", hash = (value: string) => createHash("sha256").update(value).digest("hex");
    commands.operate = vi.fn(async () => ok({ path, digest: hash(text) }));
    expect(await writeWorkspaceFile(key, path, text, { expectedContent: "before" })).toEqual({ kind: "success", bytes: 4, path });
    expect(commands.operate).toHaveBeenCalledWith(HOST, "checkout.write", { kind: "workspace", ...target }, { path, text, expectedDigest: hash("before") });
    await bridgeFileWrite(runtime, key, path, text);
    expect(commands.operate).toHaveBeenLastCalledWith(HOST, "checkout.create", { kind: "workspace", ...target }, { path, text });
    commands.operate = vi.fn(async () => ({ ok: false, reason: "uncertain", operationId: TURN(2) }));
    commands.checkStatus = vi.fn(async () => ok({ state: "unconfirmed" }));
    expect(await writeWorkspaceFile(key, path, text, { expectedContent: "" })).toMatchObject({ kind: "error", bytes: 0 });
    expect(commands.operate).toHaveBeenCalledOnce();
  });

  it("deletes only a reviewed new file, checking permission again without a split unstage", async () => {
    const path = "- [café] file.txt", index = "e".repeat(64), patch = "new file mode 100644\n";
    let allowed = true;
    const { commands, bridge } = setup(op => op === "workspace.access" ? ok({ ...access, may: { ...access.may, untrackedFiles: allowed } }) :
      op === "checkout.read" ? ok({ path, digest, encoding: "base64", base64: "Yg==", offset: 0, size: 1 }) :
      ok({ files: [{ path, additions: 1, deletions: 0 }], patch, truncated: false }), undefined, { ...revisions, "git.clean": 2 });
    commands.operate = vi.fn(async () => ok({ removed: [path] }));
    const { discardReviewed, reviewUntracked } = await import("../remote-panel-actions");
    const host = bridge.panelHost(key);
    const remove = reviewUntracked(host, path, "observed", index);
    allowed = false;
    await expect(remove()).rejects.toThrow(/untracked files/i);
    await expect(discardReviewed(host, path, patch, index, true)).rejects.toThrow(/untracked files/i);
    expect(commands.operate).not.toHaveBeenCalled();
    allowed = true;
    await remove();
    expect(commands.operate).toHaveBeenLastCalledWith(HOST, "git.clean", { kind: "workspace", ...target },
      { paths: [path], expectedIndexFingerprint: index, expectedDigests: [createHash("sha256").update("observed").digest("hex")] });
    await discardReviewed(host, path, patch, index, true);
    expect(commands.operate).toHaveBeenLastCalledWith(HOST, "git.clean", { kind: "workspace", ...target },
      { paths: [path], expectedIndexFingerprint: index, expectedDigests: [digest], staged: true });
    expect(commands.operate).toHaveBeenCalledTimes(2);
  });

  it("refuses discard if the displayed patch moved and guards the digest and index on dispatch", async () => {
    const path = "README.md", patch = "diff --git a/README.md b/README.md\n@@ -1 +1 @@\n-a\n+b\n";
    const { commands, bridge } = setup(op => op === "checkout.read" ? ok({ path, digest, encoding: "base64", base64: "Yg==", offset: 0, size: 1 }) :
      op === "git.diff" ? ok({ files: [{path, additions: 1, deletions: 1}], patch, truncated: false }) : read(op), undefined, revisions);
    commands.operate = vi.fn(async () => ok({ paths: [path] }));
    const { discardReviewed } = await import("../remote-panel-actions");
    const index = "e".repeat(64);
    const host = bridge.panelHost(key);
    await expect(discardReviewed(host, path, patch + "+stale", index)).rejects.toThrow(/changed/);
    expect(commands.operate).not.toHaveBeenCalled();
    await discardReviewed(host, path, patch, index);
    expect(commands.operate).toHaveBeenCalledExactlyOnceWith(HOST, "git.discard", { kind: "workspace", ...target },
      { paths: [path], expectedIndexFingerprint: index, expectedDigests: [digest] });
  });

  const scripts = { ...revisions, "workspace.setupInfo": 1, "workspace.stopSetup": 1, "workspace.rerunSetup": 1,
    "workspace.runInfo": 1, "workspace.startRun": 1, "workspace.stopRun": 1, "workspace.runLog": 1 };
  it.each(["workspace.runLog", "workspace.setupInfo"])("continues %s at its byte cursor and resets after truncation or reconnect", async op => {
    const operationId = TURN(7), actionId = "dev", chunk = "あ".repeat(5461) + "!";
    const size = 16 * 1024, cursors: number[] = [];
    let cut = false;
    const { reads, bridge } = setup((name, params) => {
      if (name !== op) return read(name);
      const from = Number(params.cursor ?? 0);
      cursors.push(from);
      const cursor = cut ? 10 * size : from;
      const log = cut ? "now" : from < size * 8 ? chunk : "";
      const output = { operationId, cursor, nextCursor: cursor + (cut ? 3 : log ? size : 0), truncated: cut, more: cursor < 7 * size, log };
      return ok(op === "workspace.runLog" ? output : {
        hasCommand: true, latest: { operationId, state: "running", mayStop: true }, output,
      });
    }, undefined, scripts);
    const show = () => workspaceOp(runtime, op, { workspaceId: key,
      ...(op === "workspace.runLog" && { operationId, actionId, sessionId: runSessionId(key, actionId) }) });
    expect(await show()).toMatchObject({ log: chunk.repeat(8), truncated: false });
    cursors.length = 0;
    expect(await show()).toMatchObject({ log: chunk.repeat(8) });
    expect(cursors).toEqual([8 * size]);
    expect(reads).toHaveBeenLastCalledWith(HOST, op, expect.anything(), expect.objectContaining({ operationId, cursor: 8 * size }));
    cut = true;
    expect(await show()).toMatchObject({ log: "now", truncated: true });
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false })] });
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view()] });
    await show();
    expect(cursors.at(-1)).toBe(0);
  });

  it("starts with an empty log when setup has been replaced, and drops the cursor on loss of permission", async () => {
    let operationId = TURN(1), full = true;
    const requested: unknown[] = [];
    setup((op, params) => {
      if (op === "workspace.access") return ok({ ...access, may: { ...access.may, terminal: full ? "full" : "isolated" } });
      requested.push(params.operationId);
      if (params.operationId && params.operationId !== operationId) return { ok: false, reason: "failed" };
      return ok({ hasCommand: true, latest: { operationId, state: "running", mayStop: true }, ...(!params.omitLog && {
        output: { operationId, log: operationId, cursor: 0, nextCursor: operationId.length, truncated: false, more: false },
      }) });
    }, undefined, scripts);
    const show = () => workspaceOp(runtime, "workspace.setupInfo", { workspaceId: key });
    expect(await show()).toMatchObject({ log: TURN(1) });
    operationId = TURN(2);
    expect(await show()).toMatchObject({ log: TURN(2) });
    full = false;
    expect(await show()).toMatchObject({ log: "" });
    full = true;
    expect(await show()).toMatchObject({ log: TURN(2) });
    expect(requested).toEqual([undefined, TURN(1), undefined, undefined, undefined]);
  });

  it("drops a cached setup cursor the restored host no longer has", async () => {
    const operationId = TURN(1), setupRestoreId = TURN(2);
    let restored = false;
    setup((op, params) => {
      if (op !== "workspace.setupInfo") return read(op);
      if (restored) return params.operationId ? { ok: false, reason: "not-available" } :
        ok({ hasCommand: true, latest: null, setupRestoreId });
      return ok({ hasCommand: true, latest: { operationId, state: "passed", mayStop: false },
        output: { operationId, cursor: 0, nextCursor: 3, more: false, truncated: false, log: "old" } });
    }, undefined, { ...scripts, "workspace.setupInfo": 2 });
    const show = () => workspaceOp(runtime, "workspace.setupInfo", { workspaceId: key });
    expect(await show()).toMatchObject({ state: "passed", log: "old" });
    restored = true;
    expect(await show()).toMatchObject({ setupRestoreId, state: null, log: "" });
  });

  it.each([1, 2])("negotiates restored setup with a revision %i computer", async revision => {
    const setupRestoreId = TURN(4);
    const { commands, reads } = setup(op => op === "workspace.setupInfo"
      ? ok({ hasCommand: true, latest: null, ...(revision === 2 && { setupRestoreId }) }) : read(op),
      undefined, { ...scripts, "workspace.setupInfo": revision, "workspace.rerunSetup": revision });
    const info = await workspaceOp(runtime, "workspace.setupInfo", { workspaceId: key });
    expect(info).toMatchObject({ state: null, hasCommand: true });
    expect(reads).toHaveBeenCalledWith(HOST, "workspace.setupInfo", expect.anything(),
      { statusOnly: false, omitLog: false, ...(revision === 2 && { includeRestore: true }) });
    if (revision === 1) return;
    expect(info).toMatchObject({ setupRestoreId });
    commands.operate = vi.fn(async () => ok({ alreadyRunning: false, operationId: TURN(1) }));
    await workspaceOp(runtime, "workspace.rerunSetup", { workspaceId: key, setupRestoreId });
    expect(commands.operate).toHaveBeenCalledExactlyOnceWith(HOST, "workspace.rerunSetup", { kind: "workspace", ...target }, { setupRestoreId });
  });

  it("pages only one setup operation and stops the reviewed instance, never its replacement", async () => {
    const operationId = TURN(1);
    const { commands, reads } = setup((op, params) => op === "workspace.setupInfo" ? ok({
      hasCommand: true, latest: { operationId, state: "running", mayStop: true },
      output: { operationId, cursor: params.cursor ?? 0, nextCursor: params.cursor ? 3 : 2,
        more: !params.cursor, truncated: false, log: params.cursor ? "!" : "é" },
    }) : read(op), undefined, scripts);
    expect(await workspaceOp(runtime, "workspace.setupInfo", { workspaceId: key })).toMatchObject({ state: "running", operationId, log: "é!" });
    expect(reads).toHaveBeenCalledWith(HOST, "workspace.setupInfo", expect.anything(), { operationId, cursor: 2 });
    commands.operate = vi.fn(async () => ok({ operationId, stopped: false }));
    await expect(workspaceOp(runtime, "workspace.stopSetup", { workspaceId: key, operationId })).rejects.toThrow(/changed/);
    expect(commands.operate).toHaveBeenCalledExactlyOnceWith(HOST, "workspace.stopSetup", { kind: "workspace", ...target }, { operationId });
  });

  it("explains a missing full terminal and never starts a script there", async () => {
    const { commands } = setup(() => ok({ ...access, may: { ...access.may, terminal: "isolated" } }), undefined, scripts);
    commands.operate = vi.fn();
    await expect(workspaceOp(runtime, "workspace.rerunSetup", { workspaceId: key })).rejects.toThrow(/full terminal/);
    expect(commands.operate).not.toHaveBeenCalled();
  });

  it("starts setup for somebody isolated, whose computer runs it in their closed space", async () => {
    const { commands } = setup(() => ok({ ...access, may: { ...access.may, terminal: "isolated", agents: false } }), undefined, scripts);
    commands.operate = vi.fn(async () => ok({ alreadyRunning: false, operationId: TURN(1) }));
    expect(await workspaceOp(runtime, "workspace.rerunSetup", { workspaceId: key })).toMatchObject({ ok: true });
    expect(commands.operate).toHaveBeenCalledExactlyOnceWith(HOST, "workspace.rerunSetup", { kind: "workspace", ...target }, {});
  });

  it("qualifies each run session and pins log and stop to the displayed operation", async () => {
    const actionId = "check", operationId = TURN(3), sessionId = runSessionId(key, actionId);
    const { commands } = setup(op => op === "workspace.runLog" ?
      ok({ operationId, cursor: 0, nextCursor: 3, more: false, truncated: false, log: "log" }) : read(op), undefined, scripts);
    expect(isRunSessionId(sessionId)).toBe(true);
    const params = { workspaceId: key, sessionId, actionId, operationId };
    expect(await workspaceOp(runtime, "workspace.runLog", params)).toEqual({ log: "log", truncated: false });
    commands.operate = vi.fn(async () => ok({ operationId, stopped: true }));
    await expect(workspaceOp(runtime, "workspace.stopRun", { ...params, sessionId: runSessionId(key, "other") })).rejects.toThrow();
    await workspaceOp(runtime, "workspace.stopRun", params);
    expect(commands.operate).toHaveBeenCalledExactlyOnceWith(HOST, "workspace.stopRun", { kind: "workspace", ...target }, { actionId, operationId });
  });
});

it.each([[1, true, {}], [2, false, {}], [2, true, { includeBlockers: true }]] as const)(
  "reads update counts only from a supporting computer (revision %i, details %s)", async (revision, details, params) => {
    const shown = { version: "1", state: "waiting", available: "2" };
    const { bridge, reads } = setup(() => ok(shown), undefined, { "hostUpdate.show": revision });
    expect(await bridge.hostUpdate.show(HOST, details)).toEqual(shown);
    expect(reads).toHaveBeenCalledWith(HOST, "hostUpdate.show", { kind: "host", hostId: HOST }, params);
  });
