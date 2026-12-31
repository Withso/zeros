/** Asks before a quit while Local agents are working. The app window reports how
 * many Local chats are working; cloud work runs on its VM and never counts.
 * Quitting stops those agents unless the engine outlives the app. Then the
 * person chooses to keep it running or to stop it with the app: the first
 * quit always asks, and later ones follow the last answer.
 * Electron-free, so the updater can mark its own restart without importing the
 * app, and the decision can be tested without a window. */

export interface QuitConfirmAnswer {
  quit: boolean;
  dontAskAgain: boolean;
  /** Only with an engine that outlives the app: stop it too. */
  stopEngine?: boolean;
}

export type EngineOnQuit = "keep" | "stop";

/** Present when the engine keeps running after the app quits. */
export interface QuitEngineHost {
  /** The last answer; null until the person gave one. */
  remembered(): EngineOnQuit | null;
  remember(choice: EngineOnQuit): void;
  /** Resolves once the engine saved its work and exited; rejects while it still runs. */
  stop(): Promise<void>;
}

export interface QuitConfirmHost {
  engine?: QuitEngineHost;
  /** How many agents the engine has at work, including chats the window has not seen. */
  engineAgents?(): number;
  /** Shows the confirm for this many working agents; stopFailed after the engine refused to stop. */
  ask(working: number, stopFailed?: boolean): Promise<QuitConfirmAnswer>;
  /** Starts the quit again once the person chose Quit. */
  quit(): void;
  /** Persists the Ask before quitting preference. */
  saveAsking(enabled: boolean): void;
}

let host: QuitConfirmHost | null = null;
let asking = true;
/** What the window last said; null while it is gone, or loaded and not yet heard from. */
let working: number | null = null;
let skipping = false;
let proceeding = false;
let dialogOpen = false;
let stopping = false;

export function quitConfirmDetail(count: number): string {
  return count === 1
    ? "1 agent is still working. Quitting stops it."
    : `${count} agents are still working. Quitting stops them.`;
}

export function quitEngineDetail(count: number, stopFailed: boolean): string {
  if (stopFailed) return "It couldn't finish saving." + (count ? " Your agents are still working." : "");
  if (!count) return "Zeros can stay available in the background.";
  const agents = count === 1 ? "1 agent is" : `${count} agents are`;
  return `${agents} still working. They can finish in the background.`;
}

export function installQuitConfirmHost(next: QuitConfirmHost, initiallyAsking: boolean): void {
  host = next;
  asking = initiallyAsking;
}

export function reportWorkingAgents(count: number): void {
  working = Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/** The window that counted is gone or loading again. */
export function forgetWorkingAgents(): void {
  working = null;
}

const workingAgents = () => Math.max(working ?? 0, host?.engineAgents?.() ?? 0);

/** Past the question: the app is closing, or its engine is stopping first. False again if that is given up. */
export function quitUnderway(): boolean {
  return proceeding || stopping || skipping;
}

export function isAskingBeforeQuit(): boolean {
  return asking;
}

export function setAskingBeforeQuit(enabled: boolean): void {
  host?.saveAsking(enabled);
  asking = enabled;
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
  // The engine is finishing its saves; the quit continues once it confirms.
  if (stopping) {
    event.preventDefault();
    return true;
  }
  // A second Cmd-Q while the confirm is open is the answer.
  const unasked = dialogOpen || skipping || !asking || workingAgents() === 0 || !host;
  if (host?.engine && !dialogOpen && !skipping) {
    const remembered = host.engine.remembered();
    if (unasked && remembered === "keep") {
      proceeding = true;
      return false;
    }
    event.preventDefault();
    if (unasked && remembered === "stop") void stopEngine(host, host.engine);
    else void askEngine(host, host.engine, false);
    return true;
  }
  if (unasked || !host) {
    proceeding = true;
    return false;
  }
  const current = host;
  event.preventDefault();
  dialogOpen = true;
  void current.ask(workingAgents()).then((answer) => {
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

async function askEngine(current: QuitConfirmHost, engine: QuitEngineHost, stopFailed: boolean): Promise<void> {
  dialogOpen = true;
  let answer: QuitConfirmAnswer;
  try {
    answer = await current.ask(workingAgents(), stopFailed);
  } catch {
    return;
  } finally {
    dialogOpen = false;
  }
  if (!answer.quit || proceeding) return;
  engine.remember(answer.stopEngine ? "stop" : "keep");
  if (answer.dontAskAgain) setAskingBeforeQuit(false);
  if (answer.stopEngine) return stopEngine(current, engine);
  proceeding = true;
  current.quit();
}

async function stopEngine(current: QuitConfirmHost, engine: QuitEngineHost): Promise<void> {
  stopping = true;
  try {
    await engine.stop();
  } catch {
    stopping = false;
    return askEngine(current, engine, true);
  }
  stopping = false;
  proceeding = true;
  current.quit();
}

export function resetQuitConfirmForTests(): void {
  stopping = false;
  host = null;
  asking = true;
  working = null;
  skipping = false;
  proceeding = false;
  dialogOpen = false;
}
