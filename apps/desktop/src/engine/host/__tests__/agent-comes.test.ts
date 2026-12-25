import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteAgentsList } from "@zeros/protocol/remote-agents";
import type { RemoteChatQueue } from "@zeros/protocol/remote-authority";
import { afterEach, describe, expect, vi } from "vitest";
import { searchExecutable } from "../agent-cli";
import { HostAgentInventory } from "../agent-inventory";
import * as pins from "../agent-releases";
import type { HostSessionGateway } from "../agent-sessions";
import { HostCredentialTripwire } from "../credential-sources";
import { catalogModels } from "../catalog-models";
import { CredentialTripwire } from "../credential-tripwire";
import { RealHostEnginePort } from "../engine-port";
import type { HostInstalls } from "../host-installs";
import type { ComposedHostServices } from "../serve";
import { peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const wait = { timeout: 15_000, interval: 25 }, OURS = "9.9.9";
/** Codex, as far as a computer asks it. It is signed in once `signed-in` lies in its account's home. */
const program = (version: string) => `#!/bin/sh
case "$1" in
  --version) echo "codex-cli ${version}";;
  login) [ -e "$HOME/signed-in" ] || { echo "Not logged in" >&2; exit 1; };;
esac
`;

/** A computer whose account may have a Codex of its own, and Zeros one that the test lets arrive. */
async function world({ own, signedIn = true }: { own: boolean; signedIn?: boolean }) {
  const refresh = vi.spyOn(HostCredentialTripwire.prototype, "refresh").mockImplementation(() => {});
  cleanups.push(() => refresh.mockRestore());
  const home = mkdtempSync(join(realpathSync(tmpdir()), "zeros-agent-comes-")), bin = join(home, ".local", "bin"), mine = join(bin, "codex");
  cleanups.push(() => { execFileSync("chmod", ["-R", "u+rwX", home]); rmSync(home, { recursive: true, force: true }); });
  mkdirSync(bin, { recursive: true, mode: 0o755 });
  if (own) writeFileSync(mine, program("1.0.0"), { mode: 0o755 });
  const signIn = () => writeFileSync(join(home, "signed-in"), "");
  if (signedIn) signIn();
  const body = program(OURS), sha = createHash("sha256").update(body).digest("hex");
  const release: pins.AgentRelease = { version: OURS, system: "here", url: "https://maker.invalid/codex", bytes: body.length, digest: ["sha256", sha], unpackedBytes: 0, executable: "codex", executableSha256: sha, hosts: ["maker.invalid"] };
  const releases = vi.spyOn(pins, "agentReleases").mockImplementation(provider => provider === "codex" ? [release] : []);
  /** Each download, as the test lets it end. */
  const downloads: { arrives(): void; fails(): void }[] = [], real = globalThis.fetch;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => String(url) !== release.url ? real(url, init)
    : new Promise((done, fail) => { init?.signal?.addEventListener("abort", () => fail(new Error("stopped"))); downloads.push({ arrives: () => done(new Response(body)), fails: () => fail(new Error("no way out")) }); }));
  cleanups.push(() => { fetch.mockRestore(); releases.mockRestore(); });

  const opened: string[] = [], prompts: { text: string; finish(): void }[] = [];
  const gateway = {
    newSession: async (_agent: string, { cliBinary }: { cliBinary: string }) => { opened.push(cliBinary); return { sessionId: randomUUID() }; },
    prompt: (_agent: string, _session: string, blocks: { text: string }[]) => new Promise(resolve => { prompts.push({ text: blocks.at(-1)!.text, finish: () => resolve({ stopReason: "end_turn" }) }); }),
    cancel: async () => { for (const { finish } of prompts) finish(); }, endSession: async () => {}, answerPermission: () => true, answerQuestion: () => true, setMode: async () => true, currentAgentInitialize: async () => null, dispose: async () => {},
  } as unknown as HostSessionGateway;
  let port!: RealHostEnginePort;
  const inventory = new HostAgentInventory({ home, homes: () => ({}), managed: () => undefined, searchPath: async () => "", settings: async () => ({ version: 1, executables: {} }),
    search: (name, dirs) => searchExecutable(name, dirs.filter(dir => dir.startsWith(home + "/"))) });
  const w = await peopleOnOneHost(["arun"], clean => cleanups.push(clean), false, {
    createPort: (repositories, emit) => port = new RealHostEnginePort(repositories, emit, Date.now, null, undefined, undefined, undefined, inventory,
      { gateway: () => gateway, tripwire: new CredentialTripwire(() => {}) }),
  });
  const workspace = await w.workspace("arun"), chatId = randomUUID();
  await w.must(w.operate("arun", "chats.upsert", workspace, { chat: { chatId, agentId: "codex" } }));
  const send = (prompt: string) => w.operate("arun", "AGENT_PROMPT", workspace, { chatId, prompt });
  const codex = async (params: object = { coming: true }) => (await w.must<RemoteAgentsList>(w.read("arun", "agents.list", undefined as never, params))).agents.find(({ provider }) => provider === "codex")!;
  const waiting = async () => (await w.must<RemoteChatQueue>(w.read("arun", "chats.queue", workspace, { chatId }))).waiting.map(({ text }) => text);
  /** What it does by itself a minute after its start. */
  const installs = () => Reflect.get(port, "installs") as HostInstalls, look = () => installs().updateIdle(() => false);
  return { ...w, chatId, workspaceId: workspace, home, mine, signIn, inventory, downloads, opened, prompts, send, codex, waiting, installs, look, ours: join(home, ".zeros-host/agent-runtimes/codex", OURS, "here/codex") };
}

describe("Zeros' own version of an agent on another computer", () => {
  itDirectHost("has a message wait only where no program is there, and starts it once", async () => {
    const w = await world({ own: false });
    expect(await w.codex()).toMatchObject({ unavailable: ["not-installed"], coming: {} });
    // Only an app that asks can read it, and nothing is loaded before somebody needs it.
    expect([(await w.codex({})).coming, w.downloads.length]).toEqual([undefined, 0]);
    // A model can be chosen before the program is there: those of the version that comes.
    expect((await w.codex({ coming: true, models: true })).models?.map(({ id }) => id)).toEqual(catalogModels("codex", OURS).map(({ id }) => id));
    expect((await w.must<{ state: string }>(w.send("go"))).state).toBe("queued");
    await vi.waitFor(() => expect(w.downloads).toHaveLength(1), wait);
    // It is asked for every second.
    await new Promise(resolve => setTimeout(resolve, 2_500));
    expect([await w.waiting(), w.downloads.length, w.opened.length]).toEqual([["go"], 1, 0]);
    w.downloads[0]!.arrives();
    await vi.waitFor(() => expect(w.prompts.map(({ text }) => text)).toEqual(["go"]), wait);
    expect([w.opened, await w.waiting(), (await w.codex()).coming]).toEqual([[w.ours], [], undefined]);
  }, 60_000);

  itDirectHost("lets the installed one go on where nothing can be loaded", async () => {
    const w = await world({ own: true }), looking = w.look();
    await vi.waitFor(() => expect(w.downloads).toHaveLength(1), wait);
    w.downloads[0]!.fails();
    await looking;
    expect((await w.codex()).coming).toBeUndefined();
    expect((await w.must<{ state: string }>(w.send("go"))).state).toBe("started");
    await vi.waitFor(() => expect(w.opened).toEqual([w.mine]), wait);
    expect(existsSync(w.ours)).toBe(false);
  }, 60_000);

  itDirectHost("works with the installed one while Zeros' own still comes, and changes between two turns", async () => {
    const w = await world({ own: true }), looking = w.look();
    await vi.waitFor(() => expect(w.downloads).toHaveLength(1), wait);
    expect((await w.must<{ state: string }>(w.send("first"))).state).toBe("started");
    await vi.waitFor(() => expect(w.prompts).toHaveLength(1), wait);
    // It arrives while that turn runs, which keeps its program to the end.
    w.downloads[0]!.arrives();
    await looking;
    expect([existsSync(w.ours), w.opened, w.prompts.length]).toEqual([true, [w.mine], 1]);
    await w.must(w.send("second"));
    expect(await w.waiting()).toEqual(["second"]);
    w.prompts[0]!.finish();
    await vi.waitFor(() => expect(w.prompts.map(({ text }) => text)).toEqual(["first", "second"]), wait);
    expect(w.opened).toEqual([w.mine, w.ours]);
    expect(existsSync(w.mine)).toBe(true);
  }, 60_000);

  itDirectHost("keeps the message until somebody signed in", async () => {
    const w = await world({ own: false, signedIn: false });
    await w.must(w.send("go"));
    await vi.waitFor(() => expect(w.downloads).toHaveLength(1), wait);
    w.downloads[0]!.arrives();
    await vi.waitFor(async () => expect(await w.codex()).toMatchObject({ unavailable: ["signed-out"] }), wait);
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect([await w.waiting(), w.opened, w.downloads.length]).toEqual([["go"], [], 1]);
    w.signIn();
    // As a sign-in from the app ends: what waits is looked at right then, not when the clock next does.
    const looks = vi.spyOn(Reflect.get((w.running.services as ComposedHostServices).adapter, "prompts") as { recheck(): void }, "recheck");
    w.inventory.invalidate();
    await new Promise(resolve => setImmediate(resolve));
    expect(looks).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(w.opened).toEqual([w.ours]), wait);
  }, 60_000);

  itDirectHost("says why the program doesn't come, and takes no message for one that can't start here", async () => {
    const w = await world({ own: false });
    await w.must(w.send("go"));
    await vi.waitFor(() => expect(w.downloads).toHaveLength(1), wait);
    w.downloads[0]!.fails();
    await vi.waitFor(async () => expect((await w.codex()).coming).toEqual({ failed: "download-failed" }), wait);
    // Another message changes nothing about when it is tried again.
    expect((await w.must<{ state: string }>(w.send("and this"))).state).toBe("queued");
    expect(w.downloads).toHaveLength(1);
    writeFileSync(join(w.home, ".zeros-host/agent-runtimes/codex.refused"), OURS);
    expect((await w.codex()).coming).toEqual({ failed: "not-started" });
    expect(await w.send("more")).toMatchObject({ ok: false, error: { code: "agent-unavailable" } });
  }, 60_000);

  itDirectHost("leaves a message waiting once somebody cancelled the program, until another one is sent", async () => {
    const w = await world({ own: false });
    await w.must(w.send("go"));
    await vi.waitFor(() => expect(w.downloads).toHaveLength(1), wait);
    // As Settings does.
    expect(w.installs().cancel("codex")).toBe(true);
    await vi.waitFor(async () => expect((await w.codex()).coming).toEqual({ failed: "cancelled" }), wait);
    for (let looks = 0; looks < 3; looks++) { w.inventory.invalidate(); await new Promise(resolve => setTimeout(resolve, 200)); }
    expect([await w.waiting(), w.downloads.length]).toEqual([["go"], 1]);
    await w.must(w.send("and this"));
    await vi.waitFor(() => expect(w.downloads).toHaveLength(2), wait);
    expect((await w.codex()).coming).toEqual({});
    w.downloads[1]!.arrives();
    await vi.waitFor(() => expect(w.prompts.map(({ text }) => text)).toEqual(["go"]), wait);
  }, 60_000);

  itDirectHost("keeps a waiting message whatever else changes there, also when its last look is long ago", async () => {
    const w = await world({ own: false });
    await w.must(w.send("go"));
    await vi.waitFor(() => expect(w.downloads).toHaveLength(1), wait);
    // Somebody signs another agent in, three times, and once nobody looked for longer than a look counts.
    for (let i = 0; i < 3; i++) { w.inventory.invalidate(); await new Promise(resolve => setTimeout(resolve, 400)); }
    const now = vi.spyOn(w.inventory as unknown as { now(): number }, "now").mockImplementation(() => Date.now() + 6 * 60_000);
    await new Promise(resolve => setTimeout(resolve, 1_500));
    now.mockRestore();
    const said = w.running.profile.hostDb.prepare("SELECT kind, body FROM host_transcript WHERE chat_id = ?").all(w.chatId);
    expect([await w.waiting(), w.opened, w.downloads.length, said]).toEqual([["go"], [], 1, []]);
    w.downloads[0]!.arrives();
    await vi.waitFor(() => expect(w.prompts.map(({ text }) => text)).toEqual(["go"]), wait);
  }, 60_000);

  itDirectHost.each([[false, false], [false, true], [true, true]])("takes work from an agent elsewhere only for one that can start now: own program %s, signed in %s", async (own, signedIn) => {
    const w = await world({ own, signedIn }), adapter = (w.running.services as ComposedHostServices).adapter, tower = randomUUID();
    const from = { at: "computer" as const, computerId: tower, workspaceId: randomUUID(), chatId: randomUUID() };
    const work = { version: 1, handoverId: randomUUID(), sentBy: "agent", startedBy: { accountId: w.people.arun.accountId, name: null, chat: from }, from: { chat: from, title: null, depth: 0, mode: "ask" }, handOns: 1, personAt: Date.now(),
      to: { kind: "new-chat", at: { at: "computer", computerId: w.hostId }, projectId: "web", workspace: { kind: "existing", workspaceId: w.workspaceId }, provider: "codex", model: null, effort: null, name: "Checks", mode: "ask" }, text: "Check it" } as never;
    const said = await adapter.passedOn(randomUUID(), work, w.principals.arun, false);
    expect([said.state === "ask", w.downloads.length]).toEqual([own, 0]);
  }, 60_000);
});
