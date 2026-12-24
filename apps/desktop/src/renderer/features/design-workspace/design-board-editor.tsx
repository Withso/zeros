import { DESIGN_HISTORY_ENTRY_LIMIT } from "@zeros/protocol/design-runtime";
import React, { useLayoutEffect, useRef, useState } from "react";
import { Redo2, Undo2 } from "./design-icons";
import type { BoardAction, BoardResult, DesignLayers } from "@zeros/protocol/cloud-design";
import type { DesignCanvasItemInput } from "../../platform/bridge/design-bridge";
import { toast } from "../../shared/ui/primitives";
import { DesignToolbarButton } from "./design-inspector-kit";
import type { DesignPreviewClient, PreviewRevision } from "./design-preview-client";
import type { SceneView } from "./design-scene-viewport";

type Creation = { frame: string; group?: string[]; previous: string[]; camera?: SceneView["camera"] };
type Entry = {
  creation?: Creation;
  token: string;
  item?: { id: string; before: boolean; after: boolean };
  layer?: { frameId: string; nodeId: string; expectedRevision: string; before: string[]; after: string[] };
};
type Step = Entry & { pageId: string };
type History = { undo: Step[]; redo: Step[] };
type Destination = { pageId: string; item?: string | null; frame?: string };
export type BoardHistory = { owner: string; revision: string; history: History;
  resume?: { destination: Destination; queued: (keyof History)[] };
};
type Navigation = {
  cache: React.MutableRefObject<BoardHistory | undefined>;
  visit(page: string): void;
  selectItem(id: string | null): void;
};
export interface DesignBoardEditor {
  apply(action: BoardAction): Promise<BoardResult>;
  record(entry: Entry): void;
  busy: boolean;
}

export function useDesignBoard(client: DesignPreviewClient, target: PreviewRevision, pageId: string,
  active: boolean, refresh: () => void, confirmedRefresh: number, view: SceneView, navigation: Navigation) {
  const owner = JSON.stringify([target.directoryId, target.directory]);
  const [initial] = useState(() => {
    const saved = navigation.cache.current;
    return active && saved?.owner === owner && saved.revision === target.revision ? saved : undefined;
  });
  const [history, setHistory] = useState<History>(() => initial?.history ?? { undo: [], redo: [] });
  const resume = initial?.resume?.destination.pageId === pageId ? initial.resume : undefined;
  const queued = useRef<(keyof History)[]>(resume?.queued ?? []);
  const destination = useRef<Destination | undefined>(resume?.destination);
  const restoreLayer = useRef<(frameId: string, document: DesignLayers, selection: string[]) => void>();
  const [saving, setSaving] = useState(false);
  const [waitingFor, setWaitingFor] = useState<string>();
  const request = useRef<AbortController>();
  const revalidate = useRef<() => void>();
  const pendingSelection = useRef<{ creation: Creation; undo: boolean; camera: SceneView["camera"] }>();
  const revision = useRef(target.revision);
  const lastRead = useRef(confirmedRefresh);
  const busy = saving || (!!waitingFor && target.revision !== waitingFor);
  useLayoutEffect(() => {
    // A second writer may already have reverted the canvas by the time
    // the post-save read returns. Retire stale history even at the old hash.
    const confirmed = lastRead.current !== confirmedRefresh;
    lastRead.current = confirmedRefresh;
    if (revision.current !== target.revision || (waitingFor && confirmed)) {
      if (waitingFor !== target.revision) {
        queued.current = [];
        destination.current = undefined;
        navigation.cache.current = undefined;
        setHistory({ undo: [], redo: [] });
      }
      const pending = pendingSelection.current;
      pendingSelection.current = undefined;
      if (pending && waitingFor === target.revision && active && pending.camera === view.camera) {
        // Apply selection before attaching the new scene, so opening demand
        // includes the created frame and no stale frame can be revealed.
        view.selection = pending.undo ? pending.creation.previous : pending.creation.group ?? [pending.creation.frame];
        if (pending.creation.camera) {
          if (pending.undo) view.camera = { ...pending.creation.camera };
          else view.fitCreated = pending.creation.frame;
        }
      }
      revision.current = target.revision;
      setWaitingFor(undefined);
    }
  }, [target.revision, waitingFor, confirmedRefresh, active, view, navigation.cache]);
  useLayoutEffect(() => {
    if (!active || busy) return;
    navigation.cache.current = { owner, revision: target.revision, history };
    const go = destination.current;
    destination.current = undefined;
    if (go && go.pageId !== pageId) {
      navigation.cache.current.resume = { destination: go, queued: queued.current.splice(0) };
      navigation.visit(go.pageId);
      return;
    }
    if (go?.frame && !view.selection.includes(go.frame)) {
      view.selection = [go.frame];
      if (go === resume?.destination) view.fitCreated = go.frame;
    }
    if (go && go.item !== undefined) navigation.selectItem(go.item);
    const next = queued.current.shift();
    if (next) step(next);
  });
  useLayoutEffect(() => () => {
    queued.current = [];
    destination.current = undefined;
    request.current?.abort();
    request.current = undefined;
  }, [active, client]);
  useLayoutEffect(() => { if (!active) setSaving(false); }, [active]);

  const record = (change: Entry, step?: keyof History) => {
    const entry = { ...change, pageId: step ? history[step].at(-1)!.pageId : pageId };
    setHistory(({ undo, redo }) => ({
      undo: step === "undo" ? undo.slice(0, -1) : [...undo, entry].slice(-DESIGN_HISTORY_ENTRY_LIMIT),
      redo: step === "undo" ? [...redo, entry] : step === "redo" ? redo.slice(0, -1) : [],
    }));
  };

  async function apply(action: BoardAction, step?: keyof History): Promise<BoardResult> {
    if (!active || busy || request.current || !client.board) throw new Error("Canvas unavailable.");
    const controller = request.current = new AbortController();
    const { signal } = controller;
    const camera = view.camera;
    setSaving(true);
    try {
      const previous = step ? history[step].at(-1) : undefined;
      const layer = previous?.layer;
      const destinationPage = previous?.pageId ?? pageId;
      if (layer && action.kind === "restore") {
        const result = await client.layers({ ...target, frameId: layer.frameId }, signal,
          { nodeId: layer.nodeId, expectedRevision: layer.expectedRevision, patch: { restore: action.token } });
        signal.throwIfAborted();
        if (!result.restore) throw new Error("History unavailable.");
        record({ token: result.restore, layer: { ...layer, expectedRevision: result.revision } }, step);
        destination.current = { pageId: destinationPage, frame: layer.frameId, item: null };
        if (destinationPage === pageId) restoreLayer.current?.(layer.frameId, result, step === "undo" ? layer.before : layer.after);
        refresh();
        return { restore: result.restore, canvasRevision: target.revision };
      }
      const result = await client.board({ ...target, pageId: destinationPage, action }, signal);
      signal.throwIfAborted();
      const creation = (action.kind === "create" || action.kind === "frames") && result.frameId
        ? { frame: result.frameId, group: result.frameIds, previous: view.selection.slice(), camera: action.kind === "create" && (action.preset || action.fragment) && camera ? { ...camera } : undefined }
        : step ? history[step].at(-1)?.creation : undefined;
      if (creation && destinationPage === pageId) pendingSelection.current = { creation, undo: step === "undo", camera };
      const item = action.kind === "put" ? { id: action.item.id, before: !action.create, after: true }
        : action.kind === "remove" ? { id: action.id, before: true, after: false } : previous?.item;
      destination.current = { pageId: result.pageId ?? destinationPage, frame: creation && step === "redo" ? creation.frame : undefined,
        item: item && (step === "undo" ? item.before : item.after) ? item.id : null };
      record({ token: result.restore, creation, item }, step);
      if (result.canvasRevision !== target.revision) setWaitingFor(result.canvasRevision);
      else revalidate.current?.();
      refresh();
      return result;
    } catch (error) {
      queued.current = [];
      if (!signal.aborted) {
        if (step && (error as { code?: string })?.code === "conflict") {
          setHistory({ undo: [], redo: [] });
          toast.error("History changed", { description: "The saved files no longer match this edit." });
        } else toast.error("Couldn’t confirm edit", { description: "Check the latest files before retrying." });
        refresh();
      }
      throw error;
    } finally {
      if (request.current === controller) {
        request.current = undefined;
        setSaving(false);
      }
    }
  }

  const storage = {
    put(input: DesignCanvasItemInput) {
      if (input.kind !== "note" && input.kind !== "live") throw new Error("Unsupported canvas item.");
      return apply({ kind: "put", create: !input.id, item: { ...input, id: input.id ?? "item-" + crypto.randomUUID() } });
    },
    remove: (id: string) => apply({ kind: "remove", id }),
  };
  function step(which: keyof History) {
    if (!active) return;
    if (busy || request.current) {
      if (queued.current.length < DESIGN_HISTORY_ENTRY_LIMIT) queued.current.push(which);
      return;
    }
    const entry = history[which].at(-1);
    if (!entry) { queued.current = []; return; }
    void apply({ kind: "restore", token: entry.token }, which).catch(() => {});
  }
  return { apply, record, storage, busy, step, revalidate, restoreLayer, controls: (disabled: boolean) =>
    (!!history.undo.length || !!history.redo.length) && <>
      <DesignToolbarButton label="Undo edit" disabled={disabled || busy || !history.undo.length} onClick={() => step("undo")}><Undo2 /></DesignToolbarButton>
      <DesignToolbarButton label="Redo edit" disabled={disabled || busy || !history.redo.length} onClick={() => step("redo")}><Redo2 /></DesignToolbarButton>
    </> };
}
