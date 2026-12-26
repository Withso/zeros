import { useSyncExternalStore } from "react";

/** Frame playback as the Properties panel header offers it (decision Q3: Play
 * is not on the frame label). The canvas owns playback; it publishes the
 * frame that plays and a toggle, and the header only reads them. */
export type DesignFramePlaybackControl = {
  /** The frame that plays now, if any. */
  playing: { readonly file: string; readonly title: string } | null;
  /** The canvas cannot start playback now: it is hidden, renaming or editing text. */
  disabled: boolean;
  toggle(file: string): void;
};

const controls = new Map<string, DesignFramePlaybackControl>();
const listeners = new Set<() => void>();

const same = (a: DesignFramePlaybackControl, b: DesignFramePlaybackControl) =>
  a.disabled === b.disabled && a.toggle === b.toggle &&
  a.playing?.file === b.playing?.file && a.playing?.title === b.playing?.title;

/** `null` withdraws the control; pass the toggle that published it so a
 * canvas that unmounts late never withdraws a newer canvas's control. */
export function publishDesignFramePlayback(workspaceId: string, control: DesignFramePlaybackControl | null,
  publisher?: DesignFramePlaybackControl["toggle"]): void {
  const current = controls.get(workspaceId);
  if (control === null) {
    if (!current || (publisher && current.toggle !== publisher)) return;
    controls.delete(workspaceId);
  } else {
    if (current && same(current, control)) return;
    controls.set(workspaceId, control);
  }
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const designFramePlayback = (workspaceId: string): DesignFramePlaybackControl | null => controls.get(workspaceId) ?? null;

export function useDesignFramePlayback(workspaceId: string | null | undefined): DesignFramePlaybackControl | null {
  const read = () => (workspaceId ? controls.get(workspaceId) ?? null : null);
  return useSyncExternalStore(subscribe, read, read);
}
