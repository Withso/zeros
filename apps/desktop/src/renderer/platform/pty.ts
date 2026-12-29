// Both native and relay clients use the engine as terminal authority.
import type { RuntimeClient } from "./bridge/ws-client";
import type { PtyExitReason, PtyWriteMessage } from "@zeros/protocol/messages";
import {
  getActiveBridge,
  onActiveBridgeChange,
} from "./bridge/active-bridge";
import {
  bridgePtyCreate,
  bridgePtyWrite,
  bridgePtyClear,
  bridgePtyResize,
  bridgePtyKill,
  bridgePtyList,
  bridgePtyProcessCensus,
  type PtyProcessCensus,
  bridgePtyTerminals,
  bridgeResolveAgentBinary,
  subscribeBridgePtyData,
  subscribeBridgePtyExit,
  subscribeBridgePtyTerminalsChanged,
  subscribeDirectPtyStreams,
  type PtyTerminalLike,
} from "./bridge/pty-bridge";

export type { PtyTerminalLike };

/** A terminal can attach before the root provider publishes its bridge; wait briefly for it. */
function getBridgeReady(timeoutMs = 4000): Promise<RuntimeClient | null> {
  const now = getActiveBridge();
  if (now) return Promise.resolve(now);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (b: RuntimeClient | null) => {
      if (settled) return;
      settled = true;
      off();
      clearTimeout(timer);
      resolve(b);
    };
    const off = onActiveBridgeChange((b) => {
      if (b) finish(b);
    });
    const timer = setTimeout(() => finish(getActiveBridge()), timeoutMs);
  });
}

export interface PtySessionInfo {
  sessionId: string;
  pid: number;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  reattached?: boolean;
  /** Reattach gets a bounded snapshot of the resolved grid, not raw history that can replay stale redraws. */
  replay?: string;
  replayObservedAt?: number;
  /** Only old scrollback is dropped; the visible screen stays intact. */
  replayTruncated?: boolean;
  replayBytes?: number;
  /** Cloud: the shell's output identity and the offset at the end of `replay`. */
  outputStream?: string;
  outputOffset?: number;
  /** Cloud: `replay` is only the output after the create's `resumeFrom`, to append to the kept view. */
  resumed?: boolean;
}

/** The last output a view applied, from which a reattach on the direct socket may resume. */
export interface PtyOutputPosition {
  outputStream: string;
  outputOffset: number;
}

export interface PtyDataEvent {
  sessionId: string;
  data: string;
  /** Cloud: the shell's output offset at the end of `data`. */
  outputOffset?: number;
  /** Someone cleared the terminal here; `data` is empty. */
  clear?: true;
}

export interface PtyExitEvent {
  idle?: boolean;
  sessionId: string;
  exitCode: number | null;
  signal: number | null;
  /** Infrastructure failure. Absent means a real shell process exited. */
  reason?: PtyExitReason;
}

export async function ptyCreate(args: {
  sessionId: string;
  cwd: string;
  cols: number;
  rows: number;
  /** One-shot terminals stay out of the shared registry; their caller must dispose of them. */
  ephemeral?: boolean;
  loginProvider?: "claude" | "codex";
  /** Only the cloud worker can restore a plain shell's last screen and directory after restart. */
  restore?: boolean;
  /** A kept view reattaching on the direct socket: the worker answers with only the output since, when it still has it. */
  resumeFrom?: PtyOutputPosition;
  /** Scrollback size per terminal; the engine or worker mirror keeps as much. */
  scrollbackBytes?: number;
}): Promise<PtySessionInfo | null> {
  // Pass cwd unchanged; the engine resolves either a workspace ID or a path.
  const bridge = await getBridgeReady();
  return bridge ? bridgePtyCreate(bridge, args) : null;
}

/** Use the engine-selected agent binary; without the bridge, let the shell resolve the bare name. */
export async function resolveAgentBinary(agentId: string): Promise<string> {
  const bridge = await getBridgeReady();
  if (!bridge) return agentId;
  return bridgeResolveAgentBinary(bridge, agentId);
}

export async function resolveConfiguredAgentBinary(
  agentId: "claude" | "codex",
): Promise<string | undefined> {
  const bridge = getActiveBridge();
  if (bridge?.executionIdentity?.kind !== "local") return undefined;
  const path = await bridgeResolveAgentBinary(bridge, agentId, { configuredOnly: true });
  if (bridge !== getActiveBridge() || path === agentId) return undefined;
  return path;
}

export async function ptyWrite(
  args: Pick<PtyWriteMessage, "sessionId" | "data" | "inputSource">,
): Promise<void> {
  const bridge = getActiveBridge();
  if (bridge) bridgePtyWrite(bridge, args);
}

/** Clears every copy of the terminal: other views, its history and what a reload brings back. */
export async function ptyClear(args: { sessionId: string }): Promise<void> {
  const bridge = getActiveBridge();
  if (bridge) bridgePtyClear(bridge, args);
}

export async function ptyResize(args: {
  sessionId: string;
  cols: number;
  rows: number;
}): Promise<void> {
  const bridge = getActiveBridge();
  if (bridge) bridgePtyResize(bridge, args);
}

export async function ptyKill(args: { sessionId: string }): Promise<void> {
  const bridge = getActiveBridge();
  if (bridge) bridgePtyKill(bridge, args);
}

export async function ptyList(): Promise<PtySessionInfo[]> {
  const bridge = getActiveBridge();
  return bridge ? bridgePtyList(bridge) : [];
}

/** An empty census authoritatively means no terminal roots; null is unknown. */
export async function ptyProcessCensus(
  timeoutMs = 1_000,
): Promise<PtyProcessCensus | null> {
  const bridge = getActiveBridge();
  if (!bridge) return null;
  try {
    return await bridgePtyProcessCensus(bridge, timeoutMs);
  } catch {
    // An older or relay peer may not provide the census; treating that as empty would misattribute terminal CPU.
    return null;
  }
}

/** Each subscriber receives all sessions; filter by sessionId. */
export async function onPtyData(
  handler: (evt: PtyDataEvent) => void,
): Promise<() => void> {
  const offBridge = bindBridgeStream(subscribeBridgePtyData, handler);
  const offDirect = subscribeDirectPtyStreams({ data: handler });
  return () => { offBridge(); offDirect(); };
}

export async function onPtyExit(
  handler: (evt: PtyExitEvent) => void,
): Promise<() => void> {
  const offBridge = bindBridgeStream(subscribeBridgePtyExit, handler);
  const offDirect = subscribeDirectPtyStreams({ exit: handler });
  return () => { offBridge(); offDirect(); };
}


/** Bind again when the bridge appears or changes, including after a reconnect. */
function bindBridgeStream<E>(
  subscribe: (bridge: RuntimeClient, handler: (evt: E) => void) => () => void,
  handler: (evt: E) => void,
): () => void {
  let inner: (() => void) | null = null;
  const rebind = (bridge: RuntimeClient | null) => {
    if (inner) {
      inner();
      inner = null;
    }
    if (bridge) inner = subscribe(bridge, handler);
  };
  rebind(getActiveBridge());
  const off = onActiveBridgeChange(rebind);
  return () => {
    off();
    if (inner) inner();
  };
}

/** Null is an unavailable shared registry, not permission to prune terminals from a prior snapshot. */
export async function ptyTerminals(
  workspaceId?: string,
): Promise<PtyTerminalLike[] | null> {
  const bridge = getActiveBridge();
  if (!bridge) return null;
  try {
    return await bridgePtyTerminals(bridge, workspaceId);
  } catch {
    return null;
  }
}

export function onPtyTerminalsChanged(handler: () => void): () => void {
  return bindBridgeStream<void>(
    (bridge, h) => subscribeBridgePtyTerminalsChanged(bridge, () => h()),
    () => handler(),
  );
}
