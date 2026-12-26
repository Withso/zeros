import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderBinding } from "@zeros/protocol/identities";
import { resetLoginShellPathForTests } from "../../agents/adapters/shared/login-shell-path";
import { closeState, insertWorkspace, setStateRootForTesting } from "../../git/state";
import type { HostAgentEvent } from "../adapter";
import { hostSessionGateway } from "../agent-gateway";
import { HOST_FAILED_TURN_TEXT, HOST_MODEL_RESET_TEXT, HostAgentSessions, type HostChatChoices, type HostSessionBindings } from "../agent-sessions";
import { CredentialTripwire } from "../credential-tripwire";

const windows = process.platform === "win32";
const fixture = new URL("./opencode-acp-fixture.mjs", import.meta.url);
let root: string;
const stops: Array<() => Promise<void>> = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-host-opencode-model-")));
  if (!windows) {
    const shell = path.join(root, "shell");
    await writeFile(shell, '#!/bin/sh\n/bin/cat "$0.path"\n');
    await chmod(shell, 0o755);
    await writeFile(`${shell}.path`, "/usr/bin:/bin\n");
    vi.stubEnv("SHELL", shell);
  }
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", path.join(root, "settings"));
  vi.stubEnv("ZEROS_DATA_DIR", path.join(root, "data"));
  setStateRootForTesting(path.join(root, "state"));
});

afterEach(async () => {
  await Promise.all(stops.splice(0).map(stop => stop()));
  closeState();
  setStateRootForTesting(null);
  resetLoginShellPathForTests();
  vi.unstubAllEnvs();
  await writable(root);
  await rm(root, { recursive: true, force: true });
});

/** The OpenCode adapter installs its permission defaults read-only; rm needs them writable again. */
async function writable(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const entry of await readdir(dir, { withFileTypes: true }))
    if (entry.isDirectory()) await writable(path.join(dir, entry.name));
}

/** The checkout and a pinned OpenCode runtime that answers as 2.4.4 does, through the real adapter and gateway. */
async function checkoutAndRuntime() {
  const checkout = path.join(root, "checkout");
  await mkdir(checkout, { recursive: true });
  await mkdir(path.join(root, "profile"), { recursive: true });
  insertWorkspace({
    id: "ws-1", organizationId: null, placement: "local", repoSlug: "repo", repoRoot: checkout, branch: "zeros/a", baseBranch: "main",
    path: checkout, status: "in-progress", createdAt: Date.now(), lastActiveAt: Date.now(), archivedAt: null, stashRef: null,
    prNumber: null, prState: null, prUrl: null, agentId: "fixture",
  });
  const executable = windows ? realpathSync.native(process.execPath) : path.join(root, "opencode");
  if (windows) await writeFile(path.join(checkout, "acp"), `import(${JSON.stringify(fixture.href)});\n`);
  else await writeFile(executable, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 2.4.4; exit 0; fi\nexec "${process.execPath}" "${fileURLToPath(fixture)}"\n`, { mode: 0o755 });
  const runtime = {
    provider: "opencode", source: "installed", executable, version: "2.4.4",
    sha256: createHash("sha256").update(await readFile(executable)).digest("hex"),
  } as const;
  return { checkout, runtime };
}

/** Bindings and choices as the host profile keeps them, across a restart of the host. */
function profileStores() {
  const bindings = new Map<string, ProviderBinding>();
  const choices = new Map<string, { modeId: string | null; modelId: string | null }>();
  const defaults = new Map<string, { session: string; modelId: string }>();
  const keptBindings: HostSessionBindings = {
    get: chatId => bindings.get(chatId) ?? null,
    set: (chatId, _provider, binding) => { bindings.set(chatId, binding); },
    clear: (chatId, _provider, binding) => { if (bindings.get(chatId) === binding) bindings.delete(chatId); },
  };
  const keptChoices: HostChatChoices = {
    get: chatId => choices.get(chatId) ?? { modeId: null, modelId: null },
    set: (chatId, choice) => { choices.set(chatId, { ...(choices.get(chatId) ?? { modeId: null, modelId: null }), ...choice }); },
    sessionDefault: {
      get: (chatId, session) => defaults.get(chatId)?.session === session ? defaults.get(chatId)!.modelId : null,
      set: (chatId, session, modelId) => { if (modelId) defaults.set(chatId, { session, modelId }); else defaults.delete(chatId); },
    },
  };
  return { bindings, choices, defaults, keptBindings, keptChoices };
}

type Call = { method: string; sessionId?: string; model?: string; configId?: string; value?: string };
const calls = async (checkout: string): Promise<Call[]> =>
  (await readFile(path.join(checkout, "calls.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Call);

/** A host's sessions on the real gateway and OpenCode adapter, keeping chats' bindings and choices in `stores`. */
function hostOn(checkout: string, runtime: Awaited<ReturnType<typeof checkoutAndRuntime>>["runtime"], stores: ReturnType<typeof profileStores>) {
  const published: HostAgentEvent[] = [];
  const sessions = new HostAgentSessions(events => hostSessionGateway({
    profileRoot: path.join(root, "profile"), privateRoots: () => [path.join(root, "profile"), checkout], events,
  }), () => runtime, event => published.push(event), undefined, undefined, new CredentialTripwire(() => {}),
  stores.keptBindings, () => {}, stores.keptChoices);
  stops.push(() => sessions.stop());
  const turn = async (prompt: string, chatId = "chat-1") => {
    const turnId = randomUUID();
    expect(sessions.start({ chatId, turnId, provider: "opencode", cwd: checkout, nativeWorkspaceId: "ws-1", prompt, authorize: () => true }))
      .toBe(true);
    await vi.waitFor(() => expect(published.some(event => event.kind === "done" && event.turnId === turnId)).toBe(true), { timeout: 15_000 });
    // Everything the turn said: the host's own notices and failure texts, then the provider's reply.
    return published.flatMap(event => event.turnId !== turnId ? []
      : event.kind === "text" ? [event.text]
      : event.kind === "update" && event.update.sessionUpdate === "agent_message_chunk" ? [event.update.text] : []).join("");
  };
  return { sessions, turn };
}

describe("an OpenCode chat's model on a host", () => {
  it("lists the models its session offers, sends the chosen one before the prompt, refuses unlisted ones, and keeps it through a host restart", async () => {
    const { checkout, runtime } = await checkoutAndRuntime();
    const stores = profileStores();
    const host = () => hostOn(checkout, runtime, stores);

    const first = host();
    // Nothing has listed OpenCode's models since this host started, so none can be chosen yet. Its modes are known, and Full access is only for who may use it.
    expect(await first.sessions.models("opencode")).toBeNull();
    expect(await first.sessions.chooseModel("chat-1", "opencode", "opencode/hy4-flash-free")).toBe("not-available");
    expect(await first.sessions.chooseMode("chat-1", "opencode", "bypass")).toBe("full-terminal");

    expect(await first.turn("hello")).toBe("Answered by opencode/big-pickle");
    expect(await first.sessions.models("opencode")).toEqual([
      { id: "opencode/big-pickle", name: "opencode/big-pickle" },
      { id: "opencode/deepseek-v4.1-flash-free", name: "opencode/deepseek-v4.1-flash-free" },
      { id: "opencode/hy4-flash-free", name: "opencode/hy4-flash-free" },
    ]);
    // A model the session doesn't offer is refused here and never reaches the provider.
    expect(await first.sessions.chooseModel("chat-1", "opencode", "nope/not-a-model")).toBe("invalid");
    expect(stores.choices.get("chat-1")?.modelId ?? null).toBeNull();
    expect(await first.sessions.chooseModel("chat-1", "opencode", "opencode/hy4-flash-free")).toBe("saved");

    expect(await first.turn("again")).toBe("Answered by opencode/hy4-flash-free");
    const sent = await calls(checkout);
    expect(sent.filter(call => call.method === "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "opencode/hy4-flash-free" }),
    ]);
    expect(sent.filter(call => call.method !== "session/set_config_option").map(call => call.method))
      .toEqual(["session/new", "session/prompt", "session/prompt"]);
    expect(sent.at(-1)).toMatchObject({ method: "session/prompt", model: "opencode/hy4-flash-free" });

    // Back to the default: the session moves to the model a new OpenCode session started on.
    expect(await first.sessions.chooseModel("chat-1", "opencode", null)).toBe("saved");
    expect(await first.turn("default")).toBe("Answered by opencode/big-pickle");
    expect(await first.sessions.chooseModel("chat-1", "opencode", "opencode/deepseek-v4.1-flash-free")).toBe("saved");
    expect(await first.turn("deepseek")).toBe("Answered by opencode/deepseek-v4.1-flash-free");
    await first.sessions.stop();
    const before = (await calls(checkout)).length;

    // A restarted host resumes the chat's provider session on the chat's model, before it has listed any.
    const second = host();
    expect(await second.sessions.models("opencode")).toBeNull();
    const resumed = await second.turn("after restart");
    expect(resumed).toBe("Answered by opencode/deepseek-v4.1-flash-free");
    expect((await calls(checkout)).slice(before).map(call => call.method))
      .toEqual([expect.stringMatching(/^session\/(resume|load)$/), "session/prompt"]);
    expect(await second.sessions.chooseModel("chat-1", "opencode", "nope/not-a-model")).toBe("invalid");
    expect(stores.choices.get("chat-1")?.modelId).toBe("opencode/deepseek-v4.1-flash-free");
    expect(await second.sessions.chooseModel("chat-1", "opencode", null)).toBe("saved");
    expect(await second.turn("return to the default after restart")).toBe("Answered by opencode/big-pickle");
  }, 90_000);

  it("checks a choice saved before a restart against the list the provider gives when its session opens", async () => {
    const { checkout, runtime } = await checkoutAndRuntime();
    const stores = profileStores();
    stores.choices.set("retired", { modeId: null, modelId: "opencode/retired-model" });
    stores.choices.set("listed", { modeId: null, modelId: "opencode/hy4-flash-free" });
    const host = hostOn(checkout, runtime, stores);

    // A model the provider no longer lists: the turn says so, runs on the default, and the choice is forgotten.
    expect(await host.turn("hello", "retired")).toBe(`${HOST_MODEL_RESET_TEXT}Answered by opencode/big-pickle`);
    expect(stores.choices.get("retired")?.modelId).toBeNull();
    // One it still lists is given to the new session before its first prompt.
    expect(await host.turn("hello", "listed")).toBe("Answered by opencode/hy4-flash-free");
    expect((await calls(checkout)).map(call => call.method === "session/set_config_option" ? `${call.configId}=${call.value}` : call.method)).toEqual([
      "session/new", "session/prompt", "session/new", "model=opencode/hy4-flash-free", "session/prompt",
    ]);

    // The account stops offering a model after the host listed it: the next session's own list decides, and the
    // model is never sent for the provider to refuse.
    await writeFile(path.join(checkout, "opencode-models.json"), JSON.stringify(["opencode/big-pickle", "opencode/deepseek-v4.1-flash-free"]));
    stores.choices.set("dropped", { modeId: null, modelId: "opencode/hy4-flash-free" });
    const sent = (await calls(checkout)).length;
    expect(await host.turn("hello", "dropped")).toBe(`${HOST_MODEL_RESET_TEXT}Answered by opencode/big-pickle`);
    expect(stores.choices.get("dropped")?.modelId).toBeNull();
    expect((await calls(checkout)).slice(sent).map(call => call.method)).toEqual(["session/new", "session/prompt"]);
    expect(await host.sessions.chooseModel("dropped", "opencode", "opencode/hy4-flash-free")).toBe("invalid");
  }, 60_000);

  it("returns each chat to its own session's default, never another chat's, and sets no model on a session that offers none", async () => {
    const { checkout, runtime } = await checkoutAndRuntime();
    const stores = profileStores();
    const accountDefault = (model: string) => writeFile(path.join(checkout, "opencode-default.json"), JSON.stringify(model));
    const optionSets = async (chatId: string) => {
      const all = await calls(checkout);
      const sessions = new Set(all.filter(call => call.method === "session/new" && call.sessionId && stores.bindings.get(chatId)
        ? JSON.stringify(stores.bindings.get(chatId)).includes(call.sessionId) : false).map(call => call.sessionId));
      return all.filter(call => call.method === "session/set_config_option" && sessions.has(call.sessionId)).map(call => call.value);
    };
    let host = hostOn(checkout, runtime, stores);

    // Two chats whose sessions started under different account defaults.
    expect(await host.turn("hello", "a")).toBe("Answered by opencode/big-pickle");
    await accountDefault("opencode/deepseek-v4.1-flash-free");
    expect(await host.turn("hello", "b")).toBe("Answered by opencode/deepseek-v4.1-flash-free");
    for (const chat of ["a", "b"]) {
      expect(await host.sessions.chooseModel(chat, "opencode", "opencode/hy4-flash-free")).toBe("saved");
      expect(await host.turn("switch", chat)).toBe("Answered by opencode/hy4-flash-free");
    }
    expect(await host.sessions.chooseModel("b", "opencode", null)).toBe("saved");
    expect(await host.turn("default", "b")).toBe("Answered by opencode/deepseek-v4.1-flash-free");

    // After a restart, before any new session: each still returns to its own.
    await host.sessions.stop();
    host = hostOn(checkout, runtime, stores);
    expect(await host.sessions.chooseModel("a", "opencode", null)).toBe("saved");
    expect(await host.turn("default", "a")).toBe("Answered by opencode/big-pickle");
    expect(await host.turn("still default", "b")).toBe("Answered by opencode/deepseek-v4.1-flash-free");
    expect(await optionSets("a")).toEqual(["opencode/hy4-flash-free", "opencode/big-pickle"]);
    expect(await optionSets("b")).toEqual(["opencode/hy4-flash-free", "opencode/deepseek-v4.1-flash-free"]);

    // A chat whose session offers no model option: a model chosen from another session's list is dropped and never sent.
    await writeFile(path.join(checkout, "opencode-no-options"), "");
    expect(await host.sessions.chooseModel("c", "opencode", "opencode/hy4-flash-free")).toBe("saved");
    expect(await host.turn("hello", "c")).toBe(`${HOST_MODEL_RESET_TEXT}Answered by opencode/deepseek-v4.1-flash-free`);
    expect(stores.choices.get("c")?.modelId).toBeNull();
    expect(await host.sessions.chooseModel("c", "opencode", "opencode/hy4-flash-free")).toBe("not-available");
    expect(await host.sessions.chooseModel("c", "opencode", null)).toBe("saved");
    expect(await host.turn("again", "c")).toBe("Answered by opencode/deepseek-v4.1-flash-free");
    expect(await optionSets("c")).toEqual([]);
  }, 90_000);

  it("records the model a resumed session started on before first moving it, so the default returns there", async () => {
    const { checkout, runtime } = await checkoutAndRuntime();
    const stores = profileStores();
    let host = hostOn(checkout, runtime, stores);
    expect(await host.turn("hello", "legacy")).toBe("Answered by opencode/big-pickle");
    // As a session opened before the host kept defaults: nothing recorded for it.
    stores.defaults.delete("legacy");
    await host.sessions.stop();

    host = hostOn(checkout, runtime, stores);
    stores.choices.set("legacy", { modeId: null, modelId: "opencode/hy4-flash-free" });
    expect(await host.turn("switch", "legacy")).toBe("Answered by opencode/hy4-flash-free");
    expect(stores.defaults.get("legacy")?.modelId).toBe("opencode/big-pickle");
    await host.sessions.stop();

    host = hostOn(checkout, runtime, stores);
    expect(await host.sessions.chooseModel("legacy", "opencode", null)).toBe("saved");
    expect(await host.turn("default", "legacy")).toBe("Answered by opencode/big-pickle");
  }, 60_000);

  it("says that OpenCode stopped during an answer, and resumes the chat with the next turn", async () => {
    const { checkout, runtime } = await checkoutAndRuntime();
    const host = hostOn(checkout, runtime, profileStores());
    // Windows may report the closed line before the end of the program, and its number then comes too late.
    expect((await host.turn("exit")).replace(/ \(code 7\)(?=\.$)/, code => windows ? "" : code)).toBe(`Answered by opencode/big-pickleOpenCode stopped before it finished${windows ? "" : " (code 7)"}.`);
    expect(await host.turn("hello")).toBe("Answered by opencode/big-pickle");
    expect((await calls(checkout)).filter(call => /^session\/(new|resume|load)$/.test(call.method)).map(call => call.method)).toEqual(["session/new", "session/load"]);
  }, 60_000);

  it("refuses to move a session whose start it can't record, instead of losing the way back", async () => {
    const { checkout, runtime } = await checkoutAndRuntime();
    const stores = profileStores();
    let host = hostOn(checkout, runtime, stores);
    expect(await host.turn("hello", "unrecorded")).toBe("Answered by opencode/big-pickle");
    stores.defaults.delete("unrecorded");
    await host.sessions.stop();
    stores.keptChoices.sessionDefault!.set = () => { throw new Error("read-only"); };
    stores.choices.set("unrecorded", { modeId: null, modelId: "opencode/hy4-flash-free" });
    host = hostOn(checkout, runtime, stores);
    expect(await host.turn("switch", "unrecorded")).toBe(HOST_FAILED_TURN_TEXT);
    expect((await calls(checkout)).filter(call => call.method === "session/set_config_option")).toEqual([]);
  }, 60_000);

  it("doesn't switch a session whose default a store accepts but doesn't keep", async () => {
    const { checkout, runtime } = await checkoutAndRuntime();
    const stores = profileStores();
    const db = stores.keptChoices.sessionDefault!;
    db.set = () => {};
    const host = hostOn(checkout, runtime, stores);
    expect(await host.turn("hello", "io")).toBe("Answered by opencode/big-pickle");
    expect(await host.sessions.chooseModel("io", "opencode", "opencode/hy4-flash-free")).toBe("saved");
    expect(await host.turn("switch", "io")).toBe(HOST_FAILED_TURN_TEXT);
    expect((await calls(checkout)).filter(call => call.method === "session/set_config_option")).toEqual([]);
  }, 60_000);

  it("refuses to return to a default it can't read, instead of keeping the chosen model", async () => {
    const { checkout, runtime } = await checkoutAndRuntime();
    const stores = profileStores();
    const db = stores.keptChoices.sessionDefault!;
    let host = hostOn(checkout, runtime, stores);
    expect(await host.turn("hello", "io")).toBe("Answered by opencode/big-pickle");
    expect(await host.sessions.chooseModel("io", "opencode", "opencode/hy4-flash-free")).toBe("saved");
    expect(await host.turn("switch", "io")).toBe("Answered by opencode/hy4-flash-free");
    await host.sessions.stop();
    db.get = () => { throw Error("read failure"); };
    host = hostOn(checkout, runtime, stores);
    expect(await host.sessions.chooseModel("io", "opencode", null)).toBe("saved");
    expect(await host.turn("default", "io")).toBe(HOST_FAILED_TURN_TEXT);
  }, 60_000);

  it("never returns a new session to the default its chat's earlier session recorded", async () => {
    const { checkout, runtime } = await checkoutAndRuntime();
    const stores = profileStores();
    const db = stores.keptChoices.sessionDefault!;
    const save = db.set;
    let host = hostOn(checkout, runtime, stores);
    expect(await host.turn("hello", "io")).toBe("Answered by opencode/big-pickle");
    await host.sessions.stop();
    // The chat's next session starts on another default, which the store fails to save.
    stores.bindings.delete("io");
    await writeFile(path.join(checkout, "opencode-default.json"), JSON.stringify("opencode/deepseek-v4.1-flash-free"));
    db.set = () => { throw Error("write failure"); };
    host = hostOn(checkout, runtime, stores);
    expect(await host.turn("hello again", "io")).toBe("Answered by opencode/deepseek-v4.1-flash-free");
    db.set = save;
    expect(await host.turn("default", "io")).toBe("Answered by opencode/deepseek-v4.1-flash-free");
    expect((await calls(checkout)).filter(call => call.method === "session/set_config_option")).toEqual([]);
  }, 60_000);
});
