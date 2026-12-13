import { createContext, useContext, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { matchesShortcutLetter } from "@/renderer/shared/lib/shortcut-letter";

/** A folded step in a transcript: a work group, plus the Thinking rows it holds. */
export interface StepDisclosure {
  open(): boolean;
  setOpen(open: boolean): void;
}

/** The steps mounted in one chat transcript. Entries leave with their rows,
 * so steps that arrive later start with the normal folding rule. */
export function createStepDisclosures() {
  const entries = new Set<StepDisclosure>();
  return {
    register(entry: StepDisclosure): () => void {
      entries.add(entry);
      return () => {
        entries.delete(entry);
      };
    },
    /** Opens every step when any is folded, otherwise folds them all. */
    toggle(): boolean {
      if (!entries.size) return false;
      const all = [...entries];
      const open = all.some((entry) => !entry.open());
      for (const entry of all) entry.setOpen(open);
      return true;
    },
  };
}
export type StepDisclosures = ReturnType<typeof createStepDisclosures>;

export const StepDisclosuresContext = createContext<StepDisclosures | null>(null);

/** Registers this row with its chat's steps while `entry` is present. */
export function useStepDisclosure(entry: StepDisclosure | null): void {
  const steps = useContext(StepDisclosuresContext);
  const latest = useRef(entry);
  useLayoutEffect(() => {
    latest.current = entry;
  });
  const present = entry !== null;
  useLayoutEffect(() => {
    if (!steps || !present) return;
    return steps.register({
      open: () => latest.current?.open() ?? true,
      setOpen: (open) => latest.current?.setOpen(open),
    });
  }, [steps, present]);
}

/** ⌃O: Control alone, so ⌘O (open in default app) keeps its meaning. */
export function isToggleStepsShortcut(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing">,
): boolean {
  return event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !event.isComposing &&
    matchesShortcutLetter(event, "o");
}

// The palette acts on the one chat whose transcript is active and visible.
let active: { steps: StepDisclosures } | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

export function setActiveChatSteps(steps: StepDisclosures): () => void {
  const owner = { steps };
  active = owner;
  emit();
  return () => {
    if (active !== owner) return;
    active = null;
    emit();
  };
}

export function toggleActiveChatSteps(): boolean {
  return active?.steps.toggle() ?? false;
}

const hasActiveChatSteps = () => active !== null;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function useHasActiveChatSteps(): boolean {
  return useSyncExternalStore(subscribe, hasActiveChatSteps, hasActiveChatSteps);
}
