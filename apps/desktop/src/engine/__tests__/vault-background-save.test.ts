import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const pipe = vi.hoisted(() => ({ fd: 987_654, receive: (_line: string) => {} }));
vi.mock("node:fs", async original => {
  const real = await original<typeof import("node:fs")>();
  const writeSync = (fd: number, ...rest: [string]) => {
    if (fd !== pipe.fd) return real.writeSync(fd, ...rest);
    pipe.receive(rest[0]);
    return rest[0].length;
  };
  return { ...real, writeSync };
});
vi.mock("electron", () => ({ app: { getPath: () => "/unused-vault-save" }, safeStorage: {} }));
vi.mock("../pty/node-pty-spawn", () => ({ createNodePtyShell: vi.fn(), createTerminalMirror: vi.fn(), disposePtyHost: vi.fn() }));
vi.mock("../agents/adapters/cursor-sdk/host/host-client", () => ({ disposeCursorHost: vi.fn() }));

import { persistMcpVaultControl } from "../../../electron/mcp-control-client";
import type { OAuthVault } from "../agents/gateway/oauth-provider";
import type { McpVaultConfirmation } from "../agents/gateway/vault-confirmation";
import { vaultSeedLine, type VaultSnapshot } from "../agents/gateway/vault-persist";
import { prepareSidecarStop } from "../local-lifetime";
import type { McpSettingsCommit } from "../settings/mcp-configuration";
import { mcpServerSchema } from "../settings/schema";
import { ZerosEngine } from "../zeros-engine";

interface EngineInternals {
  running: boolean;
  transports: unknown[];
  vaultPersistTimer: NodeJS.Timeout | null;
  readonly vaultConfirmation: McpVaultConfirmation;
  readonly workspace: { mcpCommit: McpSettingsCommit };
  ensureMcpVault(): OAuthVault;
  holdMcpVaultPersist(): () => void;
  handleHostControlLine(line: string): void;
  desktopEndpoint(): { attach(write: (line: string) => void, access: object): { accept(line: string): void; detach(): void } };
  stop(): Promise<void>;
}
interface Save { requestId?: string; data: VaultSnapshot }

const SERVICE = "https://service.example.test/mcp";
const MINUTE = 60_000;
const token = (value: string) => ({ access_token: value, token_type: "Bearer" });
const signedIn = (value: string): VaultSnapshot => ({ [SERVICE]: { tokens: token(value) } });
const switchLifetime = (engine: EngineInternals, stop: () => void) =>
  prepareSidecarStop(engine as unknown as ZerosEngine, () => {}, stop, async () => false);

let root: string;
let warn: Mock;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "zeros-vault-save-"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** The engine and the desktop's own half of the private pipe, which handles one line after the other. */
function connect({ seed = {} as VaultSnapshot | null, desktop = true, independent = false } = {}) {
  const engine = new ZerosEngine({ root, port: 29_886, independent }) as unknown as EngineInternals;
  engine.transports = []; // Nothing here listens, so a stop has nothing to close.
  const saves: Save[] = [];
  const stored: VaultSnapshot[] = [];
  const held: string[] = [];
  const host = { refuse: 0, silent: false, blocked: false };
  const waiting: string[] = [];
  let accept = (line: string) => engine.handleHostControlLine(line);
  const receive = (line: string) => {
    if (host.blocked) { waiting.push(line); return; }
    const message = JSON.parse(line);
    if (message.type !== "mcp.vault") return;
    saves.push(message);
    persistMcpVaultControl(message, {
      current: () => true,
      persist: snapshot => {
        if (host.refuse > 0) { host.refuse--; throw new Error("not now"); }
        stored.push(snapshot as VaultSnapshot);
      },
      write: reply => {
        if (host.silent) held.push(reply);
        else queueMicrotask(() => accept(reply));
        return true;
      },
    });
  };
  pipe.receive = receive;
  vi.stubEnv("ZEROS_CONTROL_FD", desktop && !independent ? String(pipe.fd) : undefined);
  const attach = () => {
    const controller = engine.desktopEndpoint().attach(receive, {});
    accept = line => controller.accept(line);
    return controller;
  };
  if (independent) {
    engine.running = true;
    if (desktop) attach();
  }
  if (seed) accept(vaultSeedLine(seed));
  const unblock = () => { host.blocked = false; waiting.splice(0).forEach(receive); };
  return { engine, vault: engine.ensureMcpVault(), host, saves, stored, held, attach, unblock, accept: (line: string) => accept(line) };
}

describe("a renewed sign-in that the desktop can't store at once", () => {
  it.each([false, true])("is stored as soon as the desktop can (independent: %s)", async independent => {
    const { vault, host, saves, stored } = connect({ independent });
    host.refuse = 1;
    vault.setTokens(SERVICE, token("renewed"));
    await vi.advanceTimersByTimeAsync(250);
    expect(saves).toHaveLength(1);
    expect(stored).toEqual([]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(stored).toEqual([signedIn("renewed")]);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(saves).toHaveLength(2);
  });

  it("is tried again with growing pauses, one line in the log and no timer that holds the process", async () => {
    const { engine, vault, host, saves, stored } = connect();
    host.refuse = Infinity;
    vault.setTokens(SERVICE, token("renewed"));
    expect(engine.vaultPersistTimer!.hasRef()).toBe(false);
    const at: number[] = [];
    for (let second = 0; second < 30 * 60; second++) {
      const before = saves.length;
      await vi.advanceTimersByTimeAsync(1000);
      if (saves.length > before) at.push(second);
      if (engine.vaultPersistTimer) expect(engine.vaultPersistTimer.hasRef()).toBe(false);
    }
    const pauses = at.slice(1).map((second, index) => second - at[index]!);
    expect(pauses.length).toBeGreaterThan(5);
    expect(pauses).toEqual([...pauses].sort((a, b) => a - b));
    expect(pauses[0]).toBeGreaterThanOrEqual(1);
    expect(pauses.at(-1)).toBeGreaterThanOrEqual(120);
    expect(pauses.at(-1)).toBeLessThanOrEqual(300);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/renewed|example|not now|\//);
    host.refuse = 0;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(stored).toEqual([signedIn("renewed")]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each([false, true])("is sent once while the desktop doesn't answer, whatever changes meanwhile (independent: %s)", async independent => {
    const { vault, host, saves, stored, held, accept } = connect({ independent });
    host.silent = true;
    vault.setTokens(SERVICE, token("renewed"));
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    for (let change = 0; change < 5; change++) {
      vault.setTokens(SERVICE, token(`change-${change}`));
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
    }
    expect(saves).toHaveLength(1);
    host.silent = false;
    accept(held[0]!);
    await vi.advanceTimersByTimeAsync(250);
    expect(stored).toEqual([signedIn("renewed"), signedIn("change-4")]);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(saves).toHaveLength(2);
  });

  it("is done when the answer comes late, and tried again when that is a refusal", async () => {
    const { engine, vault, host, saves, stored, held } = connect();
    host.silent = true;
    vault.setTokens(SERVICE, token("renewed"));
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    engine.handleHostControlLine(held.pop()!);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(saves).toHaveLength(1);
    host.refuse = 1;
    vault.setTokens(SERVICE, token("next"));
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(saves).toHaveLength(2);
    host.silent = false;
    engine.handleHostControlLine(held.pop()!);
    await vi.advanceTimersByTimeAsync(4000);
    expect(saves).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(stored).toEqual([signedIn("renewed"), signedIn("next")]);
  });

  it.each(["another line", "the answer to a save by the person", "an answer for an organization's server"])("is tried again when it got lost and the desktop shows with %s that it is there", async sign => {
    const { engine, vault, host, saves, stored } = connect();
    host.silent = true;
    vault.setTokens(SERVICE, token("renewed"));
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(saves).toHaveLength(1);
    host.silent = false;
    stored.length = 0;
    if (sign === "another line") engine.handleHostControlLine(JSON.stringify({ type: "host.unknown" }));
    else if (sign.includes("organization")) engine.handleHostControlLine(JSON.stringify({ type: "host.mcp.response", requestId: randomUUID() }));
    else await engine.vaultConfirmation.persist(signedIn("explicit"));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(stored.at(-1)).toEqual(signedIn("renewed"));
    const settled = saves.length;
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(saves).toHaveLength(settled);
  });

  it("is sent only once more when the desktop says something and then hangs", async () => {
    const { engine, vault, host, saves } = connect();
    host.silent = true;
    vault.setTokens(SERVICE, token("renewed"));
    await vi.advanceTimersByTimeAsync(250);
    engine.handleHostControlLine(JSON.stringify({ type: "host.unknown" }));
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(saves).toHaveLength(2);
  });

  it("leaves room for what the person saves, with one try at a time on its way", async () => {
    const { engine, vault, host, saves, held } = connect();
    host.silent = true;
    for (let change = 0; change < 8; change++) {
      vault.setTokens(SERVICE, token(`change-${change}`));
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(saves).toHaveLength(1);
    expect(saves[0]!.requestId).toEqual(expect.any(String));
    const explicit = Promise.all([1, 2, 3].map(() => engine.vaultConfirmation.persist(signedIn("explicit"))));
    for (const reply of held) engine.handleHostControlLine(reply);
    await expect(explicit).resolves.toHaveLength(3);
  });

  it("gives way to a newer one, which doesn't wait for the pause", async () => {
    const { vault, host, saves, stored } = connect();
    host.refuse = 4;
    vault.setTokens(SERVICE, token("older"));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(saves).toHaveLength(4);
    vault.setTokens(SERVICE, token("newer"));
    await vi.advanceTimersByTimeAsync(250);
    expect(stored).toEqual([signedIn("newer")]);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(stored).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each([0, 6])("doesn't hold up a change made during a try that fails (after %s refusals)", async earlier => {
    const { engine, vault, host, saves, stored, held } = connect();
    host.refuse = earlier + 1;
    vault.setTokens(SERVICE, token("older"));
    for (let quarter = 0; saves.length < earlier && quarter < 4000; quarter++) await vi.advanceTimersByTimeAsync(250);
    host.silent = true;
    for (let quarter = 0; saves.length < earlier + 1 && quarter < 4000; quarter++) await vi.advanceTimersByTimeAsync(250);
    vault.clear(SERVICE);
    host.silent = false;
    engine.handleHostControlLine(held[0]!);
    await vi.advanceTimersByTimeAsync(250);
    expect(stored).toEqual([{}]);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(stored).toHaveLength(1);
  });

  it("is followed by a change made while it was on its way", async () => {
    const { engine, vault, host, saves, stored, held } = connect();
    host.silent = true;
    vault.setTokens(SERVICE, token("older"));
    await vi.advanceTimersByTimeAsync(250);
    vault.setTokens(SERVICE, token("newer"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(saves).toHaveLength(1);
    host.silent = false;
    engine.handleHostControlLine(held[0]!);
    await vi.advanceTimersByTimeAsync(250);
    expect(stored).toEqual([signedIn("older"), signedIn("newer")]);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(stored).toHaveLength(2);
  });

  it("never comes after a newer one, even when the pipe was blocked for a while", async () => {
    const { vault, host, saves, stored, unblock } = connect();
    host.blocked = true;
    vault.setTokens(SERVICE, token("older"));
    await vi.advanceTimersByTimeAsync(12_000);
    vault.setTokens(SERVICE, token("newer"));
    await vi.advanceTimersByTimeAsync(5000);
    unblock();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(stored).toEqual([signedIn("older"), signedIn("newer")]);
    expect(saves).toHaveLength(2);
  });

  it("isn't written again at a stop during the pause after a refusal", async () => {
    const { engine, vault, host, saves } = connect();
    host.refuse = 1;
    vault.setTokens(SERVICE, token("last"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(saves).toHaveLength(1);
    expect(engine.vaultPersistTimer).not.toBeNull();
    engine.running = true;
    await engine.stop();
    warn.mockClear();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(saves).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  // A desktop that began the stop itself ignores this line; only one that didn't still stores it.
  it.each([0, 1])("is written at a stop if it changed in the last moment, without waiting for an answer (after %s refusals)", async refusals => {
    const { engine, vault, host, saves } = connect();
    host.refuse = refusals;
    vault.setTokens(SERVICE, token("older"));
    await vi.advanceTimersByTimeAsync(1000);
    vault.setTokens(SERVICE, token("last"));
    await vi.advanceTimersByTimeAsync(200);
    host.silent = true;
    engine.running = true;
    // The clock stands still, so a stop that waited for an answer would never end.
    await engine.stop();
    expect(saves).toHaveLength(2);
    expect(saves[1]!.data).toEqual(signedIn("last"));
    expect(saves[1]!.requestId).toBeUndefined();
    warn.mockClear();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(saves).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["last", "newer"])("isn't written again at or after a stop while a try has no answer (%s)", async state => {
    const { engine, vault, host, saves } = connect();
    host.silent = true;
    vault.setTokens(SERVICE, token("last"));
    await vi.advanceTimersByTimeAsync(MINUTE);
    vault.setTokens(SERVICE, token(state));
    engine.running = true;
    await engine.stop();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(saves).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("isn't tried again once the engine has stopped", async () => {
    const { engine, vault, host, saves } = connect();
    engine.running = true;
    await engine.stop();
    warn.mockClear();
    host.refuse = Infinity;
    vault.setTokens(SERVICE, token("late"));
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(saves).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([false, true])("stays quiet without a desktop (independent: %s)", async independent => {
    const { engine, vault, saves } = connect({ desktop: false, independent });
    vault.setTokens(SERVICE, token("renewed"));
    expect(engine.vaultPersistTimer).toBeNull();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(saves).toEqual([]);
    expect(engine.vaultPersistTimer).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it("reaches the next desktop at once after a long wait for the last one", async () => {
    const { vault, host, stored, attach, accept } = connect({ independent: true, desktop: false });
    const first = attach();
    host.refuse = Infinity;
    vault.setTokens(SERVICE, token("renewed"));
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    first.detach();
    host.refuse = 0;
    attach();
    accept(vaultSeedLine(signedIn("old")));
    await vi.advanceTimersByTimeAsync(250);
    expect(stored).toEqual([signedIn("renewed")]);
    expect(vault.snapshot()).toEqual(signedIn("renewed"));
  });

  it("lets a save by the person go first and follows it", async () => {
    const { engine, vault, host, saves, stored } = connect();
    host.refuse = 1;
    vault.setTokens(SERVICE, token("renewed"));
    await vi.advanceTimersByTimeAsync(250);
    const release = engine.holdMcpVaultPersist();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(saves).toHaveLength(1);
    const explicit = { ...vault.snapshot(), added: { env: { NAME: "value" } } };
    await engine.vaultConfirmation.persist(explicit);
    vault.replaceEntry("added", explicit.added);
    release();
    await vi.advanceTimersByTimeAsync(250);
    expect(stored).toEqual([explicit, explicit]);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(saves).toHaveLength(3);
  });

  it("isn't sent when a save by the person changed nothing", async () => {
    const { engine, saves } = connect({ seed: signedIn("current") });
    engine.holdMcpVaultPersist()();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(saves).toEqual([]);
  });

  it("is put back after a save by the person that was stored but never confirmed", async () => {
    const { engine, vault, host, stored } = connect({ seed: signedIn("current") });
    host.silent = true;
    const write = vi.fn();
    const server = mcpServerSchema.parse({ name: "tool", transport: "stdio", command: "tool", env: { KEY: "${zeros.secret}" }, credential_id: randomUUID() });
    const save = expect(engine.workspace.mcpCommit(server, { env: { KEY: "typed" } }, undefined, write, null)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10_000);
    await save;
    expect(write).not.toHaveBeenCalled();
    expect(JSON.stringify(stored)).toContain("typed");
    host.silent = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(stored.at(-1)).toEqual(signedIn("current"));
    expect(vault.snapshot()).toEqual(signedIn("current"));
  });
});

describe("sign-ins stored before this start", () => {
  it("aren't replaced by another try while they haven't arrived", async () => {
    const { engine, vault, host, saves, stored } = connect({ seed: null });
    host.refuse = 1;
    vault.bindOAuth(SERVICE, "client");
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(saves).toHaveLength(1);
    engine.handleHostControlLine(vaultSeedLine(signedIn("saved")));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(stored).toEqual([signedIn("saved")]);
  });

  it("aren't replaced at a stop while they haven't arrived", async () => {
    const { engine, vault, host, saves, stored } = connect({ seed: null });
    host.refuse = 1;
    vault.setTokens(SERVICE, token("new"));
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    engine.running = true;
    await engine.stop();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(saves).toHaveLength(1);
    expect(stored).toEqual([]);
  });

  it("don't keep a change of the last moment from being written at a stop", async () => {
    const { engine, vault, saves } = connect({ seed: null });
    vault.setTokens(SERVICE, token("new"));
    engine.running = true;
    await engine.stop();
    expect(saves.map(save => save.data)).toEqual([signedIn("new")]);
  });

  it("are stored again when a save from before their arrival was still on its way", async () => {
    const { engine, vault, host, stored, held } = connect({ seed: null });
    host.silent = true;
    vault.bindOAuth(SERVICE, "client");
    await vi.advanceTimersByTimeAsync(250);
    engine.handleHostControlLine(vaultSeedLine(signedIn("saved")));
    host.silent = false;
    for (const reply of held) engine.handleHostControlLine(reply);
    await vi.advanceTimersByTimeAsync(250);
    expect(stored.at(-1)).toEqual(signedIn("saved"));
  });

  it("aren't replaced by a switch of the engine's lifetime while they haven't arrived", async () => {
    const { engine, vault, saves } = connect({ seed: null });
    engine.running = true;
    vault.bindOAuth(SERVICE, "client");
    const stop = vi.fn();
    await expect(switchLifetime(engine, stop)).rejects.toThrow();
    expect(stop).not.toHaveBeenCalled();
    expect(saves).toEqual([]);
  });
});

it("keeps trying after a switch of the engine's lifetime found the desktop unable to store", async () => {
  const { engine, vault, host, stored } = connect();
  engine.running = true;
  host.refuse = 1;
  vault.setTokens(SERVICE, token("renewed"));
  const stop = vi.fn();
  await expect(switchLifetime(engine, stop)).rejects.toThrow();
  expect(stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(stored).toEqual([signedIn("renewed")]);
});

it("saves a change made during such a switch without waiting for the pause", async () => {
  const { engine, vault, host, stored, held } = connect();
  engine.running = true;
  host.refuse = 1;
  host.silent = true;
  vault.setTokens(SERVICE, token("older"));
  const change = expect(switchLifetime(engine, vi.fn())).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(0);
  vault.setTokens(SERVICE, token("newer"));
  host.silent = false;
  engine.handleHostControlLine(held[0]!);
  await change;
  await vi.advanceTimersByTimeAsync(250);
  expect(stored).toEqual([signedIn("newer")]);
});

it("doesn't let such a switch wait longer than usual for a desktop that doesn't answer", async () => {
  const { engine, vault, host } = connect();
  engine.running = true;
  host.silent = true;
  vault.setTokens(SERVICE, token("renewed"));
  const change = expect(switchLifetime(engine, vi.fn())).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(10_000);
  await change;
});
