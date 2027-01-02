// The automations that this computer keeps. They run while the engine does, also with no window open.

import { readPersonalPreferences } from "@zeros/protocol/personal-preferences";
import { opSettingsRead } from "../settings/ops";

/** The person's internal switch, which their windows keep among this computer's preferences. */
function switchedOn(): boolean {
  try {
    return readPersonalPreferences(opSettingsRead("user").doc.preferences).preferences.internal?.automations === true;
  } catch {
    return false;
  }
}

/** Everything that reads, waits or asks starts here. Returns its stop. */
const begin = () => () => {};

export class Automations {
  private end: (() => void) | null = null;

  constructor(private readonly ports = { switchedOn, begin }) {}

  start(): void {
    if (!this.end && this.ports.switchedOn()) this.end = this.ports.begin();
  }

  stop(): void {
    this.end?.();
    this.end = null;
  }
}
