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

const offered = () => [...offers].flatMap((read) => read());

/** Read when ⌘K opens, so an offer costs nothing until then. One that is chosen
 * a while later runs with what its part shows by then, also when that part was
 * made anew for another layer. */
export const offeredDesignCommands = (): DesignOfferedCommand[] =>
  offered().map((command) => ({ ...command, run: () => offered().find(({ id }) => id === command.id)?.run() }));

export function useOfferedDesignCommands(on: boolean, commands: () => readonly DesignOfferedCommand[]): void {
  const read = useRef(commands);
  read.current = commands;
  useLayoutEffect(() => {
    if (!on) return;
    const offer = () => [...read.current()];
    offers.add(offer);
    return () => { offers.delete(offer); };
  }, [on]);
}
