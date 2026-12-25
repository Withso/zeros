import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostAgentInventory } from "../agent-inventory";
import type { HostSessionEvents, HostSessionGateway } from "../agent-sessions";
import { HostCredentialTripwire } from "../credential-sources";
import { CredentialTripwire } from "../credential-tripwire";
import { RealHostEnginePort } from "../engine-port";
import { HostHandouts } from "../handouts";
import { hasRoom, hostTurnLimits, type OpenTurn } from "../turn-limits";
import { peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const GB = 2 ** 30, LIMITS = { running: 8, open: 16 };
vi.mock("../turn-limits", async load => ({ ...await load<object>(), hostTurnLimits: vi.fn(() => ({ running: 8, open: 16 })) }));

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const wait = { timeout: 10_000, interval: 25 };

describe("how many agents work on a computer at once", () => {
  it("goes by its memory: one for each GB, at least eight, and as many again that wait for an answer", async () => {
    const { hostTurnLimits: real } = await vi.importActual<typeof import("../turn-limits")>("../turn-limits");
    // What a computer with 16 GB says of itself is a little less.
    for (const [memory, running] of [[4 * GB, 8], [8 * GB, 8], [15.6 * GB, 16], [64 * GB, 64], [512 * GB, 64]] as const) expect(real(memory, 0)).toEqual({ running, open: 2 * running });
    // A container has less than its machine, and one without a limit says 0 or more than there is.
    for (const [allowed, running] of [[2 * GB, 8], [12 * GB, 12], [2 ** 63, 64]] as const) expect(real(64 * GB, allowed).running).toBe(running);
    const allowed = vi.spyOn(process, "constrainedMemory").mockReturnValue(12 * GB);
    cleanups.push(() => allowed.mockRestore());
    expect(real(64 * GB).running).toBe(12);
    expect(real().running).toBeGreaterThanOrEqual(8);
    expect(hostTurnLimits()).toEqual(LIMITS);
  });

  it("leaves out who waits for an answer, and gives everybody one", () => {
    const turns = (who: string, count: number, waits = false): OpenTurn[] => Array.from({ length: count }, () => ({ who, waits }));
    expect(hasRoom(turns("a", 7), "a", LIMITS)).toBe(true);
    expect(hasRoom(turns("a", 8), "a", LIMITS)).toBe(false);
    expect(hasRoom([...turns("a", 7), ...turns("a", 1, true)], "a", LIMITS)).toBe(true);
    // Somebody else gets one, and a second one only like all others.
    expect(hasRoom(turns("a", 8), "b", LIMITS)).toBe(true);
    expect(hasRoom([...turns("a", 8), ...turns("b", 1)], "b", LIMITS)).toBe(false);
    expect(hasRoom([...turns("a", 8), ...turns("b", 1, true)], "b", LIMITS)).toBe(true);
    // All of them keep their memory.
    expect(hasRoom([...turns("a", 8), ...turns("b", 8, true)], "c", LIMITS)).toBe(false);
  });
});

/** Two people on one computer, whose chats run in the provider's own sessions, as an installed host's do. */
async function world() {
  const refresh = vi.spyOn(HostCredentialTripwire.prototype, "refresh").mockImplementation(() => {});
  cleanups.push(() => refresh.mockRestore());
  let events!: HostSessionEvents;
  const sessions: { sessionId: string; finish(reason?: string): void }[] = [];
  const gateway = {
    newSession: async (_agent: string, { workspaceId }: { workspaceId: string }) => ({ sessionId: `${workspaceId}/${randomUUID()}` }),
    prompt: (_agent: string, sessionId: string) => new Promise(resolve => { sessions.push({ sessionId, finish: (stopReason = "end_turn") => resolve({ stopReason }) }); }),
    cancel: async (_agent: string, sessionId: string) => { sessions.find(row => row.sessionId === sessionId)?.finish("cancelled"); }, endSession: async () => {}, answerPermission: () => true, answerQuestion: () => true, setMode: async () => {}, setModel: async () => {},
    currentAgentInitialize: async () => null, dispose: async () => {},
  } as unknown as HostSessionGateway;
  const w = await peopleOnOneHost(["arun", "priya"], clean => cleanups.push(clean), false, {
    createPort: (repositories, emit) => {
      const executable = join(repositories.profileRoot!, "agent-cli");
      writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
      const runtime = { provider: "claude", version: "2.1.341", source: "installed", executable, sha256: createHash("sha256").update(readFileSync(executable)).digest("hex") };
      const inventory = { list: async () => ({ agents: [], checkedAt: Date.now() }), runtime: () => runtime } as unknown as HostAgentInventory;
      return new RealHostEnginePort(repositories, emit, Date.now, null, undefined, undefined, undefined, inventory,
        { gateway: heard => { events = heard.events; return gateway; }, tripwire: new CredentialTripwire(() => {}) });
    },
  });
  const workspace = { arun: await w.workspace("arun"), priya: await w.workspace("priya") };
  const queueOf = async (who: "arun" | "priya", chatId: string, params: object = { includeReason: true }) =>
    (await w.must<{ waitsForOthers?: true }>(w.read(who, "chats.queue", workspace[who], { chatId, ...params }))).waitsForOthers;
  const start = async (who: "arun" | "priya", chatId: string = randomUUID()) => {
    await w.must(w.operate(who, "chats.upsert", workspace[who], { chat: { chatId, agentId: "claude" } }));
    const { state } = await w.must<{ state: string }>(w.operate(who, "AGENT_PROMPT", workspace[who], { chatId, prompt: "go" }));
    return state;
  };
  const ask = (at: number) => events.onPermissionRequest("claude", randomUUID(), { sessionId: sessions[at]!.sessionId,
    toolCall: { toolCallId: "tool", title: "Bash", kind: "execute", rawInput: { command: "npm test" } },
    options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }] } as never);
  return { ...w, sessions, start, ask, queueOf };
}

describe("agents that start on a busy computer", () => {
  itDirectHost("begin once one of the eight waits for an answer, and once somebody else has none", async () => {
    const w = await world();
    for (let n = 0; n < 8; n++) expect(await w.start("arun")).toBe("started");
    await vi.waitFor(() => expect(w.sessions).toHaveLength(8), wait);
    const ninth = randomUUID();
    expect(await w.start("arun", ninth)).toBe("queued");
    // Only an app that asks for it can read it.
    expect([await w.queueOf("arun", ninth), await w.queueOf("arun", ninth, {})]).toEqual([true, undefined]);
    // Nobody else waits for that person's agents.
    expect(await w.start("priya")).toBe("started");
    await vi.waitFor(() => expect(w.sessions).toHaveLength(9), wait);
    expect(await w.start("priya")).toBe("queued");

    // Two of nine wait: that makes room for one more, and only the first in line gets it.
    w.ask(0);
    w.ask(1);
    await vi.waitFor(() => expect(w.sessions).toHaveLength(10), wait);
    expect(await w.queueOf("arun", ninth)).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(w.sessions).toHaveLength(10);
    w.sessions[2]!.finish();
    await vi.waitFor(() => expect(w.sessions).toHaveLength(11), wait);
  }, 60_000);

  itDirectHost("begin while one of the eight waits for a yes for work on another computer", async () => {
    const w = await world(), asking = randomUUID();
    const asks = vi.spyOn(HostHandouts.prototype, "asks").mockImplementation(chatId => chatId === asking);
    cleanups.push(() => asks.mockRestore());
    expect(await w.start("arun", asking)).toBe("started");
    for (let n = 0; n < 8; n++) expect(await w.start("arun")).toBe("started");
    expect(await w.start("arun")).toBe("queued");
  }, 60_000);
});
