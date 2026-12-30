import { terminalEchoMetrics } from "./terminal-echo-metrics";

import type { RuntimeClient } from "./ws-client";
import type { BridgeMessage } from "./messages";
import type {
  PtyCommandReply,
  PtySessionInfo,
  PtyDataEvent,
  PtyExitEvent,
  PtyOutputPosition,
} from "../pty";
import type { PtyExitReason, PtyWriteMessage } from "@zeros/protocol/messages";
import type { TerminalCommandEnd, TerminalCommandState } from "@zeros/protocol/terminal-command";
import { TerminalLimitError } from "../../../../shared/remote-terminal-contract";
import { isCloudWorkspace } from "./cloud-workspace-key";
import { directPtyCreate, directPtyKill, directPtySend, subscribeDirectPtyData, subscribeDirectPtyExit } from "./direct-terminals";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { remoteRouter } from "./remote-router";
import { remoteUnavailableError } from "./remote-unavailable";

interface PtyCreatedLike {
  type: "PTY_CREATED";
  requestId: string;
  sessionId: string;
  pid: number;
  cwd: string;
  cols: number;
  rows: number;
  reattached?: boolean;
  replay?: string;
  replayObservedAt?: number;
  replayTruncated?: boolean;
  replayBytes?: number;
  outputStream?: unknown;
  outputOffset?: unknown;
  resumed?: unknown;
  command?: TerminalCommandState;
}
interface PtyDataLike {
  type: "PTY_DATA";
  sessionId: string;
  data: string;
  outputOffset?: unknown;
  clear?: unknown;
  command?: unknown;
  commandEnd?: TerminalCommandEnd;
  aside?: unknown;
}
/** What a frame says of the command that its terminal started with. */
const aboutCommand = ({ command, commandEnd, aside }: Pick<PtyDataLike, "command" | "commandEnd" | "aside">): Partial<PtyDataEvent> => ({
  ...(command === true && { command }), ...(commandEnd && { commandEnd }), ...(aside === true && { aside }),
});
const offset = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const stream = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= 64 ? value : undefined;
interface PtyExitLike {
  idle?: boolean;
  type: "PTY_EXIT";
  sessionId: string;
  exitCode: number | null;
  signal: number | null;
  reason?: PtyExitReason;
  /** It answers this create, so no terminal ended. */
  requestId?: unknown;
  aside?: unknown;
}

/** Undefined for a Local or Cloud terminal. One on a paired computer never falls back to either. */
function remoteTerminals(sessionId: string) {
  if (!isRemoteDestinationValue(sessionId)) return undefined;
  const router = remoteRouter();
  if (!router) throw remoteUnavailableError();
  return router.terminals;
}

/** The same for the output of the command that such a terminal started with. */
export function watchRemoteCommand(sessionId: string, shown: boolean): () => void {
  return shown && isRemoteDestinationValue(sessionId) && remoteRouter()?.terminals.watchCommand(sessionId) || (() => {});
}

/** Output of a paired computer's terminal is read only while a view shows it. */
export function watchRemoteTerminalView(sessionId: string, shown: boolean): () => void {
  return shown && isRemoteDestinationValue(sessionId) && remoteRouter()?.terminals.watch(sessionId) || (() => {});
}

/** Remote creation and reattach authorization are enforced by the engine, not the renderer. */
export async function bridgePtyCreate(
  bridge: RuntimeClient,
  args: {
    sessionId: string;
    cwd: string;
    cols: number;
    rows: number;
    ephemeral?: boolean;
    loginProvider?: "claude" | "codex";
    restore?: boolean;
    resumeFrom?: PtyOutputPosition;
    scrollbackBytes?: number;
    show?: true;
  },
  timeoutMs = 10_000,
): Promise<PtySessionInfo | null> {
  const missing = { sessionId: args.sessionId, pid: 0, cwd: args.cwd, shell: "", cols: args.cols, rows: args.rows, missing: true as const };
  if (isRemoteDestinationValue(args.cwd) || isRemoteDestinationValue(args.sessionId)) {
    const terminals = remoteRouter()?.terminals;
    if (!terminals || args.loginProvider || !isRemoteDestinationValue(args.sessionId) || (args.ephemeral && !terminals.isSignIn(args.sessionId))) return null;
    const { cols, rows } = args;
    const created = args.show ? await terminals.show(args.sessionId, args.cwd, { cols, rows }) : await terminals.create(args.sessionId, args.cwd, { cols, rows });
    return created ? { ...created as unknown as PtySessionInfo, shell: "" } : missing;
  }
  try {
    const direct = isCloudWorkspace(args.cwd) ? await directPtyCreate(bridge, args, timeoutMs) : "relay";
    const resp = direct !== "relay" ? direct as unknown as PtyCreatedLike | null : (await bridge.request(
      {
        type: "PTY_CREATE",
        sessionId: args.sessionId,
        cwd: args.cwd,
        cols: args.cols,
        rows: args.rows,
        ...(args.ephemeral ? { ephemeral: true } : {}),
        ...(args.loginProvider ? { loginProvider: args.loginProvider } : {}),
        ...(args.restore ? { restore: true } : {}),
        ...(args.scrollbackBytes === undefined ? {} : { scrollbackBytes: args.scrollbackBytes }),
        ...(args.show ? { command: { show: true } } : {}),
      } as Partial<BridgeMessage> & { type: string },
      timeoutMs,
    )) as PtyCreatedLike;
    if (args.show && notFound(resp)) return missing;
    if (!resp || resp.type !== "PTY_CREATED" || resp.sessionId !== args.sessionId) return null;
    return {
      sessionId: resp.sessionId,
      pid: resp.pid,
      cwd: resp.cwd,
      // PTY_CREATED omits the host login shell path.
      shell: "",
      cols: resp.cols,
      rows: resp.rows,
      // Reattach carries a serialized grid for repaint, not raw output history.
      reattached: resp.reattached,
      replay: resp.replay,
      replayObservedAt: resp.replayObservedAt,
      replayTruncated: resp.replayTruncated,
      replayBytes: resp.replayBytes,
      ...outputPosition(resp),
      // Only a create that asked to resume may append; anything else repaints.
      ...(resp.resumed === true && args.resumeFrom && direct !== "relay" ? { resumed: true } : {}),
    };
  } catch {
    // Local engine refusals emit an uncorrelated PTY_EXIT instead of PTY_CREATED, so those requests time out here.
    return null;
  }
}

const notFound = (reply: unknown): boolean => {
  const { type, reason } = (reply ?? {}) as Partial<PtyExitLike>;
  return type === "PTY_EXIT" && reason === "not-found";
};

const within = (ms: number, signal?: AbortSignal): AbortSignal => signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

/** A terminal that starts with a command, for a workspace that is awake. Finding one again never opens a connection. */
export async function bridgePtyCommand(
  bridge: RuntimeClient,
  { sessionId, cwd, cols, rows, command, signal }: { sessionId: string; cwd: string; cols: number; rows: number; command: { run: string } | { attach: true }; signal?: AbortSignal },
  timeoutMs = 15_000,
): Promise<PtyCommandReply> {
  try {
    if (isRemoteDestinationValue(cwd) || isRemoteDestinationValue(sessionId)) {
      const terminals = remoteRouter()?.terminals;
      if (!terminals) return { refused: "unanswered" };
      return await terminals.command(sessionId, cwd, { cols, rows }, "run" in command ? command.run : undefined) ?? { refused: "not-found" };
    }
    const direct = isCloudWorkspace(cwd) ? await directPtyCreate(bridge, { sessionId, cwd, cols, rows, command }, timeoutMs, "run" in command ? signal : undefined) : "relay";
    const message = { type: "PTY_CREATE", sessionId, cwd, cols, rows, command } as Partial<BridgeMessage> & { type: string };
    // One that still waits for its connection by then is taken back, so that it never starts later by itself.
    const reply = (direct !== "relay" ? direct : "run" in command ? await bridge.request(message, { timeoutMs, signal: within(timeoutMs, signal) })
      : await bridge.requestConnected(message, timeoutMs)) as unknown as PtyCreatedLike | null;
    if (reply?.type === "PTY_CREATED" && reply.sessionId === sessionId && reply.command) return { sessionId, state: reply.command };
    return { refused: notFound(reply) ? "not-found" : reply ? "failed" : "unanswered" };
  } catch (error) {
    if (error instanceof TerminalLimitError) return { refused: "failed", message: error.message };
    return { refused: "unanswered" };
  }
}

/** Over the relay as well, where the terminal's own socket can't take it. */
function tellKill(bridge: RuntimeClient, message: { type: "PTY_KILL"; sessionId: string; stop?: true }): Promise<void> {
  const direct = directPtyKill(message), relay = () => { bridge.send(message as Partial<BridgeMessage> & { type: string }); };
  if (direct) return direct.then(sent => { if (!sent) relay(); });
  relay();
  return Promise.resolve();
}

export function bridgePtyStopCommand(bridge: RuntimeClient, { sessionId }: { sessionId: string }): Promise<void> {
  const remote = remoteTerminals(sessionId);
  if (!remote) return tellKill(bridge, { type: "PTY_KILL", sessionId, stop: true });
  remote.stopCommand(sessionId);
  return Promise.resolve();
}

export function bridgePtyWrite(
  bridge: RuntimeClient,
  args: Pick<PtyWriteMessage, "sessionId" | "data" | "inputSource">,
): void {
  terminalEchoMetrics.written(args.sessionId, args.data, args.inputSource);
  const message = {
    type: "PTY_WRITE" as const,
    sessionId: args.sessionId,
    data: args.data,
    ...(args.inputSource === undefined ? {} : { inputSource: args.inputSource }),
  };
  const remote = remoteTerminals(args.sessionId);
  if (remote) return remote.write(args.sessionId, args.data);
  if (!directPtySend(message)) bridge.send(message);
}

/** No `inputSource`: the cloud relay joins queued writes that share one, and the clear would be lost. */
export function bridgePtyClear(bridge: RuntimeClient, { sessionId }: { sessionId: string }): void {
  const remote = remoteTerminals(sessionId);
  if (remote) return remote.clear(sessionId);
  const message = { type: "PTY_WRITE" as const, sessionId, data: "", clear: true as const };
  if (!directPtySend(message)) bridge.send(message);
}

export function bridgePtyResize(
  bridge: RuntimeClient,
  args: { sessionId: string; cols: number; rows: number },
): void {
  const message = { type: "PTY_RESIZE" as const, sessionId: args.sessionId, cols: args.cols, rows: args.rows };
  const remote = remoteTerminals(args.sessionId);
  if (remote) return remote.resize(args.sessionId, { cols: args.cols, rows: args.rows });
  if (!directPtySend(message)) bridge.send(message as Partial<BridgeMessage> & { type: string });
}

/** Fails when it can't be sent. */
export function bridgePtyKill(
  bridge: RuntimeClient,
  { sessionId }: { sessionId: string },
): Promise<void> {
  const remote = remoteTerminals(sessionId);
  if (!remote) return tellKill(bridge, { type: "PTY_KILL", sessionId });
  remote.kill(sessionId);
  return Promise.resolve();
}

/** Ends one that started with a command. True once its computer says that it is gone: a connection that died and that nobody
 * noticed yet takes the message all the same. */
export async function bridgePtyEnd(bridge: RuntimeClient, { sessionId, cwd }: { sessionId: string; cwd: string }): Promise<boolean> {
  await bridgePtyKill(bridge, { sessionId });
  const command = { attach: true as const };
  if (remoteTerminals(sessionId)) return (await bridgePtyCommand(bridge, { sessionId, cwd, cols: 80, rows: 24, command })).refused === "not-found";
  const reply = await bridge.requestConnected({ type: "PTY_CREATE", sessionId, cwd, command } as Partial<BridgeMessage> & { type: string }, 15_000) as unknown as PtyCreatedLike;
  if (notFound(reply)) return true;
  bridge.send({ type: "PTY_KILL", sessionId } as Partial<BridgeMessage> & { type: string });
  return false;
}

/** Use the engine's resolved CLI so the embedded terminal runs the same binary; otherwise defer to the login shell PATH. */
export async function bridgeResolveAgentBinary(
  bridge: RuntimeClient,
  agentId: string,
  { configuredOnly = false, timeoutMs = 5_000 } = {},
): Promise<string> {
  try {
    const resp = (await bridge.request(
      {
        type: "RESOLVE_AGENT_BINARY",
        agentId,
        ...(configuredOnly ? { configuredOnly: true } : {}),
      } as Partial<BridgeMessage> & { type: string },
      timeoutMs,
    )) as { path?: string; resolvedVia?: string };
    if (configuredOnly && resp.resolvedVia !== "override") return agentId;
    return typeof resp.path === "string" && resp.path ? resp.path : agentId;
  } catch {
    return agentId;
  }
}

/** Only the Local engine exposes PID roots for all its terminals; a missing field does not prove there are none. */
export async function bridgePtyProcessPids(
  bridge: RuntimeClient,
  timeoutMs = 10_000,
): Promise<number[]> {
  return (await bridgePtyProcessCensus(bridge, timeoutMs)).pids;
}

export interface PtyProcessCensus {
  pids: number[];
  /** Root PID → `w-310 · zeros`, for agent and terminal roots the engine could place. */
  workspaces: Map<number, string>;
}

const PROCESS_WORKSPACE_LABEL = /^w-\d{1,10}(?: · [\w.-]{1,40})?$/;

function validPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid >= 0 && pid <= 2_147_483_647;
}

export async function bridgePtyProcessCensus(
  bridge: RuntimeClient,
  timeoutMs = 10_000,
): Promise<PtyProcessCensus> {
  const resp = (await bridge.request(
    { type: "PTY_LIST" } as Partial<BridgeMessage> & { type: string },
    timeoutMs,
  )) as {
    processPids?: unknown[];
    processWorkspaces?: unknown;
  };
  if (!Array.isArray(resp.processPids)) {
    throw new Error("PTY_LIST returned no local process PID snapshot");
  }
  const pids = resp.processPids.map((pid) => {
    if (!validPid(pid)) {
      throw new Error("PTY_LIST returned an invalid local process PID");
    }
    return pid;
  });
  // Labels are optional: an older engine omits them and a bad entry is dropped.
  const workspaces = new Map<number, string>();
  if (Array.isArray(resp.processWorkspaces)) {
    for (const entry of resp.processWorkspaces as { pid?: unknown; workspace?: unknown }[]) {
      if (validPid(entry?.pid) && entry.pid > 0 && typeof entry.workspace === "string" &&
          PROCESS_WORKSPACE_LABEL.test(entry.workspace)) workspaces.set(entry.pid, entry.workspace);
    }
  }
  return { pids, workspaces };
}

/** The legacy native-shape list is not the shared registry or the PID census. */
export async function bridgePtyList(
  _bridge: RuntimeClient,
): Promise<PtySessionInfo[]> {
  return [];
}

export interface PtyTerminalLike {
  sessionId: string;
  workspaceId: string | null;
  cwd: string;
  createdAt: number;
  /** True when the shell exited in place (shown as "(exited)", restartable). */
  exited?: boolean;
}

/** The engine filters relay discovery and independently authorizes reattach against the stored workspace. */
export async function bridgePtyTerminals(
  bridge: RuntimeClient,
  workspaceId?: string,
  timeoutMs = 10_000,
): Promise<PtyTerminalLike[]> {
  const resp = (await bridge.request(
    {
      type: "PTY_LIST",
      ...(workspaceId ? { workspaceId } : {}),
    } as Partial<BridgeMessage> & { type: string },
    timeoutMs,
  )) as { terminals?: PtyTerminalLike[] };
  if (!Array.isArray(resp.terminals)) {
    throw new Error("PTY_LIST returned an invalid terminal snapshot");
  }
  return resp.terminals;
}

/** A change push invalidates the shared list; it does not carry the replacement snapshot. */
export function subscribeBridgePtyTerminalsChanged(
  bridge: RuntimeClient,
  handler: () => void,
): () => void {
  return bridge.on("PTY_TERMINALS_CHANGED", () => handler());
}

/** Subscribers receive all owned sessions and must filter by sessionId. */
export function subscribeBridgePtyData(
  bridge: RuntimeClient,
  handler: (evt: PtyDataEvent) => void,
): () => void {
  return bridge.on("PTY_DATA", (msg) => {
    const m = msg as unknown as PtyDataLike;
    if (m.clear !== true) terminalEchoMetrics.output(m.sessionId);
    const outputOffset = offset(m.outputOffset);
    handler({ sessionId: m.sessionId, data: m.data, ...(outputOffset === undefined ? {} : { outputOffset }), ...(m.clear === true ? { clear: true } : {}), ...aboutCommand(m) });
  });
}

function outputPosition(resp: PtyCreatedLike): { outputStream?: string; outputOffset?: number } {
  const outputStream = stream(resp.outputStream), outputOffset = offset(resp.outputOffset);
  return outputStream !== undefined && outputOffset !== undefined ? { outputStream, outputOffset } : {};
}

export function subscribeBridgePtyExit(
  bridge: RuntimeClient,
  handler: (evt: PtyExitEvent) => void,
): () => void {
  return bridge.on("PTY_EXIT", (msg) => {
    const m = msg as unknown as PtyExitLike;
    if (m.requestId !== undefined) return;
    terminalEchoMetrics.closed(m.sessionId);
    handler({
      sessionId: m.sessionId,
      exitCode: m.exitCode,
      signal: m.signal,
      reason: m.reason,
      ...(m.idle && isRemoteDestinationValue(m.sessionId) && { idle: true }),
      ...(m.aside === true && { aside: true }),
    });
  });
}

/** A cloud terminal on this Mac's direct socket: its output and exit arrive from main, whichever bridge is active. */
export function subscribeDirectPtyStreams(
  handlers: { data?(evt: PtyDataEvent): void; exit?(evt: PtyExitEvent): void },
): () => void {
  const offData = handlers.data ? subscribeDirectPtyData((m) => {
    const sessionId = String(m.sessionId);
    if (m.clear !== true) terminalEchoMetrics.output(sessionId);
    const outputOffset = offset(m.outputOffset);
    handlers.data!({ sessionId, data: typeof m.data === "string" ? m.data : "",
      ...(outputOffset === undefined ? {} : { outputOffset }), ...(m.clear === true ? { clear: true } : {}), ...aboutCommand(m) });
  }) : () => {};
  const offExit = handlers.exit ? subscribeDirectPtyExit((m) => {
    const sessionId = String(m.sessionId);
    terminalEchoMetrics.closed(sessionId);
    handlers.exit!({
      sessionId,
      exitCode: typeof m.exitCode === "number" ? m.exitCode : null,
      signal: typeof m.signal === "number" ? m.signal : null,
      reason: m.reason as PtyExitReason | undefined,
    });
  }) : () => {};
  return () => { offData(); offExit(); };
}
