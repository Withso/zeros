// PURPOSE: Commands that belong to one part of the Design tab, such as the
// page menu, on their way to ⌘K. The part offers them while it is there.

import { useLayoutEffect, useRef } from "react";
import { toast } from "../../../shared/ui/primitives";

export interface DesignOfferedCommand {
  id: string;
  label: string;
  keywords?: readonly string[];
  /** About what is selected, else about the page. */
  selection?: true;
  run(): void;
}

interface Offer { commands: () => readonly DesignOfferedCommand[]; ready: () => boolean }

const LONGEST_WAIT_MS = 2_000;
const LOOK_AGAIN_MS = 16;
const offers = new Set<() => Offer>();

/** The style panel shows a new selection a moment after it was made, and takes
 * no change until then. */
async function run(id: string, label: string, selection: () => string): Promise<void> {
  const chosenFor = selection(), until = performance.now() + LONGEST_WAIT_MS;
  while (selection() === chosenFor) {
    const command = [...offers].flatMap((read) => read().ready() ? read().commands() : []).find((each) => each.id === id);
    if (command) return command.run();
    if (performance.now() > until) return void toast.error(`Couldn’t run “${label}”`, { description: "The selection isn’t ready. Try again." });
    await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
  }
}

/** Read when ⌘K opens, so an offer costs nothing until then. One that is chosen
 * a while later runs with what its part shows by then, also when that part was
 * made anew for another layer. */
export const offeredDesignCommands = (selection: () => string): DesignOfferedCommand[] =>
  [...offers].flatMap((read) => read().commands()).map((command) => ({ ...command, run: () => void run(command.id, command.label, selection) }));

/** `ready` tells whether the part takes a change right now. */
export function useOfferedDesignCommands(on: boolean, commands: () => readonly DesignOfferedCommand[], ready: () => boolean = () => true): void {
  const read = useRef<Offer>({ commands, ready });
  read.current = { commands, ready };
  useLayoutEffect(() => {
    if (!on) return;
    const offer = () => read.current;
    offers.add(offer);
    return () => { offers.delete(offer); };
  }, [on]);
}
