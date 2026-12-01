import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ChatService } from "../chat-service";
import { SessionStore } from "../../sessions/session-store";
import { repositoryFixture } from "./repository-fixture";

const selection = { agentId: "codex", agentName: "Codex", model: "gpt", effort: "low", fast: false };

async function setup() {
  const { state, root, scope } = await repositoryFixture();
  const store = await SessionStore.open(state, scope.key);
  let service = new ChatService(store, scope, async () => {});
  const chat = (id: string, fields = {}) => store.upsert({ id, folder: root, createdAt: 100, updatedAt: 500, ...selection, title: "Original", ...fields });
  let sequence = 0;
  const entry = (id: string, fields: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ id, folder: root, writer: "mac-a", sequence: ++sequence, fields: Object.keys(fields), updatedAt: 1, ...fields, ...extra });
  const edit = (entries: Record<string, unknown>[]) =>
    service.handle("chats.edit", { chats: entries }) as Promise<{ outcomes: { status: string; revision?: number; refused?: string[] }[] }>;
  let current = store;
  const row = (id: string) => current.metadata(id)!.chat!;
  const reopen = async () => { current = await SessionStore.open(state, scope.key); service = new ChatService(current, scope, async () => {}); return current; };
  return { store, chat, entry, edit, row, reopen, state, root };
}

it("numbers every change to a chat row, keeps the number when nothing changed, and keeps it across a restart", async () => {
  const { store, chat, row, reopen } = await setup();
  await chat("c");
  expect(row("c").revision).toBe(1);
  await chat("c");
  expect(row("c").revision).toBe(1);
  await chat("c", { title: "Renamed", updatedAt: 600 });
  expect(row("c").revision).toBe(2);
  await store.applyChatEdit({ chatId: "c", version: "1", title: "From the control plane" } as never);
  expect(row("c").revision).toBe(3);
  await store.bind("c", "codex", "native-1");
  expect(row("c").revision).toBe(4);
  expect(store.list().chats[0]!.revision).toBe(4);
  await reopen();
  expect(row("c").revision).toBe(4);
});

it("keeps the revision when a worker that predates it rewrites the row without one", async () => {
  const { chat, row, reopen, state } = await setup();
  await chat("c");
  await chat("c", { title: "Two", updatedAt: 600 });
  await chat("c", { title: "Three", updatedAt: 700 });
  expect(row("c").revision).toBe(3);
  // The previous worker's upsert rebuilds the row from its own fields; the session's other fields survive.
  const directory = state, name = (await readdir(directory)).find(file => file.endsWith(".json"))!;
  const saved = JSON.parse(await readFile(join(directory, name), "utf8"));
  delete saved.chat.revision; saved.chat.title = "Old worker";
  await writeFile(join(directory, name), JSON.stringify(saved));
  await reopen();
  expect(row("c")).toMatchObject({ title: "Old worker", revision: 3 });
  const store = await reopen();
  await store.upsert({ ...row("c"), title: "Four", updatedAt: 800 });
  expect(row("c").revision).toBe(4);
});

it("applies only the named fields, whatever the row's time, and leaves a control-plane rename alone (finding 1)", async () => {
  const { store, chat, entry, edit, row } = await setup();
  await chat("c", { archived: false });
  await store.applyChatEdit({ chatId: "c", version: "1", title: "Durable rename", archived: true } as never);
  const result = await edit([entry("c", { effort: "max" }, { expect: { agentId: "codex", model: "gpt" } })]);
  expect(result.outcomes).toEqual([{ status: "applied", revision: 3 }]);
  expect(row("c")).toMatchObject({ title: "Durable rename", archived: true, effort: "max", updatedAt: 501, revision: 3 });
});

it("applies an edit sent with a slower clock (finding 2) and moves updatedAt forward", async () => {
  const { chat, entry, edit, row } = await setup();
  await chat("c", { updatedAt: 10_000 });
  await edit([entry("c", { title: "  Slow clock  " }, { updatedAt: 50 })]);
  expect(row("c")).toMatchObject({ title: "Slow clock", updatedAt: 10_001 });
  await edit([entry("c", { title: "Fast clock" }, { updatedAt: 20_000 })]);
  expect(row("c").updatedAt).toBe(20_000);
});

it("switches a pristine chat's provider as one selection and refuses it, alone, for an established chat (finding 4)", async () => {
  const { store, chat, entry, edit, row } = await setup();
  const claude = { agentId: "claude", agentName: "Claude", model: "opus", effort: "high", fast: false };
  await chat("pristine");
  await edit([entry("pristine", { title: "Renamed elsewhere" })]);
  expect((await edit([entry("pristine", claude, { expect: { agentId: "codex" } })])).outcomes[0]).toMatchObject({ status: "applied" });
  expect(row("pristine")).toMatchObject({ ...claude, title: "Renamed elsewhere" });

  await chat("established", { permissionMode: "plan", lastModeId: "plan" });
  await store.bind("established", "codex", "native-1");
  // The switch's own posture is refused with it; an unrelated pin still applies.
  const result = await edit([entry("established", { ...claude, permissionMode: "auto", lastModeId: "default", pinned: true }, { expect: { agentId: "codex" } })]);
  expect(result.outcomes[0]).toMatchObject({ status: "applied", refused: ["agentId", "agentName", "model", "effort", "fast", "permissionMode", "lastModeId"] });
  expect(row("established")).toMatchObject({ ...selection, permissionMode: "plan", lastModeId: "plan", pinned: true });
});

it("refuses a Fast toggle made against a model another device has since replaced (finding 4)", async () => {
  const { chat, entry, edit, row } = await setup();
  await chat("c", { model: "m1", effort: "low" });
  // Mac A picks a model with its configuration.
  await edit([entry("c", { model: "m2", effort: "high", fast: false }, { expect: { agentId: "codex" } })]);
  // Mac B, still showing m1, toggles Fast.
  const result = await edit([entry("c", { fast: true }, { expect: { agentId: "codex", model: "m1" } })]);
  expect(result.outcomes[0]).toMatchObject({ status: "applied", refused: ["fast"] });
  expect(row("c")).toMatchObject({ model: "m2", effort: "high", fast: false });
  // On the current model it applies alone.
  await edit([entry("c", { fast: true }, { expect: { agentId: "codex", model: "m2" } })]);
  expect(row("c")).toMatchObject({ model: "m2", effort: "high", fast: true });
});

it("settles each entry on its own, including malformed ones (findings 5 and 7)", async () => {
  const { store, chat, entry, edit, row } = await setup();
  await chat("a"); await chat("b"); await chat("gone");
  await store.delete("gone");
  const result = await edit([
    entry("a", { title: 5 }),
    entry("gone", { title: "Ghost" }),
    entry("never", { title: "Ghost" }),
    entry("b", { title: "Saved" }),
    entry("a", { sessionId: "x" }),
    entry("a", { additionalDirectories: ["/outside/the/workspace"] }),
    entry("a", { pinned: true }),
  ]);
  expect(result.outcomes.map(outcome => outcome.status)).toEqual(["invalid", "deleted", "unknown", "applied", "invalid", "invalid", "applied"]);
  expect(row("a").pinned).toBe(true);
  expect(row("b").title).toBe("Saved");
  expect(row("a").title).toBe("Original");
});

it("applies a writer's sequence once, however many edits came between, across a restart (finding 7)", async () => {
  const { chat, edit, row, reopen, root } = await setup();
  await chat("c");
  const first = { id: "c", folder: root, writer: "mac-a", sequence: 1, fields: ["title"], updatedAt: 600, title: "A" };
  await edit([first]);
  // Another Mac's 40 edits, then a few from other launches.
  for (let index = 1; index <= 40; index++)
    await edit([{ id: "c", folder: root, writer: "mac-b", sequence: index, fields: ["title"], updatedAt: 600, title: `B${index}` }]);
  for (let index = 1; index <= 5; index++)
    await edit([{ id: "c", folder: root, writer: `launch-${index}`, sequence: 1, fields: ["pinned"], updatedAt: 600, pinned: index % 2 === 0 }]);
  await edit([{ ...first, writer: "mac-b", sequence: 41, title: "B" }]);
  await reopen();
  const revision = row("c").revision;
  expect(await edit([first])).toEqual({ outcomes: [{ status: "already", revision }] });
  expect(row("c")).toMatchObject({ title: "B", revision });
});
