import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { RemoteDirectorySchema } from "@zeros/protocol/remote-directory";
import { ATTACHMENT_LIMITS, type AttachmentPiece, type MessageAttachments } from "../../../../shared/remote-attachment-contract";
import { UPLOADS_PER_DEVICE } from "../../../../shared/remote-checkout-contract";
import { getWorkspaceById } from "../../git/state";
import { HostAttachments } from "../attachments";
import { HostWorkspaceBindings } from "../bindings";
import { HostCheckoutUploads } from "../checkout-uploads";
import type { AttachmentPlace } from "../checkout-attachments";
import { RealHostEnginePort } from "../engine-port";
import { ensureHostIdentity } from "../host-db";
import { HostRepositories } from "../repositories";
import { openHostProfile } from "../start";
import { agentWorld } from "./agent-people";
import { EVERYTHING, git } from "./people-fixtures";
import { profileRoot } from "./profile-fixtures";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const PNG = Buffer.from("a picture, for all that the computer knows");
const folder = ".context/attachments";

/** The pieces that one file is sent in, from any offset. */
function fileOf(bytes: Buffer, change: Partial<AttachmentPiece> = {}) {
  const attachmentId = change.attachmentId ?? randomUUID();
  const piece = (offset = 0, length = bytes.length): AttachmentPiece => ({
    attachmentId, name: "plan.png", mimeType: "image/png", size: bytes.length, digest: sha256(bytes), ...change,
    offset, encoding: "base64", base64: bytes.subarray(offset, offset + length).toString("base64"),
  });
  return { attachmentId, piece };
}

/** One workspace in a real repository, and a clock. */
async function checkout() {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "ha-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const root = profileRoot(join(home, "host")), repo = join(home, "web");
  mkdirSync(repo);
  const run = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd: repo, encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  run("init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "fixture\n");
  run("add", "README.md"); run("commit", "-q", "-m", "fixture");
  const host = openHostProfile({ root });
  onTestFinished(() => host.release());
  const db = host.hostDb, repositories = new HostRepositories(db, { profileRoot: root, desktopRoots: host.desktopRoots });
  repositories.approve("web", repo);
  const clock = { now: Date.now() };
  const port = new RealHostEnginePort(repositories, () => {}, () => clock.now), bindings = new HostWorkspaceBindings(db, () => clock.now);
  const nativeWorkspaceId = port.allocateNativeWorkspaceId("files"), workspaceId = randomUUID();
  await port.createWorkspace({ operationId: randomUUID(), workspaceId, nativeWorkspaceId, repositoryId: "web" });
  const binding = bindings.create({ ...ensureHostIdentity(db), workspaceId, repositoryId: "web", nativeWorkspaceId });
  const at: AttachmentPlace = { workspaceId, bindingGeneration: 1, repositoryId: "web", nativeWorkspaceId };
  const files = new HostAttachments(db, port.attachments, bindings, () => clock.now), me = { accountId: null, controllerId: randomUUID() };
  const attach = async (bytes = PNG, change?: Partial<AttachmentPiece>) => {
    const { attachmentId, piece } = fileOf(bytes, change);
    expect(await files.attach(at, me, piece(), () => true)).toEqual({ attachmentId, state: "attached" });
    return attachmentId;
  };
  const path = getWorkspaceById(nativeWorkspaceId)!.path;
  const rows = () => db.prepare("SELECT attachment_id FROM host_attachments ORDER BY attachment_id").pluck().all();
  const staged = () => existsSync(join(root, "uploads")) ? readdirSync(join(root, "uploads")) : [];
  return { home, path, port, db, bindings, binding, at, files, me, clock, attach, rows, staged };
}

it("takes a file in pieces, asks for room before the first, and puts it beside the work", async () => {
  const c = await checkout(), bytes = Buffer.alloc(3000, 7), { attachmentId, piece } = fileOf(bytes, { name: "Übersicht 1.pdf", mimeType: "application/pdf" });
  const send = (offset: number, length: number) => c.files.attach(c.at, c.me, piece(offset, length), () => true);
  expect(await send(1000, 1000)).toEqual({ attachmentId, state: "restart" });
  expect(await send(0, 0)).toEqual({ attachmentId, state: "receiving", received: 0 });
  expect(await send(0, 1000)).toEqual({ attachmentId, state: "receiving", received: 1000 });
  expect(existsSync(join(c.path, folder))).toBe(false);
  expect(await c.files.attach(c.at, c.me, { ...piece(1000, 1000), name: "other.pdf" }, () => true)).toBeNull();
  expect(await c.files.attach(c.at, { ...c.me, controllerId: randomUUID() }, piece(1000, 1000), () => true)).toBeNull();
  // After a lost connection it asks how far the file got.
  expect(await send(0, 0)).toEqual({ attachmentId, state: "receiving", received: 1000 });
  expect(await send(1000, 2000)).toEqual({ attachmentId, state: "attached" });
  expect(readFileSync(join(c.path, folder, attachmentId, "_bersicht_1.pdf")).equals(bytes)).toBe(true);
  expect(c.staged()).toEqual([]);
  expect(git(c.path, "status", "--porcelain", "--untracked-files=all")).toBe("");
  git(c.path, "add", "-A");
  expect(git(c.path, "status", "--porcelain")).toBe("");
  // Its last answer got lost.
  expect(await send(1000, 2000)).toEqual({ attachmentId, state: "attached" });
  expect(await c.files.read(c.at, { attachmentId, offset: 2000, maxBytes: 5000 })).toEqual({
    attachmentId, digest: sha256(bytes), size: 3000, offset: 2000, encoding: "base64", base64: bytes.subarray(2000).toString("base64") });
  expect(await c.files.read(c.at, { attachmentId, offset: 3001, maxBytes: 1 })).toBeNull();
  expect(await c.files.read({ ...c.at, workspaceId: randomUUID() }, { attachmentId, offset: 0, maxBytes: 1 })).toBeNull();
});

it("leaves a file where it is that Git tracks, also when nobody sends it", async () => {
  const c = await checkout(), [detached, unsent] = [await c.attach(), await c.attach()], lies = (id: string) => existsSync(join(c.path, folder, id, "plan.png"));
  git(c.path, "add", "--force", join(folder, detached, "plan.png"), join(folder, unsent, "plan.png"));
  const before = git(c.path, "status", "--porcelain");
  expect(await c.files.detach(c.at, c.me, detached)).toBe(true);
  c.clock.now += ATTACHMENT_LIMITS.unsentMs + 1;
  await c.files.prune();
  expect([lies(detached), lies(unsent), c.rows(), git(c.path, "status", "--porcelain")]).toEqual([true, true, [], before]);
});

it("takes an empty file, and finds one it had put there before it stopped", async () => {
  const c = await checkout();
  await c.attach(Buffer.alloc(0), { name: "empty.txt", mimeType: "text/plain" });
  const { attachmentId, piece } = fileOf(PNG), full = join(c.path, folder, attachmentId, "plan.png");
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, PNG);
  expect(await c.files.attach(c.at, c.me, piece(), () => true)).toEqual({ attachmentId, state: "attached" });
  const other = fileOf(PNG), there = join(c.path, folder, other.attachmentId, "plan.png");
  mkdirSync(dirname(there), { recursive: true });
  writeFileSync(there, "somebody else's");
  expect(await c.files.attach(c.at, c.me, other.piece(), () => true)).toBeNull();
  expect(readFileSync(there, "utf8")).toBe("somebody else's");
});

it.each([true, false])("takes a file again that a crash left half written, and leaves nothing of it behind (sent again: %s)", async again => {
  const c = await checkout(), { attachmentId, piece } = fileOf(Buffer.alloc(9000, 3)), crashed = join(c.home, "crashed");
  const receive = HostCheckoutUploads.prototype.receive;
  vi.spyOn(HostCheckoutUploads.prototype, "receive").mockImplementationOnce(function (this: HostCheckoutUploads, ...args) {
    const receipt = receive.apply(this, args);
    if (receipt?.state !== "complete") throw new Error("not whole");
    return { ...receipt, content: { ...receipt.content, writeTo: fd => {
      writeSync(fd, Buffer.alloc(4000, 3));
      // The disk as it is when the computer stops here.
      cpSync(c.path, crashed, { recursive: true });
      throw new Error("stopped");
    } } };
  });
  expect(await c.files.attach(c.at, c.me, piece(), () => true)).toBeNull();
  vi.restoreAllMocks();
  expect(existsSync(join(c.path, folder, attachmentId))).toBe(false);
  cpSync(crashed, c.path, { recursive: true });
  expect(readdirSync(join(c.path, folder, attachmentId))).toHaveLength(1);
  c.db.prepare(`INSERT INTO host_attachments (attachment_id, workspace_id, binding_generation, sender_controller, name, mime_type, file, size, digest, unsent_since)
    VALUES (?, ?, ?, ?, 'plan.png', 'image/png', 'plan.png', 9000, ?, ?)`).run(attachmentId, c.at.workspaceId, c.at.bindingGeneration, c.me.controllerId, piece().digest, c.clock.now);
  if (again) {
    expect(await c.files.attach(c.at, c.me, piece(), () => true)).toEqual({ attachmentId, state: "attached" });
    expect(readFileSync(join(c.path, folder, attachmentId, "plan.png")).equals(Buffer.alloc(9000, 3))).toBe(true);
    expect(readdirSync(join(c.path, folder, attachmentId))).toEqual(["plan.png"]);
  } else {
    c.clock.now += 25 * 60 * 60_000;
    await c.files.prune();
    expect([c.rows(), existsSync(join(c.path, folder, attachmentId))]).toEqual([[], false]);
  }
});

it("leaves nothing half there when access ends, and takes the same file again", async () => {
  const c = await checkout(), { attachmentId, piece } = fileOf(PNG), full = join(c.path, folder, attachmentId, "plan.png");
  let asked = 0, refusedAt = 0;
  const refused: boolean[] = [];
  while (++refusedAt < 10) {
    asked = 0;
    const answer = await c.files.attach(c.at, c.me, piece(), () => ++asked !== refusedAt);
    if (answer) break;
    refused.push(existsSync(full));
    expect(c.rows()).toEqual([]);
  }
  expect(refused).toEqual([false, false, false, false]);
  expect(readFileSync(full).equals(PNG)).toBe(true);
});

it("keeps no file that is taken away while its last piece is on its way", async () => {
  const c = await checkout(), { attachmentId, piece } = fileOf(PNG);
  await c.files.attach(c.at, c.me, piece(0, 5), () => true);
  const last = c.files.attach(c.at, c.me, piece(5), () => true);
  expect(await c.files.detach(c.at, c.me, attachmentId)).toBe(true);
  expect(await last).toBeNull();
  expect([c.rows(), c.staged(), existsSync(join(c.path, folder, attachmentId))]).toEqual([[], [], false]);
});

it.each([".context", folder])("puts nothing through a link at %s, and asks before the first piece", async link => {
  const c = await checkout(), outside = join(c.home, "outside");
  mkdirSync(outside);
  mkdirSync(dirname(join(c.path, link)), { recursive: true });
  symlinkSync(outside, join(c.path, link), "junction");
  const { attachmentId, piece } = fileOf(PNG);
  expect(await c.files.attach(c.at, c.me, piece(0, 0), () => true)).toBeNull();
  expect([c.rows(), c.staged(), readdirSync(outside)]).toEqual([[], [], []]);
  // It became a link while the file was on its way.
  rmSync(join(c.path, link));
  expect(await c.files.attach(c.at, c.me, piece(0, 5), () => true)).toEqual({ attachmentId, state: "receiving", received: 5 });
  symlinkSync(outside, join(c.path, link), "junction");
  expect(await c.files.attach(c.at, c.me, piece(5), () => true)).toBeNull();
  expect(readdirSync(outside)).toEqual([]);
});

it.each([".context", folder, "id"])("deletes and reads nothing through a link at %s", async at => {
  const c = await checkout(), attachmentId = await c.attach();
  const link = join(c.path, at === "id" ? join(folder, attachmentId) : at), outside = join(c.home, "outside");
  // The same names, further out.
  cpSync(link, outside, { recursive: true });
  rmSync(link, { recursive: true });
  symlinkSync(outside, link, "junction");
  const kept = join(outside, readdirSync(outside, { recursive: true, encoding: "utf8" }).find(name => basename(name) === "plan.png")!);
  expect(await c.files.read(c.at, { attachmentId, offset: 0, maxBytes: 5 })).toBeNull();
  expect(await c.files.detach(c.at, c.me, attachmentId)).toBe(true);
  expect([c.rows(), readFileSync(kept).equals(PNG), lstatSync(link).isSymbolicLink()]).toEqual([[], true, true]);
});

it("deletes only the file that came, and leaves one that somebody changed", async () => {
  const c = await checkout(), [mine, changed] = [await c.attach(), await c.attach()];
  const full = (id: string) => join(c.path, folder, id, "plan.png");
  expect(await c.files.detach(c.at, { ...c.me, controllerId: randomUUID() }, mine)).toBe(false);
  expect(existsSync(full(mine))).toBe(true);
  expect(await c.files.detach(c.at, c.me, mine)).toBe(true);
  expect(existsSync(dirname(full(mine)))).toBe(false);
  writeFileSync(full(changed), "an agent wrote this");
  expect(await c.files.read(c.at, { attachmentId: changed, offset: 0, maxBytes: 5 })).toBeNull();
  expect(await c.files.detach(c.at, c.me, changed)).toBe(true);
  expect(readFileSync(full(changed), "utf8")).toBe("an agent wrote this");
  expect(c.rows()).toEqual([]);
  // A file that was only half sent frees its place among the uploads.
  for (let i = 0; i < 6; i++) {
    const { attachmentId, piece } = fileOf(PNG);
    expect(await c.files.attach(c.at, c.me, piece(0, 5), () => true)).toMatchObject({ state: "receiving" });
    expect(await c.files.detach(c.at, c.me, attachmentId)).toBe(true);
  }
  expect([c.rows(), c.staged()]).toEqual([[], []]);
});

it("keeps a workspace's files to 1 GB, asked before the first piece", async () => {
  const c = await checkout(), attachmentId = await c.attach();
  const large = () => fileOf(PNG, { size: ATTACHMENT_LIMITS.fileBytes }).piece(0, 0);
  for (let i = 0; i < 9; i++) c.db.prepare(`INSERT INTO host_attachments SELECT ?, workspace_id, binding_generation, sender_account, sender_controller, name, file, mime_type, ?, digest, 1, unsent_since
    FROM host_attachments WHERE attachment_id = ?`).run(randomUUID(), ATTACHMENT_LIMITS.fileBytes, attachmentId);
  await expect(c.files.attach(c.at, c.me, large(), () => true)).rejects.toMatchObject({ code: "attachments-full" });
  expect(c.staged()).toEqual([]);
  expect(await c.files.attach(c.at, c.me, fileOf(PNG, { size: ATTACHMENT_LIMITS.fileBytes - PNG.length }).piece(0, 0), () => true)).toMatchObject({ state: "receiving" });
});

it("says when it has no place for one more, and only then, so an app waits instead of giving up", async () => {
  const c = await checkout(), first = fileOf(PNG), begin = (who = c.me, { piece } = fileOf(PNG)) => c.files.attach(c.at, who, piece(0, 5), () => true);
  expect(await begin(c.me, first)).toMatchObject({ state: "receiving" });
  for (let i = 1; i < UPLOADS_PER_DEVICE; i++) expect(await begin()).toMatchObject({ state: "receiving" });
  await expect(begin()).rejects.toMatchObject({ code: "uploads-full" });
  expect([c.rows().length, c.staged().length]).toEqual([UPLOADS_PER_DEVICE, 2 * UPLOADS_PER_DEVICE]);
  // One that has its place, or can't lie here at all, is another matter.
  expect(await c.files.attach(c.at, c.me, first.piece(0, 5), () => false)).toBeNull();
  expect(await c.files.attach(c.at, { ...c.me, controllerId: randomUUID() }, fileOf(PNG).piece(0, 5), () => false)).toBeNull();
  for (let i = 0; i < UPLOADS_PER_DEVICE; i++) expect(await begin({ ...c.me, controllerId: randomUUID() })).toMatchObject({ state: "receiving" });
  await expect(begin({ ...c.me, controllerId: randomUUID() })).rejects.toMatchObject({ code: "uploads-full" });
});

it("gives the place of a file whose app went away to the next one", async () => {
  const c = await checkout(), minutes = (count: number) => { c.clock.now += count * 60_000; };
  const other = { ...c.me, controllerId: randomUUID() }, third = { ...c.me, controllerId: randomUUID() };
  const begin = async (who = c.me) => {
    const { attachmentId, piece } = fileOf(PNG);
    return { attachmentId, piece, answer: await c.files.attach(c.at, who, piece(0, 5), () => true) };
  };
  // An app that quit four times in the middle of a file.
  const left: Awaited<ReturnType<typeof begin>>[] = [];
  for (let i = 0; i < 4; i++) { left.push(await begin()); minutes(1); }
  await expect(begin()).rejects.toMatchObject({ code: "uploads-full" });
  expect(c.rows()).toHaveLength(4);
  minutes(6.5);
  // The oldest has been waiting for ten minutes. A file that is still on its way keeps its place.
  expect(await c.files.attach(c.at, c.me, left[1]!.piece(5, 9), () => true)).toMatchObject({ state: "receiving" });
  const next = await begin();
  expect(next.answer).toEqual({ attachmentId: next.attachmentId, state: "receiving", received: 5 });
  expect(c.rows()).toEqual([left[1]!, left[2]!, left[3]!, next].map(file => file.attachmentId).sort());
  // It comes back and begins again.
  expect(await c.files.attach(c.at, c.me, left[0]!.piece(5), () => true)).toEqual({ attachmentId: left[0]!.attachmentId, state: "restart" });
  // The computer is full of other people's.
  minutes(5);
  const others: typeof left = [];
  for (let i = 0; i < 4; i++) others.push(await begin(other));
  expect(others.map(file => file.answer?.state)).toEqual(Array(4).fill("receiving"));
  expect((await begin(third)).answer).toMatchObject({ state: "receiving" });
  expect(c.rows()).toHaveLength(8);
  expect(c.rows()).not.toContain(left[2]!.attachmentId);
  // Whose own four are all on their way waits: nobody else's goes for that.
  minutes(15);
  for (const { piece } of others) expect(await c.files.attach(c.at, other, piece(5, 9), () => true)).toMatchObject({ state: "receiving" });
  const before = c.rows();
  await expect(begin(other)).rejects.toMatchObject({ code: "uploads-full" });
  expect(c.rows()).toEqual(before);
  // And no more go than one needs, though more have waited so long.
  const last = await begin();
  expect(c.rows()).toEqual([...before.filter(id => id !== left[3]!.attachmentId), last.attachmentId].sort());
});

describe("a clean-up that has to wait for the check of the checkout", () => {
  const minutes = (c: { clock: { now: number } }, count: number) => { c.clock.now += count * 60_000; };
  /** Holds every such check from now on, until each is let go in turn. */
  function holding(c: Awaited<ReturnType<typeof checkout>>) {
    const deps = c.port.attachments["deps"], proven = deps.proven.bind(deps), waiting: (() => void)[] = [];
    let on = true;
    const spy = vi.spyOn(deps, "proven").mockImplementation(async at => {
      if (on) await new Promise<void>(resolve => { waiting.push(resolve); });
      return proven(at);
    });
    onTestFinished(() => spy.mockRestore());
    return {
      waits: (count = 1) => expect.poll(() => waiting.length).toBe(count),
      /** Later ones don't wait. The held ones still do. */
      through: () => { on = false; },
      release: (count = waiting.length) => { for (const go of waiting.splice(0, count)) go(); },
    };
  }
  const half = async (c: Awaited<ReturnType<typeof checkout>>, who = c.me) => {
    const file = fileOf(PNG);
    expect(await c.files.attach(c.at, who, file.piece(0, 5), () => true)).toMatchObject({ state: "receiving" });
    return file;
  };
  const isThere = (c: Awaited<ReturnType<typeof checkout>>, id: string) => existsSync(join(c.path, folder, id, "plan.png"));

  it("leaves the file of a message that was accepted meanwhile", async () => {
    const c = await checkout(), other = { ...c.me, controllerId: randomUUID() }, theirs = await half(c, other);
    minutes(c, 1);
    for (let i = 0; i < 7; i++) await half(c, { ...c.me, controllerId: randomUUID() });
    minutes(c, 11);
    const gate = holding(c), mine = fileOf(PNG), next = c.files.attach(c.at, c.me, mine.piece(0, 5), () => true);
    await gate.waits();
    // The other device is back: it is told to begin again, sends the whole file, and its message goes out with it.
    gate.through();
    expect(await c.files.attach(c.at, other, theirs.piece(5), () => true)).toEqual({ attachmentId: theirs.attachmentId, state: "restart" });
    expect(await c.files.attach(c.at, other, theirs.piece(), () => true)).toEqual({ attachmentId: theirs.attachmentId, state: "attached" });
    expect(c.files.ready(c.at, other, [theirs.attachmentId])).toBe(true);
    const message = randomUUID();
    c.files.send(message, [theirs.attachmentId]);
    gate.release();
    expect(await next).toMatchObject({ state: "receiving" });
    expect([c.files.ids(message), isThere(c, theirs.attachmentId)]).toEqual([[theirs.attachmentId], true]);
  });

  it("leaves an upload that began again meanwhile, also before it is whole", async () => {
    const c = await checkout(), other = { ...c.me, controllerId: randomUUID() }, theirs = await half(c, other);
    minutes(c, 1);
    for (let i = 0; i < 7; i++) await half(c, { ...c.me, controllerId: randomUUID() });
    minutes(c, 11);
    const gate = holding(c), next = c.files.attach(c.at, c.me, fileOf(PNG).piece(0, 5), () => true);
    await gate.waits();
    gate.through();
    expect(await c.files.attach(c.at, other, theirs.piece(0, 9), () => true)).toMatchObject({ state: "receiving", received: 9 });
    gate.release();
    await next;
    expect(c.rows()).toContain(theirs.attachmentId);
    expect(await c.files.attach(c.at, other, theirs.piece(9), () => true)).toEqual({ attachmentId: theirs.attachmentId, state: "attached" });
  });

  it("forgets no file that its device sends again right after it was deleted", async () => {
    const c = await checkout(), file = await half(c), { attachments } = c.port, remove = attachments.remove.bind(attachments);
    vi.spyOn(attachments, "remove").mockImplementationOnce(async (...input) => {
      const removed = await remove(...input);
      expect(await c.files.attach(c.at, c.me, file.piece(0, 9), () => true)).toMatchObject({ state: "receiving" });
      return removed;
    });
    expect(await c.files.detach(c.at, c.me, file.attachmentId)).toBe(true);
    expect(c.rows()).toEqual([file.attachmentId]);
    expect(await c.files.attach(c.at, c.me, file.piece(9), () => true)).toMatchObject({ state: "attached" });
  });

  it.each([false, true])("leaves none behind when it is sent again while it is deleted, and the disk is full just then (can't be deleted either: %s)", async stuck => {
    const c = await checkout(), f = fileOf(PNG), { attachments } = c.port, deps = attachments["deps"], proven = deps.proven.bind(deps), full = Object.assign(new Error("full"), { code: "ENOSPC" });
    const lies = () => existsSync(join(c.path, folder, f.attachmentId, "plan.png"));
    await c.files.attach(c.at, c.me, f.piece(), () => true);
    let go!: () => void;
    const held = new Promise<void>(done => { go = done; });
    const look = vi.spyOn(deps, "proven").mockImplementationOnce(async at => { await held; return proven(at); });
    const taken = c.files.detach(c.at, c.me, f.attachmentId);
    vi.spyOn(attachments, "receive").mockRejectedValueOnce(full);
    // It can't be deleted then either: the clean-up finds it later.
    if (stuck) look.mockRejectedValueOnce(new Error("busy"));
    await expect(c.files.attach(c.at, c.me, f.piece(), () => true)).rejects.toBe(full);
    go();
    await taken;
    expect([lies(), c.rows()]).toEqual([stuck, stuck ? [f.attachmentId] : []]);
    c.clock.now += 8 * 24 * 60 * 60_000;
    await c.files.prune();
    expect([lies(), c.rows()]).toEqual([false, []]);
  });

  it("looks at each file again when its turn comes: one that runs again, or is whole by then, isn't idle", async () => {
    const c = await checkout(), next4 = async () => { minutes(c, 1); return half(c); };
    const [first, runs, whole, last] = [await next4(), await next4(), await next4(), await next4()];
    minutes(c, 11);
    const gate = holding(c), full = vi.spyOn(c.port.attachments, "full").mockReturnValue("theirs");
    onTestFinished(() => full.mockRestore());
    const next = c.files.attach(c.at, c.me, fileOf(PNG).piece(0, 5), () => true);
    await gate.waits();
    gate.through();
    expect(await c.files.attach(c.at, c.me, runs.piece(5, 4), () => true)).toMatchObject({ state: "receiving", received: 9 });
    expect(await c.files.attach(c.at, c.me, whole.piece(5), () => true)).toMatchObject({ state: "attached" });
    gate.release();
    await next;
    expect([first, runs, whole, last].map(file => c.rows().includes(file.attachmentId))).toEqual([false, true, true, false]);
    expect(await c.files.attach(c.at, c.me, runs.piece(9), () => true)).toMatchObject({ state: "attached" });
    expect([c.files.ready(c.at, c.me, [whole.attachmentId]), isThere(c, whole.attachmentId)]).toEqual([true, true]);
  });

  it("lets no message name a file that is being taken away, though its last piece was in place just before", async () => {
    const c = await checkout(), file = await half(c), gate = holding(c), { attachments } = c.port, receive = attachments.receive.bind(attachments);
    let taken: Promise<boolean> | undefined;
    vi.spyOn(attachments, "receive").mockImplementationOnce(async (...input) => {
      const progress = await receive(...input);
      taken = c.files.detach(c.at, c.me, file.attachmentId);
      gate.through();
      return progress;
    });
    const last = c.files.attach(c.at, c.me, file.piece(5), () => true);
    await gate.waits();
    gate.release();
    expect([await last, c.files.ready(c.at, c.me, [file.attachmentId])]).toEqual([null, false]);
    gate.release();
    expect(await taken).toBe(true);
    expect([c.rows(), c.staged(), isThere(c, file.attachmentId)]).toEqual([[], [], false]);
  });
});

it("takes the first piece twice at once, and lets two files at once not past 1 GB", async () => {
  const c = await checkout(), { attachmentId, piece } = fileOf(PNG), send = () => c.files.attach(c.at, c.me, piece(0, 5), () => true);
  expect(await Promise.all([send(), send()])).toEqual(Array(2).fill({ attachmentId, state: "receiving", received: 5 }));
  const kept = await c.attach();
  for (let i = 0; i < 9; i++) c.db.prepare(`INSERT INTO host_attachments SELECT ?, workspace_id, binding_generation, sender_account, sender_controller, name, file, mime_type, ?, digest, 1, unsent_since
    FROM host_attachments WHERE attachment_id = ?`).run(randomUUID(), ATTACHMENT_LIMITS.fileBytes, kept);
  const large = () => c.files.attach(c.at, c.me, fileOf(PNG, { size: 60_000_000 }).piece(0, 0), () => true).then(answer => answer?.state, error => error.code);
  expect((await Promise.all([large(), large()])).sort()).toEqual(["attachments-full", "receiving"]);
});

it("takes away after a week what nobody sent, and counts anew when a message comes back", async () => {
  const c = await checkout(), days = (count: number) => { c.clock.now += count * 24 * 60 * 60_000; };
  const [unsent, sent, back] = [await c.attach(), await c.attach(), await c.attach()], half = fileOf(PNG);
  const full = (id: string) => join(c.path, folder, id, "plan.png"), there = () => [unsent, sent, back].map(id => existsSync(full(id)));
  await c.files.attach(c.at, c.me, half.piece(0, 5), () => true);
  expect(c.files.ready(c.at, c.me, [unsent, half.attachmentId])).toBe(false);
  expect(c.files.ready(c.at, c.me, [unsent, sent])).toBe(true);
  const [first, second] = [randomUUID(), randomUUID()];
  c.files.send(first, [sent]); c.files.send(second, [back]);
  const state = c.db.prepare("INSERT INTO host_prompt_states (operation_id, sender_controller, state) VALUES (?, ?, ?)");
  c.db.exec("DROP TRIGGER host_prompt_states_received");
  state.run(first, c.me.controllerId, "queued"); state.run(second, c.me.controllerId, "queued");
  days(2); await c.files.prune();
  expect([there(), c.rows()]).toEqual([[true, true, true], [unsent, sent, back].sort()]);
  expect(await c.files.detach(c.at, c.me, back)).toBe(false);
  c.db.prepare("UPDATE host_prompt_states SET state = 'dropped' WHERE operation_id = ?").run(second);
  days(4); await c.files.prune();
  expect(there()).toEqual([true, true, true]);
  days(2); await c.files.prune();
  expect(there()).toEqual([false, true, true]);
  expect(c.files.ready(c.at, c.me, [unsent])).toBe(false);
  expect(c.files.ready(c.at, c.me, [back, sent])).toBe(true);
  days(6); await c.files.prune();
  expect([there(), c.rows()]).toEqual([[false, true, false], [sent]]);
  c.bindings.retire(c.binding);
  days(1); await c.files.prune();
  expect([c.rows(), c.db.prepare("SELECT * FROM host_prompt_attachments").all()]).toEqual([[], []]);
});

it("names a message's files to its agent, and keeps the person's own words in the chat", async () => {
  const w = await agentWorld(), mine = await w.workspace("ada"), chatId = await w.chat("ada", mine);
  const attach = async (name: string, mimeType: string) => {
    const { attachmentId, piece } = fileOf(PNG, { name, mimeType });
    expect(await w.must(w.operate("ada", "chats.attach", mine, piece()))).toEqual({ attachmentId, state: "attached" });
    return attachmentId;
  };
  const files = async (name: "ada" | "ben", operationIds: string[]) => (await w.must<MessageAttachments>(w.read(name, "chats.attachments", mine, { operationIds }))).messages;
  const picture = await attach("screen one.png", "image/png"), notes = await attach("notes.md", "text/markdown");
  const { turnId } = await w.must<{ turnId: string }>(w.operate("ada", "AGENT_PROMPT", mine, { chatId, prompt: "Look at this", attachments: [picture, notes] }));
  await vi.waitFor(() => expect(w.told).toHaveLength(1), { timeout: 5_000 });
  expect(w.told[0]).toBe(["Look at this", "",
    'Attached file: "screen one.png" (image/png)', `Path: "${folder}/${picture}/screen_one.png"`, "Open this image with an image-reading tool before using it.", "",
    'Attached file: "notes.md" (text/markdown)', `Path: "${folder}/${notes}/notes.md"`, "Read this file with the appropriate tools; inspect the portions needed for the request."].join("\n"));
  expect(readFileSync(join(w.checkout(mine), folder, notes, "notes.md")).equals(PNG)).toBe(true);
  type Window = { entries: { kind: string; text?: string; sender?: { operationId: string } }[] };
  const said = async () => (await w.must<Window>(w.read("ada", "messages.window", mine, { chatId }))).entries.filter(entry => entry.kind === "user");
  const [first] = await said();
  expect(first).toMatchObject({ text: "Look at this" });

  // Into the turn that runs.
  const more = await attach("more.txt", "text/plain");
  expect(await w.must(w.operate("ada", "AGENT_STEER", mine, { chatId, turnId, prompt: "And this", attachments: [more] }))).toEqual({ state: "steered" });
  expect(w.told[1]).toContain(`Path: "${folder}/${more}/more.txt"`);
  const second = (await said())[1]!;
  expect(second).toMatchObject({ text: "And this" });

  // One that waits, and goes back into the box: the file is still there for the message that takes its place.
  const late = await attach("late.txt", "text/plain");
  expect(await w.must(w.operate("ada", "AGENT_PROMPT", mine, { chatId, prompt: "Then this", attachments: [late] }))).toEqual({ state: "queued", ahead: 0 });
  const { waiting } = await w.must<{ waiting: { sender: { operationId: string } }[] }>(w.read("ada", "chats.queue", mine, { chatId }));
  const queued = waiting[0]!.sender.operationId;
  const info = (attachmentId: string, name: string, mimeType: string) => ({ attachmentId, name, mimeType, size: PNG.length });
  expect(await files("ada", [queued, second.sender!.operationId, randomUUID(), first!.sender!.operationId])).toEqual([
    { operationId: queued, files: [info(late, "late.txt", "text/plain")] },
    { operationId: second.sender!.operationId, files: [info(more, "more.txt", "text/plain")] },
    { operationId: first!.sender!.operationId, files: [info(picture, "screen one.png", "image/png"), info(notes, "notes.md", "text/markdown")] },
  ]);
  expect(await w.must(w.operate("ada", "chats.detach", mine, { attachmentId: late }))).toEqual({ attachmentId: late, detached: false });
  await w.must(w.operate("ada", "AGENT_UNQUEUE", mine, { chatId, operationId: queued }));
  expect(await w.must(w.operate("ada", "AGENT_PROMPT", mine, { chatId, prompt: "Then that", attachments: [late] }))).toMatchObject({ state: "queued" });
  w.running.get([...w.running.keys()][0]!)!("end_turn");
  await vi.waitFor(() => expect(w.told[2]).toContain(`Then that\n\nAttached file: "late.txt"`), { timeout: 5_000 });

  // Only one's own, and only one that is there.
  const refused = { ok: false, reason: "failed", error: { code: "attachment-missing" } };
  expect(await w.operate("ada", "AGENT_PROMPT", mine, { chatId, prompt: "x", attachments: [randomUUID()] })).toMatchObject(refused);
  await w.share("ada", mine, "shared", ["ben"]);
  expect(await w.operate("ben", "AGENT_PROMPT", mine, { chatId, prompt: "x", attachments: [late] })).toMatchObject(refused);
  expect(await w.must(w.operate("ben", "chats.detach", mine, { attachmentId: late }))).toEqual({ attachmentId: late, detached: false });
}, 60_000);

it("takes a file without a word, and a message with neither from nobody", async () => {
  const w = await agentWorld(), mine = await w.workspace("ada"), chatId = await w.chat("ada", mine);
  const attach = async () => {
    const { attachmentId, piece } = fileOf(PNG);
    await w.must(w.operate("ada", "chats.attach", mine, piece()));
    return attachmentId;
  };
  const named = (id: string) => [`Attached file: "plan.png" (image/png)`, `Path: "${folder}/${id}/plan.png"`, "Open this image with an image-reading tool before using it."].join("\n");
  const [first, second, third] = [await attach(), await attach(), await attach()];
  const { turnId } = await w.must<{ turnId: string }>(w.operate("ada", "AGENT_PROMPT", mine, { chatId, prompt: "", attachments: [first] }));
  await vi.waitFor(() => expect(w.told).toHaveLength(1), { timeout: 5_000 });
  expect(await w.must(w.operate("ada", "AGENT_STEER", mine, { chatId, turnId, prompt: "", attachments: [second] }))).toEqual({ state: "steered" });
  // One that waits, also over a restart: it stands in the computer's own database.
  expect(await w.must(w.operate("ada", "AGENT_PROMPT", mine, { chatId, prompt: "", attachments: [third] }))).toEqual({ state: "queued", ahead: 0 });
  expect(await w.must(w.read("ada", "chats.queue", mine, { chatId }))).toMatchObject({ waiting: [{ text: "", cut: false }] });
  w.running.get([...w.running.keys()][0]!)!("end_turn");
  await vi.waitFor(() => expect(w.told).toEqual([first, second, third].map(named)), { timeout: 5_000 });
  const said = await w.must<{ entries: { kind: string; text?: string }[] }>(w.read("ada", "messages.window", mine, { chatId }));
  expect(said.entries.filter(entry => entry.kind === "user").map(entry => entry.text)).toEqual(["", "", ""]);
  for (const attachments of [undefined, []]) for (const [operation, more] of [["AGENT_PROMPT", {}], ["AGENT_STEER", { turnId }]] as const)
    expect(await w.operate("ada", operation, mine, { chatId, prompt: "", ...(attachments && { attachments }), ...more })).toMatchObject({ ok: false });
}, 60_000);

it("keeps the files of a waiting message when it is changed or given to the running turn, also by an app that knows no files", async () => {
  const w = await agentWorld(), mine = await w.workspace("ada"), chatId = await w.chat("ada", mine);
  const attach = async (name: string) => {
    const { attachmentId, piece } = fileOf(PNG, { name });
    await w.must(w.operate("ada", "chats.attach", mine, piece()));
    return attachmentId;
  };
  const queue = async () => (await w.must<{ waiting: { text: string; sender: { operationId: string } }[] }>(w.read("ada", "chats.queue", mine, { chatId }))).waiting;
  const waiting = async () => {
    const all = await queue(), operationIds = all.map(message => message.sender.operationId);
    const { messages } = await w.must<MessageAttachments>(w.read("ada", "chats.attachments", mine, { operationIds }));
    return all.map(({ text, sender }) => [text, ...messages.find(message => message.operationId === sender.operationId)?.files.map(file => file.name) ?? []]);
  };
  const change = async (params: Record<string, unknown>) => w.must(w.operate("ada", "AGENT_PROMPT", mine, { chatId, replaces: (await queue())[0]!.sender.operationId, ...params }));
  const { turnId } = await w.must<{ turnId: string }>(w.operate("ada", "AGENT_PROMPT", mine, { chatId, prompt: "go" }));
  await vi.waitFor(() => expect(w.told).toHaveLength(1), { timeout: 5_000 });
  const [one, two, three] = [await attach("one.png"), await attach("two.png"), await attach("three.png")];
  await w.must(w.operate("ada", "AGENT_PROMPT", mine, { chatId, prompt: "Look at these", attachments: [one, two] }));
  // Other words alone say nothing about its files.
  expect(await change({ prompt: "Look at them" })).toEqual({ state: "queued", ahead: 0 });
  expect(await waiting()).toEqual([["Look at them", "one.png", "two.png"]]);
  // An app that knows files says which ones are left, and what came to them.
  await change({ prompt: "Look at them", attachments: [two, three] });
  expect(await waiting()).toEqual([["Look at them", "two.png", "three.png"]]);
  expect(await w.must(w.operate("ada", "chats.detach", mine, { attachmentId: one }))).toEqual({ attachmentId: one, detached: true });
  expect(await w.operate("ada", "AGENT_PROMPT", mine, { chatId, replaces: (await queue())[0]!.sender.operationId, prompt: "Look", attachments: [one] }))
    .toMatchObject({ ok: false, error: { code: "attachment-missing" } });
  await change({ prompt: "", attachments: [three] });
  expect(await waiting()).toEqual([["", "three.png"]]);

  // Whoever gives it to the running turn needn't know what is in it.
  const [{ sender: { operationId } }] = await queue() as [Awaited<ReturnType<typeof queue>>[number]];
  expect(await w.must(w.operate("ada", "AGENT_STEER", mine, { chatId, turnId, prompt: "", replaces: operationId, attachments: [] }))).toEqual({ state: "steered" });
  expect(w.told[1]).toContain(`Path: "${folder}/${three}/three.png"`);
  expect(await queue()).toEqual([]);
  const said = await w.must<{ entries: { kind: string; sender?: { operationId: string } }[] }>(w.read("ada", "messages.window", mine, { chatId }));
  expect(said.entries.filter(entry => entry.kind === "user").at(-1)!.sender!.operationId).toBe(operationId);
  expect(await w.must(w.read("ada", "chats.attachments", mine, { operationIds: [operationId] }))).toMatchObject({ messages: [{ operationId, files: [expect.objectContaining({ name: "three.png" })] }] });

  // All of them taken out, and the words stay.
  await w.must(w.operate("ada", "AGENT_PROMPT", mine, { chatId, prompt: "And this", attachments: [two] }));
  await change({ prompt: "And this", attachments: [] });
  expect(await waiting()).toEqual([["And this"]]);
}, 60_000);

it("sends no message whose file was taken away while its computer looked for the agent", async () => {
  const w = await agentWorld(), mine = await w.workspace("ada"), chatId = await w.chat("ada", mine), { attachmentId, piece } = fileOf(PNG);
  await w.must(w.operate("ada", "chats.attach", mine, piece()));
  const { port } = (w.services.adapter as unknown as { deps: { port: { agentAvailable(chatId: string): Promise<boolean> } } }).deps;
  vi.spyOn(port, "agentAvailable").mockImplementationOnce(async () => (await w.must<{ detached: boolean }>(w.operate("ada", "chats.detach", mine, { attachmentId }))).detached);
  expect(await w.operate("ada", "AGENT_PROMPT", mine, { chatId, prompt: "Look", attachments: [attachmentId] })).toMatchObject({ ok: false, error: { code: "attachment-missing" } });
  expect([w.told, w.db.prepare("SELECT * FROM host_prompt_queue").all()]).toEqual([[], []]);
}, 60_000);

/** A chat in which people send files, each message with a turn of its own, and go on from an earlier message. */
async function backWorld() {
  const w = await agentWorld(), mine = await w.workspace("ada"), chatId = await w.chat("ada", mine);
  await w.share("ada", mine, "shared", ["ben"]);
  type Name = "ada" | "ben";
  const attach = async (who: Name, name: string) => {
    const { attachmentId, piece } = fileOf(PNG, { name });
    await w.must(w.operate(who, "chats.attach", mine, piece()));
    return attachmentId;
  };
  /** As an app reads it that knows of going back. */
  const people = async () => {
    const principal = w.principals.ada, destination = { kind: "workspace", hostId: principal.hostId, workspaceId: mine };
    const read = w.services.adapter.read(principal, { principal, operation: "messages.window", destination, params: { chatId } }, false, undefined, true);
    return (await w.must<{ entries: { seq: number; kind: string; text?: string; sender?: { operationId: string } }[] }>(read)).entries.filter(entry => entry.kind === "user");
  };
  const files = async (operationId: string) => (await w.must<MessageAttachments>(w.read("ada", "chats.attachments", mine, { operationIds: [operationId] }))).messages[0]?.files.map(file => file.name) ?? [];
  /** The person's message with this number on, and everything after it. */
  const at = (seq: number) => ({ from: seq, lastPrompt: w.db.prepare("SELECT MAX(seq) FROM host_transcript WHERE chat_id = ? AND kind = 'user'").pluck().get(chatId) as number });
  /** Sends one, lets its turn end, and says what stands in the chat for it. */
  const turn = async (who: Name, params: Record<string, unknown>) => {
    const before = w.told.length;
    expect(await w.must(w.operate(who, "AGENT_PROMPT", mine, { chatId, ...params }))).toMatchObject({ state: "started" });
    await vi.waitFor(() => expect(w.told).toHaveLength(before + 1), { timeout: 5_000 });
    for (const end of w.running.values()) end("end_turn");
    await vi.waitFor(() => expect(w.db.prepare("SELECT 1 FROM host_transcript_turns").get()).toBeUndefined(), { timeout: 5_000 });
    const { seq, sender } = (await people()).at(-1)!;
    return { seq, operationId: sender!.operationId, told: w.told.at(-1)!, files: await files(sender!.operationId) };
  };
  return { ...w, mine, chatId, attach, people, files, at, turn };
}

it("keeps the files of a sent message that another takes the place of, unless an app says which are left", async () => {
  const w = await backWorld(), [one, two, three] = [await w.attach("ada", "one.png"), await w.attach("ada", "two.png"), await w.attach("ada", "three.png")];
  const first = await w.turn("ada", { prompt: "Look", attachments: [one, two] });
  // An app that knows no files says nothing of them.
  const second = await w.turn("ada", { prompt: "Look again", rewinds: w.at(first.seq) });
  expect(second.files).toEqual(["one.png", "two.png"]);
  expect(second.told).toMatch(/^Look again\n\nAttached file: "one\.png"[^]*Attached file: "two\.png"/);
  expect((await w.turn("ada", { prompt: "And this", rewinds: w.at(second.seq), attachments: [two, three] })).files).toEqual(["two.png", "three.png"]);
  const alone = await w.turn("ada", { prompt: "", rewinds: w.at((await w.people()).at(-1)!.seq), attachments: [three] });
  expect([alone.files, alone.told.startsWith('Attached file: "three.png"')]).toEqual([["three.png"], true]);
  expect(await w.turn("ada", { prompt: "Only words", rewinds: w.at(alone.seq), attachments: [] })).toMatchObject({ files: [], told: "Only words" });
  expect((await w.people()).map(entry => entry.text)).toEqual(["Only words"]);
  // What was taken back keeps its own: they stay on the computer, as its words do.
  expect(await w.files(first.operationId)).toEqual(["one.png", "two.png"]);
  expect(await w.must(w.operate("ada", "chats.detach", w.mine, { attachmentId: one }))).toEqual({ attachmentId: one, detached: false });
}, 60_000);

it("lets the workspace's owner change somebody else's message with its files, and nobody else", async () => {
  const w = await backWorld(), [hers, his] = [await w.attach("ada", "hers.png"), await w.attach("ben", "his.png")];
  const first = await w.turn("ada", { prompt: "Hers", attachments: [hers] }), second = await w.turn("ben", { prompt: "His", attachments: [his] });
  const denied = { ok: false, error: { code: "turn-not-owned" } }, missing = { ok: false, error: { code: "attachment-missing" } };
  const edit = (who: "ada" | "ben", seq: number, attachments?: string[]) => w.operate(who, "AGENT_PROMPT", w.mine, { chatId: w.chatId, prompt: "x", rewinds: w.at(seq), ...(attachments && { attachments }) });
  for (const files of [undefined, [hers]]) expect(await edit("ben", first.seq, files)).toMatchObject(denied);
  // Only what that message had counts beside one's own.
  expect(await edit("ben", second.seq, [his, hers])).toMatchObject(missing);
  expect(await edit("ada", first.seq, [his])).toMatchObject(missing);
  expect((await w.people()).map(entry => entry.text)).toEqual(["Hers", "His"]);
  const changed = await w.turn("ada", { prompt: "Mine now", rewinds: w.at(second.seq), attachments: [his, hers] });
  expect(changed.files).toEqual(["his.png", "hers.png"]);
  expect((await w.turn("ada", { prompt: "Again", rewinds: w.at(changed.seq) })).files).toEqual(["his.png", "hers.png"]);
}, 60_000);

it("takes nothing back when the new message can't have its files", async () => {
  const w = await backWorld(), picture = await w.attach("ada", "one.png"), first = await w.turn("ada", { prompt: "Look", attachments: [picture] });
  const edit = (attachments?: string[]) => w.operate("ada", "AGENT_PROMPT", w.mine, { chatId: w.chatId, prompt: "x", rewinds: w.at(first.seq), ...(attachments && { attachments }) });
  expect(await edit([picture, randomUUID()])).toMatchObject({ ok: false, error: { code: "attachment-missing" } });
  w.db.exec("CREATE TEMP TRIGGER full BEFORE INSERT ON host_prompt_attachments BEGIN SELECT RAISE(ABORT, 'full'); END");
  expect(await edit()).toMatchObject({ ok: false });
  w.db.exec("DROP TRIGGER full");
  expect([(await w.people()).map(entry => entry.text), w.db.prepare("SELECT * FROM host_chat_rewinds").all(), w.told.length]).toEqual([["Look"], [], 1]);
  // A turn that was taken back comes back with its files.
  const { rewindId } = await w.must<{ rewindId: string }>(w.operate("ada", "chats.rewind", w.mine, { chatId: w.chatId, at: w.at(first.seq) }));
  await w.must(w.operate("ada", "chats.detach", w.mine, { attachmentId: picture }));
  expect(await w.must(w.operate("ada", "chats.undoRewind", w.mine, { chatId: w.chatId, rewindId }))).toEqual({ state: "undone" });
  expect(await w.must(w.read("ada", "chats.attachment", w.mine, { attachmentId: picture, offset: 0, maxBytes: 100 }))).toMatchObject({ base64: PNG.toString("base64") });
}, 60_000);

it("shows a file's name to everybody who can open the chat, and its content to nobody else", async () => {
  const w = await agentWorld(), mine = await w.workspace("ada"), chatId = await w.chat("ada", mine), { attachmentId, piece } = fileOf(PNG);
  await w.must(w.operate("ada", "chats.attach", mine, piece()));
  await w.must(w.operate("ada", "AGENT_PROMPT", mine, { chatId, prompt: "Look", attachments: [attachmentId] }));
  await vi.waitFor(() => expect(w.told).toHaveLength(1), { timeout: 5_000 });
  const operationId = w.db.prepare("SELECT operation_id FROM host_prompt_attachments").pluck().get() as string;
  const names = (id = mine) => w.read("ben", "chats.attachments", id, { operationIds: [operationId] });
  const content = (id = mine) => w.read("ben", "chats.attachment", id, { attachmentId, offset: 0, maxBytes: 100 });
  const chat = () => w.read("ben", "messages.window", mine, { chatId });
  // Not shared with them: the chat isn't there, nor anything of it.
  for (const read of [chat, names, content]) expect(await read()).toMatchObject({ ok: false, reason: "unknown-workspace" });
  // From a workspace of their own they find nothing either.
  const theirs = await w.workspace("ben");
  expect(await w.must(names(theirs))).toEqual({ messages: [] });
  expect(await content(theirs)).toMatchObject({ ok: false, error: { code: "attachment-missing" } });

  await w.share("ada", mine, "shared", ["ben"]);
  expect(await w.must(chat())).toMatchObject({ entries: [{ kind: "user", text: "Look" }] });
  expect(await w.must(names())).toEqual({ messages: [{ operationId, files: [{ attachmentId, name: "plan.png", mimeType: "image/png", size: PNG.length }] }] });
  expect(await w.must(content())).toMatchObject({ size: PNG.length, base64: PNG.toString("base64") });

  // Zeros gives nobody "Run agent" without "Read". Who loses it loses the chat as well, so no name is left to show.
  expect(RemoteDirectorySchema.safeParse({ ...w.plane.facts, members: [w.member("ben", { projects: [{ ...w.member("ben").projects[0]!, capabilities: ["run-agent"] }] })] }).success).toBe(false);
  const { projects } = w.member("ben");
  w.plane.publish({ members: [w.member("ada", { fullTerminal: true }), w.member("ben", { projects: [{ ...projects[0]!, capabilities: EVERYTHING.filter(right => right !== "read" && right !== "run-agent") }] })] });
  await w.heard();
  for (const read of [chat, names, content]) expect(await read()).toMatchObject({ ok: false, reason: "unknown-workspace" });
  expect(await w.operate("ben", "chats.attach", mine, fileOf(PNG).piece())).toMatchObject({ ok: false });
}, 60_000);
