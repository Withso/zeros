import { createHash } from "node:crypto";
import { operationEnvironment } from "../../sharing/operation-environment";
import { cp, mkdir, readFile, readdir, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ATTACHMENT_CHUNK_BYTES } from "@zeros/protocol/attachment-policy";
import { AttachmentBudget } from "../attachments";
import { WorkspaceService } from "../service";
import { repositoryFixture } from "./repository-fixture";

const services: WorkspaceService[] = [];
afterEach(async () => { vi.useRealTimers(); for (const service of services.splice(0)) await service.dispose(); });
async function fixture(attachmentBudget?: AttachmentBudget) {
  const fixture = await repositoryFixture();
  const service = await WorkspaceService.open(fixture.scope, fixture.state, { attachmentBudget, watch: false, lookupPr: async () => ({ prNumber: null, prState: null, prUrl: null }) });
  services.push(service);
  const args = { workspaceId: fixture.scope.workspace.id, cwd: fixture.root, attachmentId: "a", filename: "clip.mp4", mimeType: "video/mp4", uploadId: "upload-a", totalBytes: 3, offset: 0, base64: "" };
  return { ...fixture, service, args };
}
it("admits 500 MB transfers without allocating the file and never exposes incomplete bytes in the checkout", async () => {
  const { service, args, root, state } = await fixture();
  expect(await service.handle("attachment.write", { ...args, totalBytes: 500_000_000 })).toMatchObject({ pending: true, bytes: 0 });
  expect(await readdir(root)).not.toContain(".context");
  const files = await readdir(join(state, "attachment-uploads"));
  expect(files).toHaveLength(1);
  expect((await stat(join(state, "attachment-uploads", files[0]))).size).toBe(0);
  await expect(service.handle("attachment.write", { ...args, uploadId: "too-big", totalBytes: 500_000_001 })).rejects.toThrow(/500 MB/);
  await service.handle("attachment.write", { ...args, abort: true });
  expect(await readdir(join(state, "attachment-uploads"))).toEqual([]);
});
it("publishes complete original bytes, resolves metadata, and does not overwrite another attachment", async () => {
  const { service, args, root, state } = await fixture();
  expect(await service.handle("attachment.write", args)).toMatchObject({ pending: true });
  await service.handle("attachment.write", { ...args, base64: "AQI=" });
  expect(await readdir(root)).not.toContain(".context");
  const result = await service.handle("attachment.write", { ...args, offset: 2, base64: "Aw==" });
  expect(result).toMatchObject({ bytes: 3, relativePath: ".context/attachments/a/clip.mp4", absolutePath: join(root, ".context/attachments/a/clip.mp4") });
  expect(await readFile(join(root, ".context/attachments/a/clip.mp4"))).toEqual(Buffer.from([1, 2, 3]));
  expect(await readdir(join(state, "attachment-uploads"))).toEqual([]);
  expect(await service.handle("attachment.write", { ...args, resolve: true })).toMatchObject({ ...result as object, skipped: true });
  await expect(service.handle("attachment.write", { ...args, uploadId: "conflict", base64: "BAUG" })).rejects.toThrow(/exists|conflict|different/i);
  expect(await readFile(join(root, ".context/attachments/a/clip.mp4"))).toEqual(Buffer.from([1, 2, 3]));
});
it("validates chunk sizes, offsets, identity and path ownership before writing", async () => {
  const { service, args, root, directory } = await fixture();
  for (const invalid of [{ totalBytes: -1 }, { offset: 1 }, { attachmentId: "../bad" }, { nativeSourceId: "local-file" }, { base64: "!notbase64" },
    { totalBytes: ATTACHMENT_CHUNK_BYTES + 1, base64: Buffer.alloc(ATTACHMENT_CHUNK_BYTES + 1).toString("base64") }, { cwd: directory }, { workspaceId: "foreign" }])
    await expect(service.handle("attachment.write", { ...args, ...invalid })).rejects.toThrow();
  await writeFile(join(directory, "outside"), "unchanged");
  await symlink(directory, join(root, ".context"));
  await expect(service.handle("attachment.write", { ...args, base64: "AQID" })).rejects.toThrow();
  expect(await readFile(join(directory, "outside"), "utf8")).toBe("unchanged");
});
it("cleans partial files on worker disposal and accepts a real empty attachment", async () => {
  const { service, args, root, state } = await fixture();
  const result = await service.handle("attachment.write", { ...args, uploadId: "empty", attachmentId: "empty", totalBytes: 0 });
  expect(result).toMatchObject({ bytes: 0, relativePath: ".context/attachments/empty/clip.mp4" });
  expect((await stat(join(root, ".context/attachments/empty/clip.mp4"))).size).toBe(0);
  await service.handle("attachment.write", args);
  await service.dispose();
  expect(await readdir(join(state, "attachment-uploads"))).toEqual([]);
});
it("can retry after temporary storage becomes available without restarting the worker", async () => {
  const { service, args, root, state } = await fixture();
  const temporary = join(state, "attachment-uploads");
  await writeFile(temporary, "unavailable");
  await expect(service.handle("attachment.write", { ...args, base64: "AQID" })).rejects.toThrow();
  await rm(temporary);
  await expect(service.handle("attachment.write", { ...args, base64: "AQID" })).resolves.toMatchObject({ bytes: 3 });
  expect(await readFile(join(root, ".context/attachments/a/clip.mp4"))).toEqual(Buffer.from([1, 2, 3]));
  expect(await readdir(temporary)).toEqual([]);
});
it("refuses redirected attachment storage that the cloud checkpoint cannot retain", async () => {
  const { service, args, root, state } = await fixture();
  const redirected = join(root, "ignored-store");
  await mkdir(redirected);
  await symlink(redirected, join(root, ".context"));
  await expect(service.handle("attachment.write", { ...args, base64: "AQID" })).rejects.toThrow(/symbolic links/);
  expect(await readdir(join(state, "attachment-uploads"))).toEqual([]);
  await writeFile(join(redirected, "attachments/a/clip.mp4"), "saved");
  await expect(service.handle("attachment.write", { ...args, resolve: true })).rejects.toThrow(/symbolic links/);
});

const sha256 = createHash("sha256").update(Buffer.from([1, 2, 3])).digest("hex");
it("resumes the same person's partial after reconnect without letting another writer or legacy abort touch it", async () => {
  const { service, args, root } = await fixture();
  const send = (userId: string, fields: Record<string, unknown>) =>
    operationEnvironment.run({ git: {}, zeros: {}, requester: { userId } }, () =>
      service.handle("attachment.write", { ...args, base64: undefined, ...fields }));
  const probe = { resume: { sha256, probe: true } };
  expect(await send("a", probe)).toMatchObject({ pending: true, bytes: 0 });
  await send("a", { resume: { sha256, chunk: "AQI=" } });
  await expect(send("b", probe)).rejects.toThrow();
  await expect(send("b", { abort: true, base64: "" })).rejects.toThrow();
  await expect(send("a", { resume: { sha256: "a".repeat(64), probe: true } })).rejects.toThrow();
  await expect(send("a", { ...probe, totalBytes: 4 })).rejects.toThrow();
  expect(await send("a", probe)).toMatchObject({ pending: true, bytes: 2 });
  expect(await send("a", { offset: 2, resume: { sha256, chunk: "Aw==" } })).toMatchObject({ bytes: 3 });
  expect(await readFile(join(root, ".context/attachments/a/clip.mp4"))).toEqual(Buffer.from([1, 2, 3]));
});

it("checks the bytes on disk before publishing and cleans a failed transfer", async () => {
  const { service, args, root, state } = await fixture();
  const send = (offset: number, chunk: string) => service.handle("attachment.write", { ...args, base64: undefined, offset, resume: { sha256, chunk } });
  await send(0, "AQI=");
  const dir = join(state, "attachment-uploads");
  await writeFile(join(dir, (await readdir(dir))[0]), "xx");
  await expect(send(2, "Aw==")).rejects.toThrow(/checksum/i);
  expect(await readdir(dir)).toEqual([]);
  expect(await readdir(root)).not.toContain(".context");
});

it("refuses malformed or mixed requests and keeps the existing transfer cap and abort cleanup", async () => {
  const { service, args, state } = await fixture();
  const send = (fields: Record<string, unknown>) =>
    service.handle("attachment.write", { ...args, base64: undefined, resume: { sha256, chunk: "AQ==" }, ...fields });
  for (const invalid of [{ base64: "AQ==" }, { totalBytes: 500_000_001 }, { resume: { sha256: "bad", probe: true } },
    { resume: { sha256, probe: true, chunk: "AQ==" } }, { resume: { sha256, chunk: "" } }])
    await expect(send(invalid)).rejects.toThrow();
  for (const uploadId of ["one", "two", "three", "four"]) await send({ uploadId });
  await expect(send({ uploadId: "five" })).rejects.toThrow(/Too many/);
  await send({ uploadId: "one", resume: { sha256 }, abort: true });
  expect(await readdir(join(state, "attachment-uploads"))).toHaveLength(3);
  expect(await send({ uploadId: "five" })).toMatchObject({ bytes: 1 });
});

it("recovers a lost final reply only for the same owner, upload and verified bytes", async () => {
  const { service, args, root } = await fixture();
  const send = (userId: string, fields: Record<string, unknown>) =>
    operationEnvironment.run({ git: {}, zeros: {}, requester: { userId } }, () =>
      service.handle("attachment.write", { ...args, base64: undefined, ...fields }));
  const probe = { resume: { sha256, probe: true } };
  const last = { offset: 2, resume: { sha256, chunk: "Aw==" } };
  await send("a", { resume: { sha256, chunk: "AQI=" } });
  const completed = await send("a", last);
  expect(await send("a", probe)).toEqual(completed);
  expect(await send("a", last)).toEqual(completed);
  await expect(send("b", probe)).rejects.toThrow();
  await expect(send("b", last)).rejects.toThrow();
  await expect(send("a", { ...probe, attachmentId: "another" })).rejects.toThrow();
  await expect(send("a", { ...last, resume: { sha256, chunk: "BA==" } })).rejects.toThrow();
  const path = join(root, ".context/attachments/a/clip.mp4");
  await writeFile(path, Buffer.from([1, 2, 4]));
  await expect(send("a", probe)).rejects.toThrow();
  await expect(send("a", last)).rejects.toThrow();
  expect(await readFile(path)).toEqual(Buffer.from([1, 2, 4]));
});

it("bounds completed receipts by count and time without removing saved files", async () => {
  const { service, args, root } = await fixture();
  const send = (n: number, probe = false) => service.handle("attachment.write", {
    ...args, attachmentId: "item-" + n, uploadId: "id-" + n, base64: undefined,
    resume: { sha256, ...(probe ? { probe: true } : { chunk: "AQID" }) },
  });
  for (let i = 0; i <= 64; i++) await send(i);
  expect(await send(0, true)).toMatchObject({ pending: true, bytes: 0 });
  expect(await send(64, true)).toMatchObject({ bytes: 3 });
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 300_001);
  try { expect(await send(64, true)).toMatchObject({ pending: true, bytes: 0 }); }
  finally { clock.mockRestore(); }
  expect(await readFile(join(root, ".context/attachments/item-64/clip.mp4"))).toEqual(Buffer.from([1, 2, 3]));
});

it("releases active slots after five minutes while preserving checked uploads", async () => {
  const { service, args, state } = await fixture();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const send = (fields: Record<string, unknown>) => service.handle("attachment.write", {
    ...args, base64: undefined, resume: { sha256, chunk: "AQ==" }, ...fields,
  });
  await service.handle("attachment.write", { ...args, uploadId: "legacy", base64: "AQ==" });
  for (const uploadId of ["one", "two", "three"]) await send({ uploadId });
  await vi.advanceTimersByTimeAsync(300_000);
  await send({ uploadId: "four" });
  await expect(service.handle("attachment.write", { ...args, uploadId: "legacy", offset: 1, base64: "Ag==" })).rejects.toThrow(/offset/);
  const probe = { uploadId: "one", resume: { sha256, probe: true } };
  expect(await send(probe)).toMatchObject({ bytes: 1 });
  await send({ uploadId: "one", resume: { sha256 }, abort: true });
  expect(await send(probe)).toMatchObject({ bytes: 0 });
  expect(await readdir(join(state, "attachment-uploads"))).toHaveLength(3);
});

it("evicts the oldest of 32 kept partials by last chunk, ignoring probes", async () => {
  const { service, args, state } = await fixture();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const send = (id: number, offset = 0, probe = false) => service.handle("attachment.write", {
    ...args, uploadId: "id-" + id, base64: undefined, offset, resume: { sha256, ...(probe ? { probe: true } : { chunk: "AQ==" }) },
  });
  for (let i = 0; i < 32; i++) {
    await send(i);
    if (i % 4 === 3) await vi.advanceTimersByTimeAsync(300_000);
  }
  await send(0, 1);
  expect(await send(1, 0, true)).toMatchObject({ bytes: 1 });
  await send(32);
  expect(await send(1, 0, true)).toMatchObject({ bytes: 0 });
  expect(await send(0, 0, true)).toMatchObject({ bytes: 2 });
  expect(await send(2, 0, true)).toMatchObject({ bytes: 1 });
  expect(await readdir(join(state, "attachment-uploads"))).toHaveLength(32);
});

it("shares the byte cap across repositories and frees space on finish and abort", async () => {
  const budget = new AttachmentBudget(4);
  const a = await fixture(budget), b = await fixture(budget);
  const send = ({ service, args }: typeof a, uploadId: string, fields: Record<string, unknown> = {}) =>
    service.handle("attachment.write", { ...args, uploadId, base64: undefined, resume: { sha256, chunk: "AQI=" }, ...fields });
  const probe = { resume: { sha256, probe: true } };
  await send(a, "old");
  await send(b, "new");
  expect(await send(a, "old", probe)).toMatchObject({ bytes: 2 });
  await send(b, "another");
  expect(await send(a, "old", probe)).toMatchObject({ bytes: 0 });
  expect(await readdir(join(a.state, "attachment-uploads"))).toEqual([]);
  expect(await send(b, "new", probe)).toMatchObject({ bytes: 2 });
  await send(b, "another", { resume: { sha256 }, abort: true });
  await send(b, "new", { offset: 2, resume: { sha256, chunk: "Aw==" } });
  expect(await readdir(join(b.state, "attachment-uploads"))).toEqual([]);
  await Promise.all([send(a, "one"), send(b, "two")]);
  expect(await send(a, "one", probe)).toMatchObject({ bytes: 2 });
  expect(await send(b, "two", probe)).toMatchObject({ bytes: 2 });
});

it("honors the wall clock deadline even when the expiry timer has not fired", async () => {
  const { service, args, state } = await fixture();
  const send = (fields: Record<string, unknown>) => service.handle("attachment.write", {
    ...args, base64: undefined, resume: { sha256, chunk: "AQ==" }, ...fields,
  });
  await send({});
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 60 * 60_000);
  try {
    expect(await send({ resume: { sha256, probe: true } })).toMatchObject({ bytes: 0 });
    await send({});
    await send({ abort: true, totalBytes: undefined, resume: { sha256 } });
    await expect.poll(() => readdir(join(state, "attachment-uploads"))).toEqual([]);
  } finally { clock.mockRestore(); }
});

it("clears every abandoned partial before admission and leaves other files and links alone", async () => {
  const { service, args, state } = await fixture();
  const dir = join(state, "attachment-uploads");
  await mkdir(dir);
  for (let n = 0; n < 130; n++)
    await writeFile(join(dir, `upload-00000000-0000-4000-8000-${String(n).padStart(12, "0")}.part`), "old");
  await writeFile(join(dir, "other.part"), "keep");
  const link = "upload-99999999-0000-4000-8000-000000000000.part";
  await symlink("other.part", join(dir, link));
  await service.handle("attachment.write", { ...args, base64: "AQ==" });
  const files = await readdir(dir);
  expect(files).toHaveLength(3);
  expect(await readFile(join(dir, link), "utf8")).toBe("keep");
});

it("keeps the accepted prefix and original expiry when a later chunk cannot fit", async () => {
  const { service, args, state } = await fixture(new AttachmentBudget(2));
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const send = (offset: number, chunk?: string) => service.handle("attachment.write", {
    ...args, base64: undefined, offset, resume: { sha256, ...(chunk ? { chunk } : { probe: true }) },
  });
  await send(0, "AQI=");
  await vi.advanceTimersByTimeAsync(23 * 60 * 60_000);
  await expect(send(2, "Aw==")).rejects.toThrow(/space/);
  expect(await send(0)).toMatchObject({ pending: true, bytes: 2 });
  const dir = join(state, "attachment-uploads");
  expect(await readFile(join(dir, (await readdir(dir))[0]))).toEqual(Buffer.from([1, 2]));
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(await send(0)).toMatchObject({ pending: true, bytes: 0 });
});

it("charges a failed eviction, tries the next oldest and retries deletion on later pressure", async () => {
  const budget = new AttachmentBudget(4);
  const a = await fixture(budget), b = await fixture(budget);
  const send = ({ service, args }: typeof a, uploadId: string, probe = false) =>
    service.handle("attachment.write", { ...args, uploadId, base64: undefined,
      resume: { sha256, ...(probe ? { probe: true } : { chunk: "AQI=" }) } });
  await send(a, "first");
  await send(b, "second");
  const dir = join(a.state, "attachment-uploads");
  await rename(dir, dir + "-away");
  await mkdir(dir);
  await send(b, "third");
  expect(await send(b, "second", true)).toMatchObject({ bytes: 0 });
  expect(await readdir(dir + "-away")).toHaveLength(1);
  await rm(dir, { recursive: true });
  await rename(dir + "-away", dir);
  await send(b, "fourth");
  expect(await readdir(dir)).toEqual([]);
  expect(await send(b, "third", true)).toMatchObject({ bytes: 2 });
  expect(await send(b, "fourth", true)).toMatchObject({ bytes: 2 });
});

describe("when a started machine replaces its home folder", () => {
  const whole = { base64: "AQID" }, bytes = Buffer.from([1, 2, 3]);
  /** The same files in other folders at the same paths; what is open stays with the old ones. */
  async function replaceHome({ directory, root, state }: Awaited<ReturnType<typeof fixture>>) {
    await mkdir(join(directory, "retired"));
    for (const path of [root, state]) {
      const old = join(directory, "retired", path === root ? "checkout" : "state");
      await rename(path, old);
      await cp(old, path, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    }
  }
  const saved = (root: string, id: string) => readFile(join(root, `.context/attachments/${id}/clip.mp4`));
  const part = async (state: string) => join(state, "attachment-uploads", (await readdir(join(state, "attachment-uploads")))[0]!);

  it("takes uploads before and after it", async () => {
    const f = await fixture();
    const send = (id: string) => f.service.handle("attachment.write", { ...f.args, ...whole, uploadId: id, attachmentId: id });
    await send("before");
    await replaceHome(f);
    for (const id of ["after", "later"]) expect(await send(id)).toMatchObject({ bytes: 3 });
    for (const id of ["before", "after", "later"]) expect(await saved(f.root, id)).toEqual(bytes);
    expect(await readdir(join(f.state, "attachment-uploads"))).toEqual([]);
  });

  it.each(["with", "without"])("goes on with an upload that began before it, %s a checksum", async checksum => {
    const f = await fixture();
    const send = (offset: number, chunk: string) => f.service.handle("attachment.write", { ...f.args, offset,
      ...(checksum === "with" ? { base64: undefined, resume: { sha256, chunk } } : { base64: chunk }) });
    await send(0, "AQ==");
    await replaceHome(f);
    expect(await send(1, "Ag==")).toMatchObject({ pending: true, bytes: 2 });
    expect(await send(2, "Aw==")).toMatchObject({ bytes: 3 });
    expect(await saved(f.root, "a")).toEqual(bytes);
    expect(await readdir(join(f.state, "attachment-uploads"))).toEqual([]);
  });

  it("removes the part of an upload that is given up after it", async () => {
    const f = await fixture();
    await f.service.handle("attachment.write", { ...f.args, base64: "AQI=" });
    await replaceHome(f);
    await f.service.handle("attachment.write", { ...f.args, abort: true });
    expect(await readdir(join(f.state, "attachment-uploads"))).toEqual([]);
  });

  it.each([
    ["of another size", async (path: string) => { await truncate(path, 1); }],
    ["behind a link", async (path: string) => { await rename(path, `${path}-kept`); await symlink(`${path}-kept`, path); }],
    ["gone", async (path: string) => { await rm(path); }],
  ] as const)("refuses to go on with a part that is %s, and takes the upload from its start", async (_name, change) => {
    const f = await fixture();
    await f.service.handle("attachment.write", { ...f.args, base64: "AQI=" });
    await replaceHome(f);
    await change(await part(f.state));
    await expect(f.service.handle("attachment.write", { ...f.args, offset: 2, base64: "Aw==" })).rejects.toThrow(/temporary file moved/);
    expect(await f.service.handle("attachment.write", { ...f.args, ...whole })).toMatchObject({ bytes: 3 });
    expect(await saved(f.root, "a")).toEqual(bytes);
  });

  it.each([
    ["a link in its place", (f: Awaited<ReturnType<typeof fixture>>, target: string) => symlink(target, join(f.state, "attachment-uploads")), "outside"],
    ["a link above it", async (f: Awaited<ReturnType<typeof fixture>>, target: string) => {
      await mkdir(join(target, "attachment-uploads"));
      await rm(f.state, { recursive: true }); await symlink(target, f.state);
    }, "outside"],
    ["a link above it into the checkout", async (f: Awaited<ReturnType<typeof fixture>>, target: string) => {
      await mkdir(join(target, "attachment-uploads"));
      await rm(f.state, { recursive: true }); await symlink(target, f.state);
    }, "checkout/inside"],
  ] as const)("still refuses %s, for a running upload and a new one", async (_name, redirect, to) => {
    const f = await fixture(), target = join(f.directory, to);
    await f.service.handle("attachment.write", { ...f.args, base64: "AQI=" });
    await replaceHome(f);
    await mkdir(target); await writeFile(join(target, "other"), "unchanged");
    await rm(join(f.state, "attachment-uploads"), { recursive: true });
    await redirect(f, target);
    await expect(f.service.handle("attachment.write", { ...f.args, offset: 2, base64: "Aw==" })).rejects.toThrow(/temporary storage/);
    await expect(f.service.handle("attachment.write", { ...f.args, ...whole, uploadId: "new", attachmentId: "new" })).rejects.toThrow(/temporary storage/);
    expect((await readdir(target, { recursive: true })).filter(name => name !== "attachment-uploads")).toEqual(["other"]);
    expect(await readdir(f.root)).not.toContain(".context");
  });
});
