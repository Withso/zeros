// Draws the diagrams of a turn that is not in the page yet. A turn enters just
// before it is seen, which is too late to draw one: its text would move.

import { useEffect, useMemo, useSyncExternalStore, type RefObject } from "react";
import { isDrawable, knownDiagram, prepareDiagram, subscribeDiagrams } from "../../../shared/visualize/diagrams";
import { codeBlocks } from "../markdown";
import type { AgentMessage } from "../use-agent-session";
import { drawnHeight, isDiagram, REACH, useDistance, useLooks } from "./diagram-block";

const answers = (event: AgentMessage) => event.kind === "text" && event.role === "agent" && /mermaid/i.test(event.text) ? [event.text] : [];

export function mayHaveDiagrams(events: readonly AgentMessage[]): boolean {
  return events.some((event) => answers(event).length > 0);
}

interface DiagramsAheadProps {
  events: readonly AgentMessage[];
  turn: RefObject<HTMLElement>;
  /** Told how high the drawings are together, once that is known. */
  onHeight: (height: number) => void;
}

export function DiagramsAhead({ events, turn, onHeight }: DiagramsAheadProps) {
  const { look } = useLooks();
  const distance = useDistance(turn, REACH);
  const near = distance !== null;
  const codes = useMemo(() => near ? events.flatMap(answers).flatMap(codeBlocks)
    .filter(({ lang, code }) => isDiagram(lang) && isDrawable(code)).map(({ code }) => code) : [], [near, events]);

  useEffect(() => {
    if (distance === null) return;
    const cancels = codes.map((code) => prepareDiagram(code, look, distance));
    return () => cancels.forEach((cancel) => cancel());
  }, [codes, look, distance]);

  const height = useSyncExternalStore(subscribeDiagrams, () => codes.reduce((sum, code) => {
    const diagram = knownDiagram(code);
    return sum + (diagram ? Math.round(drawnHeight(diagram, turn.current?.clientWidth ?? 0)) : 0);
  }, 0));
  useEffect(() => { if (height) onHeight(height); }, [height, onHeight]);
  return null;
}
