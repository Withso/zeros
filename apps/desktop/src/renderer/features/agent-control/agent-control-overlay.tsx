import { useCallback, useEffect, useRef, useState } from "react";

import type { AgentControlOverlayState } from "../../../../electron/agent-control/channels";
import { AgentControlBar } from "./agent-control-bar";

/** What `agent-control-preload` exposes to the bar page. */
export interface AgentControlOverlayBridge {
  /** Subscribes, then asks main for the current state. */
  onState(listener: (state: unknown) => void): () => void;
  stop(): void;
  /** Browser pages: hand the page to the person, pausing the agent. Absent
   * on an older preload. */
  takeOver?(): void;
  /** Browser pages: hand a taken-over page back to the agent. */
  resume?(): void;
  /** Whether the pointer is over Stop. The computer-use bar floats over
   * other apps and lets every other click through. */
  setInteractive?(interactive: boolean): void;
}

const HIDDEN: AgentControlOverlayState = {
  title: "",
  detail: "",
  visible: false,
};

export function readAgentControlOverlayState(
  value: unknown,
): AgentControlOverlayState | null {
  if (!value || typeof value !== "object") return null;
  const { title, detail, visible, escapeHint, mode, takeOver, attention } =
    value as Record<string, unknown>;
  if (
    typeof title !== "string" ||
    typeof detail !== "string" ||
    typeof visible !== "boolean" ||
    (escapeHint !== undefined && typeof escapeHint !== "boolean")
  ) {
    return null;
  }
  // An older main sends no escapeHint: its page bar answered to Esc.
  const state: AgentControlOverlayState = {
    title,
    detail,
    visible,
    escapeHint: escapeHint !== false,
  };
  if (mode === "agent" || mode === "waiting" || mode === "paused") {
    state.mode = mode;
  }
  if (takeOver === true) state.takeOver = true;
  if (typeof attention === "number" && Number.isSafeInteger(attention)) {
    state.attention = attention;
  }
  return state;
}

/** The same Esc the controlled page answers to (`browserInputStopsAgent`). */
export function isAgentControlStopKey(
  event: Pick<
    KeyboardEvent,
    "key" | "metaKey" | "ctrlKey" | "altKey" | "isComposing"
  >,
): boolean {
  return (
    event.key === "Escape" &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.isComposing
  );
}

/** Stop is the only control in the pill. */
export function isAgentControlStopTarget(target: EventTarget | null): boolean {
  const element = target as Partial<Pick<Element, "closest">> | null;
  return (
    typeof element?.closest === "function" &&
    element.closest("button:not(:disabled)") !== null
  );
}

/** How long a click on the locked page lights Take over. */
export const AGENT_CONTROL_TAKE_OVER_LIGHT_MS = 1_200;

/** The pill inside the transparent view main sizes with
 * `agentControlOverlayBounds`; the padding leaves room for its shadow. */
export function AgentControlOverlayFrame({
  state,
  stopping,
  onStop,
  pending = false,
  takeOverLit = false,
  onTakeOver,
  onResume,
}: {
  state: AgentControlOverlayState;
  stopping: boolean;
  onStop: () => void;
  /** Take over or Resume was pressed and main has not answered yet. */
  pending?: boolean;
  takeOverLit?: boolean;
  onTakeOver?: () => void;
  onResume?: () => void;
}) {
  const paused = state.mode === "paused";
  return (
    <div className="flex h-screen items-end justify-center px-6 pb-4">
      <AgentControlBar
        variant="pill"
        title={state.title}
        detail={state.detail}
        visible={state.visible}
        stopLabel={`Stop ${state.title}`}
        stopping={stopping}
        onStop={onStop}
        escapeHint={state.escapeHint !== false}
        waiting={state.mode === "waiting"}
        takeOver={
          state.takeOver && onTakeOver && !paused
            ? { onTakeOver, lit: takeOverLit, pending }
            : undefined
        }
        onResume={paused ? onResume : undefined}
        resuming={pending}
      />
    </div>
  );
}

export function AgentControlOverlay({
  bridge,
}: {
  bridge: AgentControlOverlayBridge;
}) {
  const [state, setState] = useState(HIDDEN);
  const [stopping, setStopping] = useState(false);
  const [pending, setPending] = useState(false);
  const [lit, setLit] = useState(false);
  const attentionRef = useRef<number | undefined>(undefined);

  useEffect(
    () =>
      bridge.onState((value) => {
        const next = readAgentControlOverlayState(value);
        if (!next) return;
        setState(next);
        setStopping(false);
        setPending(false);
      }),
    [bridge],
  );

  // A click on the locked page raises `attention`; light Take over briefly.
  useEffect(() => {
    const previous = attentionRef.current;
    attentionRef.current = state.attention;
    if (
      state.attention === undefined ||
      previous === undefined ||
      state.attention === previous
    ) {
      return;
    }
    setLit(true);
    const timer = setTimeout(() => setLit(false), AGENT_CONTROL_TAKE_OVER_LIGHT_MS);
    return () => clearTimeout(timer);
  }, [state.attention]);

  const stop = useCallback(() => {
    setStopping(true);
    bridge.stop();
  }, [bridge]);

  const takeOver = useCallback(() => {
    setPending(true);
    setLit(false);
    bridge.takeOver?.();
  }, [bridge]);

  const resume = useCallback(() => {
    setPending(true);
    bridge.resume?.();
  }, [bridge]);

  useEffect(() => {
    // The computer-use bar never takes the user's keys.
    if (!state.visible || state.escapeHint === false) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isAgentControlStopKey(event)) return;
      event.preventDefault();
      stop();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [state.visible, state.escapeHint, stop]);

  useEffect(() => {
    const setInteractive = bridge.setInteractive?.bind(bridge);
    if (!setInteractive || !state.visible) return;
    let interactive = false;
    const report = (next: boolean) => {
      if (next === interactive) return;
      interactive = next;
      setInteractive(next);
    };
    const onPointerMove = (event: PointerEvent) =>
      report(isAgentControlStopTarget(event.target));
    const onPointerLeave = () => report(false);
    window.addEventListener("pointermove", onPointerMove);
    document.documentElement.addEventListener("pointerleave", onPointerLeave);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      document.documentElement.removeEventListener(
        "pointerleave",
        onPointerLeave,
      );
      report(false);
    };
  }, [bridge, state.visible]);

  return (
    <AgentControlOverlayFrame
      state={state}
      stopping={stopping}
      onStop={stop}
      pending={pending}
      takeOverLit={lit}
      onTakeOver={bridge.takeOver ? takeOver : undefined}
      onResume={bridge.resume ? resume : undefined}
    />
  );
}
