// PURPOSE: Commands that belong to one part of the Design tab, such as the
// page menu, on their way to ⌘K. The part offers them while it is there.

import { useLayoutEffect, useRef } from "react";

export interface DesignOfferedCommand {
  id: string;
  label: string;
  keywords?: readonly string[];
  /** About what is selected, else about the page. */
  selection?: true;
  run(): void;
}

const offers = new Set<() => DesignOfferedCommand[]>();

/** Read when ⌘K opens, so an offer costs nothing until then. */
export const offeredDesignCommands = (): DesignOfferedCommand[] => [...offers].flatMap((read) => read());

export function useOfferedDesignCommands(on: boolean, commands: () => readonly DesignOfferedCommand[]): void {
  const read = useRef(commands);
  read.current = commands;
  useLayoutEffect(() => {
    if (!on) return;
    // Chosen a while after ⌘K opened: what the part shows may have changed.
    const offer = () => read.current().map((command) => ({ ...command, run: () => read.current().find(({ id }) => id === command.id)?.run() }));
    offers.add(offer);
    return () => { offers.delete(offer); };
  }, [on]);
}
