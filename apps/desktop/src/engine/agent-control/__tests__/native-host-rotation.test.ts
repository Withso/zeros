import type { ComputerUseOwner } from "@zeros/protocol/computer-use-tools";
import { afterEach, expect, it, vi } from "vitest";

import {
  acquireZerosBrowserToolSession,
  invokeZerosBrowserTool,
  replaceBrowserHost,
  stopZerosBrowserAction,
} from "../../browser/browser-tool-client";
import {
  invokeZerosComputerTool,
  invokeZerosDeviceTool,
  releaseZerosComputerUse,
  releaseZerosDeviceUse,
  replaceAgentControlHost,
} from "../control-service-client";
import { ZerosBrowserTools } from "../zeros-browser-tools";
import { ZerosComputerTools } from "../zeros-computer-tools";
import { ZerosDeviceTools } from "../zeros-device-tools";

const A = "http://127.0.0.1:43124";
const B = "http://127.0.0.1:43125";
const owner = { workspaceId: "workspace-1", conversationId: "chat-1" } as ComputerUseOwner;
const policy = () => ({ ok: true as const });
const snapshot = { version: 1, success: true, content: [{ type: "text", text: "snapshot" }] };
const session = { version: 1, browserSessionId: "browser_one" };

function attach(url?: string) {
  replaceAgentControlHost(url, url && "fixture");
  replaceBrowserHost(url, url && "fixture");
}

afterEach(() => attach());

const surfaces = ["computer", "device", "browser"] as const;

function grant(surface: typeof surfaces[number], fetchImpl: typeof fetch) {
  const agent = "claude" as const;
  if (surface === "computer") return new ZerosComputerTools({
    policy,
    invoke: ({ signal, ...request }) =>
      invokeZerosComputerTool({ ...request, owner, agent }, { signal, fetchImpl }),
    release: reason => releaseZerosComputerUse(owner, reason, { fetchImpl }),
  });
  if (surface === "device") return new ZerosDeviceTools({
    policy,
    invoke: ({ signal, ...request }) =>
      invokeZerosDeviceTool({ ...request, owner, agent }, { signal, fetchImpl }),
    release: reason => releaseZerosDeviceUse(owner, reason, { fetchImpl }),
  });
  return new ZerosBrowserTools({
    policy,
    acquire: () => acquireZerosBrowserToolSession({ ...owner, workspaceRoot: "/project", fetchImpl }),
    invoke: request => invokeZerosBrowserTool({ ...request, agent, fetchImpl }),
    stop: browserSessionId => stopZerosBrowserAction({ browserSessionId, fetchImpl }),
  });
}

it.each(surfaces)("retires %s calls and cleanup before a replacement can use the same chat", async surface => {
  attach(A);
  let finish!: (response: Response) => void;
  const held = new Promise<Response>(resolve => { finish = resolve; });
  let started!: (signal: AbortSignal) => void;
  const pending = new Promise<AbortSignal>(resolve => { started = resolve; });
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/acquire")) return Response.json(session);
    if (url.endsWith("/invoke")) {
      if (url.startsWith(A)) {
        started(init!.signal!);
        return held;
      }
      return Response.json(snapshot);
    }
    return Response.json({ version: 1, released: true, stopped: true });
  });
  const call = (tools: ReturnType<typeof grant>) => tools.callTool(
    surface === "computer" ? "list_apps" : surface === "device" ? "list_devices" : "snapshot",
    {},
    new AbortController().signal,
  );
  const old = grant(surface, fetchImpl);
  old.beginPrompt();
  const result = call(old);
  const signal = await pending;
  attach();
  attach(B);
  expect(signal.aborted).toBe(true);
  old.cancel();
  await expect(result).rejects.toThrow(/retired/);
  finish(Response.json(snapshot));
  const cleanup = surface === "browser"
    ? `${A}/v1/sessions/${session.browserSessionId}`
    : `${A}/v1/${surface}/release`;
  expect(fetchImpl).toHaveBeenLastCalledWith(cleanup, expect.objectContaining({
    method: surface === "browser" ? "DELETE" : "POST",
  }));
  expect(fetchImpl.mock.calls.every(([url]) => String(url).startsWith(A))).toBe(true);

  const fresh = grant(surface, fetchImpl);
  fresh.beginPrompt();
  await expect(call(fresh)).resolves.toEqual({ content: snapshot.content });
  fetchImpl.mockClear();

  old.cancel();
  await old.endPrompt();
  old.beginPrompt();
  expect(old.listTools()).toEqual([]);
  expect(() => old.assertActive(old.token)).toThrow(/retired/);
  await expect(call(old)).rejects.toThrow(/retired/);
  old.dispose();
  expect(fetchImpl).not.toHaveBeenCalled();
  await fresh.endPrompt();
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(B), expect.anything());
  attach(A);
  expect(() => old.assertActive(old.token)).toThrow(/retired/);
});

it("never sends a background command's delayed release to the next desktop", async () => {
  attach(A);
  const release = vi.fn(async () => true);
  const tools = new ZerosComputerTools({
    policy, release, invoke: async () => ({ version: 1, success: true, content: [] }),
  });
  await tools.endPrompt();
  const pending = tools.callTool("list_apps", {}, new AbortController().signal);
  await Promise.resolve();
  attach();
  const outgoing = release.mock.calls.length;
  attach(B);
  await expect(pending).rejects.toThrow(/retired/);
  expect(outgoing).toBe(1);
  expect(release).toHaveBeenCalledTimes(1);
});

it("checks browser authority between acquiring the page and dispatching the action", async () => {
  attach(A);
  const invoke = vi.fn(async () => ({ version: 1 as const, success: true, content: [] }));
  const tools = new ZerosBrowserTools({
    policy, acquire: async () => session, invoke, stop: async () => true,
  });
  const result = tools.callTool("snapshot", {}, new AbortController().signal);
  await Promise.resolve();
  attach();
  attach(B);
  await expect(result).rejects.toThrow(/retired/);
  expect(invoke).not.toHaveBeenCalled();
});

it.each(surfaces)("discards a late %s service reply even if fetch ignores abort", async surface => {
  attach(A);
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(snapshot));
  const request = { owner, agent: "claude" as const, turnId: "turn_1", arguments: {} };
  const pending = surface === "computer"
    ? invokeZerosComputerTool({ ...request, tool: "list_apps" }, { fetchImpl })
    : surface === "device"
      ? invokeZerosDeviceTool({ ...request, tool: "list_devices" }, { fetchImpl })
      : invokeZerosBrowserTool({ ...session, tool: "snapshot", arguments: {}, fetchImpl });
  attach();
  attach(A);
  await expect(pending).rejects.toThrow();
  expect(fetchImpl.mock.calls[0]![1]!.signal!.aborted).toBe(true);
});
