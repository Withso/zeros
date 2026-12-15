/** Asks before a quit that would stop Local agents. The app window reports how
 * many Local chats are working; cloud work runs on its VM and never counts.
 * Electron-free, so the updater can mark its own restart without importing the
 * app, and the decision can be tested without a window. */

export interface QuitConfirmAnswer {
  quit: boolean;
  dontAskAgain: boolean;
}

export interface QuitConfirmHost {
  /** Shows the confirm for this many working agents. */
  ask(working: number): Promise<QuitConfirmAnswer>;
  /** Starts the quit again once the person chose Quit. */
  quit(): void;
  /** Persists the Ask before quitting preference. */
  saveAsking(enabled: boolean): void;
}

let host: QuitConfirmHost | null = null;
let asking = true;
let working = 0;
let skipping = false;
let proceeding = false;
let dialogOpen = false;

export function quitConfirmDetail(count: number): string {
  return count === 1
    ? "1 agent is still working. Quitting stops it."
    : `${count} agents are still working. Quitting stops them.`;
}

export function installQuitConfirmHost(next: QuitConfirmHost, initiallyAsking: boolean): void {
  host = next;
  asking = initiallyAsking;
}

export function reportWorkingAgents(count: number): void {
  working = Number.isSafeInteger(count) && count > 0 ? count : 0;
}

export function isAskingBeforeQuit(): boolean {
  return asking;
}

export function setAskingBeforeQuit(enabled: boolean): void {
  asking = enabled;
  host?.saveAsking(enabled);
}

/** An update install or an app restart the person already chose. */
export function skipQuitConfirm(): void {
  skipping = true;
}

/** That restart was aborted and the app keeps running: ask again next time. */
export function resumeQuitConfirm(): void {
  skipping = false;
  proceeding = false;
}

/** Call first in before-quit. True when it held this quit for the confirm. */
export function holdQuitForConfirm(event: { preventDefault(): void }): boolean {
  if (proceeding) return false;
  // A second Cmd-Q while the confirm is open is the answer.
  if (dialogOpen || skipping || !asking || working === 0 || !host) {
    proceeding = true;
    return false;
  }
  const current = host;
  event.preventDefault();
  dialogOpen = true;
  void current.ask(working).then((answer) => {
    dialogOpen = false;
    if (!answer.quit || proceeding) return;
    if (answer.dontAskAgain) setAskingBeforeQuit(false);
    proceeding = true;
    current.quit();
  }, () => {
    dialogOpen = false;
  });
  return true;
}

export function resetQuitConfirmForTests(): void {
  host = null;
  asking = true;
  working = 0;
  skipping = false;
  proceeding = false;
  dialogOpen = false;
}
