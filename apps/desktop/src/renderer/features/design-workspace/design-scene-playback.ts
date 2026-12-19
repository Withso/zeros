import { useLayoutEffect, useState, type MutableRefObject } from "react";
import type { DesignPreviewClient } from "./design-preview-client";
import type { SceneView } from "./design-scene-viewport";
import { toast } from "../../shared/ui/primitives";

export function useDesignScenePlayback(client: DesignPreviewClient, state: MutableRefObject<SceneView>,
  driver: MutableRefObject<{ requestPaint(): void } | undefined>, file: string | undefined,
  directory: string, directoryId: string, revision: string, refresh: number) {
  const [current, select] = useState<string>();
  const play = client.play;
  const key = file && JSON.stringify([file, directory, directoryId, revision, refresh]);
  const playing = !!key && key === current;
  useLayoutEffect(() => {
    if (!playing || !file || !play) { select(undefined); return; }
    const controller = new AbortController();
    const { signal } = controller;
    const target = { directory, directoryId, revision, frameId: file };
    const player: NonNullable<SceneView["playback"]> = { file, stop: () => select(undefined) };
    state.current.playback = player;
    let session: string | undefined;
    const stop = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) player.stop();
    };
    window.addEventListener("keydown", stop);
    async function run() {
      let picture = await play!({ ...target, playback: { kind: "start" } }, signal);
      session = picture?.session;
      if (!session) throw new Error("Playback unavailable.");
      while (picture && !signal.aborted) {
        const image = new Image();
        image.src = "data:image/png;base64," + picture.png;
        await image.decode();
        if (signal.aborted) break;
        player.image = image;
        driver.current?.requestPaint();
        picture = await play!({ ...target, playback: { kind: "next", session } }, signal);
      }
    }
    void run().catch(() => {
      if (!signal.aborted) toast.error("Couldn’t play frame");
    }).finally(() => { if (!signal.aborted) player.stop(); });
    return () => {
      window.removeEventListener("keydown", stop);
      controller.abort();
      if (session) void play({ ...target, playback: { kind: "close", session } }, AbortSignal.timeout(2000)).catch(() => {});
      // Settle the scene view and canvas driver current at cleanup, which may have replaced the ones at start.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      if (state.current.playback === player) state.current.playback = undefined;
      // eslint-disable-next-line react-hooks/exhaustive-deps
      driver.current?.requestPaint();
    };
  }, [play, playing, file, state, driver, directory, directoryId, revision, refresh]);
  return file && play ? { playing, toggle: () => select(playing ? undefined : key) } : undefined;
}
