// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { cloudScopedId, cloudWorkspaceKey } from "../cloud-workspace-key";
import { cloudOutgoing, REMOTE_UNAVAILABLE_MESSAGE } from "../cloud-runtime-wire";
import { directPtySend, resetDirectTerminalsForTests } from "../direct-terminals";
import { bridgePtyClear, bridgePtyCreate, bridgePtyKill, bridgePtyResize, bridgePtyWrite } from "../pty-bridge";
import type { RuntimeClient } from "../ws-client";

const ORG = "11111111-1111-4111-8111-111111111111", WS = "22222222-2222-4222-8222-222222222222";
const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const cloud = { organizationId: ORG, workspaceId: WS };
const scope = { ...cloud, root: "/home/user/acme/app", engineWorkspaceId: "engine-ws" };
const remoteKey = remoteWorkspaceKey({ hostId: HOST, workspaceId: WS });
const remoteSession = remoteScopedId({ hostId: HOST, workspaceId: WS }, "term-1");

let invoke: ReturnType<typeof vi.fn>;
function bridge() {
  return {
    cloudTerminalScope: vi.fn(() => scope),
    cloudEngineInstanceId: vi.fn(() => "engine-1"),
    request: vi.fn(async () => ({ type: "PTY_CREATED", pid: 9 })),
    send: vi.fn(),
    on: vi.fn(() => () => {}),
  };
}
/** Zero direct socket IPC, zero relay or Local engine frames, zero Cloud peer lookups. */
function untouched(client: ReturnType<typeof bridge>) {
  expect(invoke).not.toHaveBeenCalled();
  expect(client.request).not.toHaveBeenCalled();
  expect(client.send).not.toHaveBeenCalled();
  expect(client.cloudTerminalScope).not.toHaveBeenCalled();
  expect(client.cloudEngineInstanceId).not.toHaveBeenCalled();
}

beforeEach(() => {
  resetDirectTerminalsForTests();
  invoke = vi.fn(async () => ({ direct: true }));
  (window as unknown as { __ZEROS_NATIVE__: unknown }).__ZEROS_NATIVE__ = { invoke, on: () => () => {} };
});
afterEach(() => { delete (window as unknown as { __ZEROS_NATIVE__?: unknown }).__ZEROS_NATIVE__; });

describe("a terminal naming a remote host", () => {
  it.each([
    { cwd: remoteKey, sessionId: remoteSession },
    { cwd: `${remoteKey}/src`, sessionId: "local-term" },
    { cwd: cloudWorkspaceKey(cloud), sessionId: remoteSession },
    { cwd: "/Users/me/web", sessionId: remoteSession },
    { cwd: "REMOTE://anything", sessionId: cloudScopedId(cloud, "t") },
  ])("opens no direct socket, relay or Local PTY: %o", async ids => {
    const client = bridge();
    expect(await bridgePtyCreate(client as unknown as RuntimeClient, { ...ids, cols: 80, rows: 24 })).toBeNull();
    expect(await bridgePtyCreate(client as unknown as RuntimeClient, { ...ids, cols: 80, rows: 24, restore: true })).toBeNull();
    untouched(client);
  });

  it("refuses write, resize and kill before any transport", () => {
    const client = bridge();
    const asClient = client as unknown as RuntimeClient;
    expect(() => bridgePtyWrite(asClient, { sessionId: remoteSession, data: "ls\r" })).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
    expect(() => bridgePtyClear(asClient, { sessionId: remoteSession })).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
    expect(() => bridgePtyResize(asClient, { sessionId: remoteSession, cols: 100, rows: 30 })).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
    expect(() => bridgePtyKill(asClient, { sessionId: remoteSession })).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
    expect(directPtySend({ type: "PTY_WRITE", sessionId: remoteSession, data: "x" })).toBe(false);
    untouched(client);
  });

  it("never translates a remote value into a Cloud peer's native frame", () => {
    for (const message of [
      { type: "PTY_WRITE", sessionId: remoteSession, data: "x" },
      { type: "PTY_CREATE", sessionId: cloudScopedId(cloud, "t"), cwd: remoteKey },
      { type: "AGENT_PROMPT", agentId: "codex", sessionId: remoteSession, prompt: [] },
      { type: "WORKSPACE_REQUEST", op: "git.status", params: { workspaceId: remoteKey } },
      { type: "WORKSPACE_REQUEST", op: "turns.undoReset", params: { workspaceId: cloudWorkspaceKey(cloud), resetId: remoteSession } },
    ])
      expect(() => cloudOutgoing(scope, message)).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("leaves Local and Cloud terminals on their existing transports", async () => {
    const local = bridge();
    await bridgePtyCreate(local as unknown as RuntimeClient, { sessionId: "local-term", cwd: "/Users/me/web", cols: 80, rows: 24 });
    expect(local.request).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
    bridgePtyWrite(local as unknown as RuntimeClient, { sessionId: "local-term", data: "x" });
    expect(local.send).toHaveBeenCalledWith(expect.objectContaining({ type: "PTY_WRITE", sessionId: "local-term" }));
    expect(cloudOutgoing(scope, { type: "PTY_WRITE", sessionId: cloudScopedId(cloud, "t"), data: "x" })).toMatchObject({ sessionId: "t" });
  });
});
