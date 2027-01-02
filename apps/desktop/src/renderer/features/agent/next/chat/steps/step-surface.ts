// What an agent does with a browser, the computer or a phone: one line for a
// run of actions, and each of them in plain words below it.

import { Globe, Smartphone, SquareMousePointer } from "lucide-react";
import type { AgentControlSurface, BrowserToolActivity } from "../../../../browser/browser-tool-activity";
import type { AgentToolMessage } from "../../../use-agent-session";
import { toolRecord } from "../../../renderers/native-tool-presentation";
import { toolResultText } from "../../../renderers/workspace-tool-presentation";
import { oneLine } from "./step-input";
import { stepEnd, type StepEnd, type StepState } from "./step-end";
import { say, type StepIs, type StepSign, type Verb } from "./step-is";

const USE: Record<AgentControlSurface, { Icon: StepSign; verb: Verb }> = {
  browser: { Icon: Globe, verb: ["Used the browser", "Using the browser", "Use the browser"] },
  computer: { Icon: SquareMousePointer, verb: ["Used the computer", "Using the computer", "Use the computer"] },
  simulator: { Icon: Smartphone, verb: ["Used the simulator", "Using the simulator", "Use the simulator"] },
};

interface Action { verb: Verb; /** It changed something, so the closed line names it. */ changes?: true }
const change = (done: string, works: string, failed: string): Action => ({ verb: [done, works, failed], changes: true });
const look = (done: string, works: string, failed: string): Action => ({ verb: [done, works, failed] });

/** By the word the action has today, which is the same for every agent. */
const ACTIONS: Record<string, Action> = {
  Opened: look("Opened", "Opening", "Open"),
  "Opened tab": look("Opened a tab", "Opening a tab", "Open a tab"),
  "Opened app": look("Opened the app", "Opening the app", "Open the app"),
  "Opened link": look("Opened", "Opening", "Open"),
  "Closed tab": look("Closed a tab", "Closing a tab", "Close a tab"),
  "Connected to Chrome": look("Connected to Chrome", "Connecting to Chrome", "Connect to Chrome"),
  "Used Chrome": look("Used Chrome", "Using Chrome", "Use Chrome"),
  "Read page": look("Read the page", "Reading the page", "Read the page"),
  "Read screen": look("Read the screen", "Reading the screen", "Read the screen"),
  "Read console": look("Read the console", "Reading the console", "Read the console"),
  "Read network requests": look("Read the network requests", "Reading the network requests", "Read the network requests"),
  "Captured screenshot": look("Took a picture", "Taking a picture", "Take a picture"),
  "Recorded browser GIF": look("Recorded the browser", "Recording the browser", "Record the browser"),
  "Saved browser trace": look("Recorded the browser", "Recording the browser", "Record the browser"),
  "Waited for page": look("Waited for the page", "Waiting for the page", "Wait for the page"),
  "Listed apps": look("Looked for apps", "Looking for apps", "Look for apps"),
  "Listed windows": look("Looked for windows", "Looking for windows", "Look for windows"),
  "Listed simulators": look("Looked for simulators", "Looking for simulators", "Look for simulators"),
  "Started simulator": look("Started the simulator", "Starting the simulator", "Start the simulator"),
  "Finished browser session": look("Closed the browser", "Closing the browser", "Close the browser"),
  "Went back": look("Went back", "Going back", "Go back"),
  "Went forward": look("Went forward", "Going forward", "Go forward"),
  "Reloaded page": look("Loaded the page again", "Loading the page again", "Load the page again"),
  "Resized browser": look("Changed the size", "Changing the size", "Change the size"),
  Scrolled: look("Scrolled", "Scrolling", "Scroll"),
  "Scrolled up": look("Scrolled up", "Scrolling up", "Scroll up"),
  "Scrolled down": look("Scrolled down", "Scrolling down", "Scroll down"),
  "Scrolled left": look("Scrolled left", "Scrolling left", "Scroll left"),
  "Scrolled right": look("Scrolled right", "Scrolling right", "Scroll right"),
  Swiped: look("Swiped", "Swiping", "Swipe"),
  Pinched: look("Pinched", "Pinching", "Pinch"),
  "Zoomed in": look("Zoomed in", "Zooming in", "Zoom in"),
  "Zoomed out": look("Zoomed out", "Zooming out", "Zoom out"),
  "Rotated simulator": look("Turned the simulator", "Turning the simulator", "Turn the simulator"),
  "Rotated to portrait": look("Turned it upright", "Turning it upright", "Turn it upright"),
  "Rotated upside down": look("Turned it upside down", "Turning it upside down", "Turn it upside down"),
  "Rotated to landscape": look("Turned it on its side", "Turning it on its side", "Turn it on its side"),
  Clicked: change("Clicked", "Clicking", "Click"),
  Typed: change("Typed", "Typing", "Type"),
  "Pressed key": change("Pressed a key", "Pressing a key", "Press a key"),
  "Pressed button": change("Pressed a button", "Pressing a button", "Press a button"),
  "Pressed the Home button": change("Pressed the Home button", "Pressing the Home button", "Press the Home button"),
  "Pressed the side button": change("Pressed the side button", "Pressing the side button", "Press the side button"),
  Dragged: change("Dragged", "Dragging", "Drag"),
  Tapped: change("Tapped", "Tapping", "Tap"),
  "Double-tapped": change("Tapped twice", "Tapping twice", "Tap twice"),
  "Long-pressed": change("Pressed for a while", "Pressing for a while", "Press for a while"),
  "Chose option": change("Chose an option", "Choosing an option", "Choose an option"),
  "Filled form": change("Filled in the form", "Filling in the form", "Fill in the form"),
  "Uploaded file": change("Uploaded a file", "Uploading a file", "Upload a file"),
  "Installed app": change("Installed the app", "Installing the app", "Install the app"),
  "Ran browser script": change("Ran a script in the page", "Running a script in the page", "Run a script in the page"),
  "Ran steps": change("Did several steps", "Doing several steps", "Do several steps"),
  "Changed appearance": change("Changed light and dark", "Changing light and dark", "Change light and dark"),
  "Switched to dark appearance": change("Switched to dark", "Switching to dark", "Switch to dark"),
  "Switched to light appearance": change("Switched to light", "Switching to light", "Switch to light"),
};
/** An agent that runs code in the page gives its action a title of its own, or none. */
const UNTITLED: Record<string, Action> = {
  "Connect to the in-app browser": look("Opened the browser", "Opening the browser", "Open the browser"),
  "Leave browser open": look("Left the browser open", "Leaving the browser open", "Leave the browser open"),
  "Use the browser": change(...USE.browser.verb),
  "Use computer": change(...USE.computer.verb),
};
/** Only these are folded when they come several times: nobody reads 27 lines "Scrolled". */
const MOVES = /^(?:Scrolled|Swiped)/;
const CHANGING_TOOLS = new Set(["click", "type", "key", "select", "upload"]);

const DIRECTIONS = /^(?:up|down|left|right)$/;
/** Which way it went. A browser gets it in points, the computer as a word. */
function scrolled(tool: AgentToolMessage): Action | undefined {
  const input = toolRecord(tool.rawInput), sent = toolRecord(input.arguments ?? input.args ?? input), { direction, x, y } = sent;
  const way = typeof direction === "string" && DIRECTIONS.test(direction) ? direction
    : typeof y === "number" && y !== 0 ? y > 0 ? "down" : "up" : typeof x === "number" && x !== 0 ? x > 0 ? "right" : "left" : undefined;
  return way ? ACTIONS[`Scrolled ${way}`] : undefined;
}

const actionOf = (activity: BrowserToolActivity): Action => {
  const known = Object.hasOwn(ACTIONS, activity.label) ? ACTIONS[activity.label] : Object.hasOwn(UNTITLED, activity.label) ? UNTITLED[activity.label] : undefined;
  if (known) return known;
  const several = /^Ran (\d+) steps?$/.exec(activity.label);
  if (several) {
    const many = several[1] === "1" ? "1 step" : `${several[1]} steps`;
    return change(`Did ${many}`, `Doing ${many}`, `Do ${many}`);
  }
  const own = oneLine(activity.label, 120) ?? "Used the browser";
  return { verb: [own, own, own], ...(CHANGING_TOOLS.has(activity.tool) ? { changes: true } : {}) };
};

/** What came back is words to read, not only that it worked. */
export const bringsWords = ({ label }: BrowserToolActivity): boolean => /^(?:Read|Listed) /.test(label);

/** The name a thing has in an id: "com.apple.Notes" isn't said, "Notes" is. */
const nameOf = (target: string | undefined): string | undefined =>
  target && !/^(?:[\w-]+\.){2,}[\w-]+$/.test(target) ? oneLine(target, 80) : undefined;

/** One action, said without a sign: the line above it has it. `appName` is the name of the app an id stands for. */
export function surfaceAction(tool: AgentToolMessage, activity: BrowserToolActivity, { live = true, appName }: { live?: boolean; appName?: string | null } = {}): StepIs {
  const end = stepEnd(tool, live), { Icon } = USE[activity.surface ?? "browser"];
  const of = (name: string, what?: string): StepIs => ({ ...end, Icon, name, ...(what ? { what } : {}), ...(activity.detail && end.state === "failed" ? { why: activity.detail } : {}) });
  if (activity.label === "Opened app") {
    const app = oneLine(appName ?? undefined, 80) ?? nameOf(activity.target);
    return of(app ? say([`Opened ${app}`, `Opening ${app}`, `Open ${app}`], end.state) : say(ACTIONS["Opened app"]!.verb, end.state));
  }
  if (activity.label === "Started simulator") {
    // It was started by its number. Its name comes with the answer.
    const device = /^(.{1,80}) is running\./.exec(toolResultText(tool))?.[1];
    return of(device ? say([`Started ${device}`, `Starting ${device}`, `Start ${device}`], end.state) : say(ACTIONS["Started simulator"]!.verb, end.state));
  }
  const name = say(((activity.label === "Scrolled" && scrolled(tool)) || actionOf(activity)).verb, end.state);
  return of(name, activity.label === "Opened" || activity.label === "Opened link" ? placeOf(activity) : undefined);
}

/** The page as somebody says it: without https:// and without what stands behind "?". */
function placeOf(activity: BrowserToolActivity): string | undefined {
  if (!activity.url) return activity.target;
  try {
    const url = new URL(activity.url);
    return `${url.host}${url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "")}`;
  } catch {
    return activity.target;
  }
}

export interface SurfaceRun {
  kind: "surface";
  surface: AgentControlSurface;
  events: AgentToolMessage[];
  actions: BrowserToolActivity[];
  /** More of it can still come. */
  live: boolean;
}

/** The one line of a run. While it works it says what it does now. Closed it
 * says what it changed, so nobody has to open it to see that something was typed. */
export function surfaceLine({ surface, events, actions, live }: Pick<SurfaceRun, "surface" | "events" | "actions" | "live">, waits?: string | null): StepIs {
  const ends = events.map((event) => stepEnd(event, live)), { Icon, verb } = USE[surface];
  const working = live;
  const failed = ends.filter((end) => end.state === "failed").length;
  const last = actions.at(-1);
  if (working) return { Icon, name: verb[1], state: "works", more: waits ?? (last && surfaceAction(events.at(-1)!, last, { live: false }).name) };
  const end: StepEnd = failed === 0 ? { state: ends.every((each) => each.state === "refused") ? "refused" : "done", ...(ends.length === 1 && ends[0]!.why ? { why: ends[0]!.why } : {}) }
    : { state: "failed", why: events.length === 1 ? ends[0]!.why : `${failed} of ${events.length} steps failed` };
  return { Icon, name: failed === events.length || end.state === "refused" ? verb[2] : verb[0], ...end, more: changedWords(actions, ends) };
}

/** "Typed, clicked", in the order it happened and each of them once. */
function changedWords(actions: readonly BrowserToolActivity[], ends: readonly StepEnd[]): string | undefined {
  const words: string[] = [];
  actions.forEach((action, index) => {
    const is = actionOf(action);
    if (!is.changes || ends[index]?.state !== "done" || words.includes(is.verb[0]) || is.verb === USE.browser.verb) return;
    words.push(is.verb[0]);
  });
  return words.length ? words.map((word, index) => index ? word.charAt(0).toLowerCase() + word.slice(1) : word).join(", ") : undefined;
}

const NoSign = () => null;
/** The line of several same moves. */
export function movesLine(events: readonly AgentToolMessage[], name: (state: StepState) => string, live: boolean): StepIs {
  const ends = events.map((event) => stepEnd(event, live)), broke = ends.filter(({ state }) => state === "failed").length;
  const state = ends.some(({ state }) => state === "works") ? "works" as const : broke === ends.length ? "failed" as const : "done" as const;
  return { Icon: NoSign, name: name(state), state: broke ? "failed" : state, ...(broke && { why: `${broke} of ${ends.length} failed` }) };
}

/** Same moves in a row are one line. */
export function surfaceRows(actions: readonly BrowserToolActivity[]): { from: number; count: number; name?: (state: StepState) => string }[] {
  const rows: { from: number; count: number; name?: (state: StepState) => string }[] = [];
  actions.forEach((action, index) => {
    const move = MOVES.exec(action.label)?.[0], row = rows.at(-1);
    if (row && move && MOVES.exec(actions[row.from]!.label)?.[0] === move) {
      row.count += 1;
      const verb = ACTIONS[move]!.verb, times = `${row.count} times`;
      row.name = (state) => say([`${verb[0]} ${times}`, `${verb[1]} ${times}`, `${verb[2]} ${times}`], state);
    } else rows.push({ from: index, count: 1 });
  });
  return rows;
}
