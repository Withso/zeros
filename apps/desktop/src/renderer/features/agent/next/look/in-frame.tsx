import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Frame } from "./frame";
import { arrange, changeFrame, EMPTY_FRAME, type FrameChange, type FramePiece } from "./frame-order";
import { RoundRow } from "./round";

/** What the frame asks of the box in it. */
interface BoxAt {
  /** Somebody writes right now. Then what needs them comes as its small button, so that no key answers it by accident. */
  isWriting?: () => boolean;
  /** Puts the keyboard into the box. */
  focus?: () => void;
}
interface Host {
  open: FramePiece | null;
  buttons: readonly FramePiece[];
  /** Where the open piece is drawn: in the frame, and above the small buttons. null: there is no box now. */
  slots: { frame: HTMLElement | null; beside: HTMLElement | null };
  slot: (place: "frame" | "beside", element: HTMLElement | null) => void;
  box: { current: BoxAt };
  put: (piece: FramePiece) => void;
  take: (id: string) => void;
  fold: (id: string) => void;
  press: (piece: FramePiece) => void;
}
const HostContext = createContext<Host | null>(null);
const NO_BOX = { hasBox: false };
const BOX = { hasBox: true };

/** Whether this chat has a frame now. Where there is none (somebody only reads), what would stand in it says so in the chat. */
export const useFrame = (): { hasBox: boolean } => (useContext(HostContext)?.slots.frame ? BOX : NO_BOX);

/** Stands around a whole chat, so that a piece can hang itself in from anywhere in it. Only here is decided what is open. */
export function FrameProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState(EMPTY_FRAME);
  const [slots, setSlots] = useState<Host["slots"]>({ frame: null, beside: null });
  const now = useRef(EMPTY_FRAME), places = useRef(slots), box = useRef<BoxAt>({});
  const { open, buttons } = useMemo(() => arrange(state), [state]);

  const actions = useMemo(() => {
    const change = (what: FrameChange) => {
      const next = changeFrame(now.current, what);
      if (next === now.current) return;
      now.current = next;
      setState(next);
    };
    // What had the keyboard was answered, or something else took its place. It goes on in the box, never in what came, unless somebody took it meanwhile.
    const keepKeyboard = (what: FrameChange) => {
      const before = now.current, had = document.activeElement?.closest("[data-in-frame]")?.getAttribute("data-in-frame");
      change(what);
      if (!had || now.current === before || arrange(before).open?.id !== had || arrange(now.current).open?.id === had) return;
      requestAnimationFrame(() => {
        const at = document.activeElement;
        if (!at || at === document.body || at.closest("[inert]")) box.current.focus?.();
      });
    };
    // The keyboard goes along: to the button of what was folded, and into what was opened.
    const focus = (find: () => HTMLElement | null | undefined) => void requestAnimationFrame(() => find()?.focus({ preventScroll: true }));
    return {
      slot(place: "frame" | "beside", element: HTMLElement | null) {
        if (places.current[place] === element) return;
        places.current = { ...places.current, [place]: element };
        setSlots(places.current);
      },
      put: (piece: FramePiece) => keepKeyboard({ put: piece, writes: box.current.isWriting?.() }),
      take: (id: string) => keepKeyboard({ take: id }),
      fold(id: string) {
        change({ fold: id });
        focus(() => places.current.frame?.closest("[data-frame-host]")?.querySelector<HTMLElement>(`[data-round="${CSS.escape(id)}"]`));
      },
      open(piece: FramePiece) {
        change({ open: piece.id });
        if (piece.rank !== "beside") focus(() => places.current.frame?.querySelector<HTMLElement>(`[data-in-frame="${CSS.escape(piece.id)}"]`));
      },
    };
  }, []);
  const host = useMemo<Host>(() => ({
    open, buttons, slots, box, slot: actions.slot, put: actions.put, take: actions.take, fold: actions.fold,
    press: (piece) => (piece === open ? actions.fold(piece.id) : actions.open(piece)),
  }), [open, buttons, slots, actions]);
  return <HostContext.Provider value={host}>{children}</HostContext.Provider>;
}

const useHost = () => {
  const host = useContext(HostContext);
  if (!host) throw new Error("The frame needs a FrameProvider around its chat");
  return host;
};

/** Draws the frame around the box, the small round buttons above it and the list above those. */
export function FrameHost({ end, isWriting, focusBox, boxHidden, children }: {
  /** At the right end of the small buttons: the arrow to the newest message. */
  end?: ReactNode;
  isWriting?: BoxAt["isWriting"];
  focusBox?: BoxAt["focus"];
  /** Nothing stands below the frame now, neither the box nor anything in its place. */
  boxHidden?: boolean;
  /** The box. */
  children: ReactNode;
}) {
  const { open, buttons, slot, press, box } = useHost();
  // Set while drawing: a piece that comes with this same change asks before any effect of the host ran.
  box.current = { isWriting, focus: focusBox };
  useLayoutEffect(() => () => { box.current = {}; }, [box]);
  const setFrame = useCallback((element: HTMLElement | null) => slot("frame", element), [slot]);
  const setBeside = useCallback((element: HTMLElement | null) => slot("beside", element), [slot]);
  const row = buttons.map((piece) => ({ id: piece.id, ...piece.button, open: piece === open, onClick: () => press(piece) }));
  return (
    <div data-frame-host="" className={boxHidden && !open && row.length === 0 && !end ? "hidden" : "flex min-w-0 flex-col gap-2"}>
      <div ref={setBeside} className={open?.rank === "beside" ? "min-w-0" : "hidden"} />
      <RoundRow buttons={row} end={end} />
      <Frame top={<div ref={setFrame} className="min-w-0" />} open={!!open && open.rank !== "beside"}>{children}</Frame>
    </div>
  );
}

/**
 * Hangs a piece into the frame, from anywhere in the chat. Its content stays
 * while it is folded, so what somebody began to answer isn't lost, but it can't
 * be reached then: gate keys and timers with `open`. Give it a `key` with its
 * id. Without a box it draws nothing (useFrame).
 */
export function InFrame({ id, rank, button, children }: FramePiece & { children: (piece: { open: boolean; fold: () => void }) => ReactNode }) {
  const { put, take, fold, slots, open: inFront } = useHost();
  useLayoutEffect(() => put({ id, rank, button }));
  useLayoutEffect(() => () => take(id), [id, take]);
  const open = inFront?.id === id, slot = rank === "beside" ? slots.beside : slots.frame;
  if (!slot) return null;
  return createPortal(
    <div data-in-frame={id} tabIndex={-1} className={open ? "min-w-0 outline-none" : "hidden"} {...(open ? {} : { inert: "" })}>
      {children({ open, fold: () => fold(id) })}
    </div>,
    slot,
  );
}
