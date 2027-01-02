// What one line of the steps holds.

import type { ComponentType } from "react";
import type { StepEnd, StepState } from "./step-end";

export type StepSign = ComponentType<{ className?: string }>;

/** Another chat, a workspace or a helper that a step was about: a grey pill, the same as a file. */
export interface StepRef {
  kind: "chat" | "workspace" | "helper";
  /** Its name, where the step itself says it. */
  name?: string;
  agentId?: string | null;
  /** The link that leads there. */
  href?: string;
  /** The chat's id in this app, for one that no link of this computer leads to. */
  chatId?: string;
  /** What to look its name up by. */
  id?: string;
}

/** Looks of one kind. Only these are ever folded into one line. */
export type StepLook = "read" | "folder" | "files" | "search" | "web" | "page" | "in-page" | "design" | "terminal" | "changes" | "comments";

export interface StepIs extends StepEnd {
  Icon: StepSign;
  name: string;
  /** What it was about, in words or as a command. */
  what?: string;
  files?: readonly string[];
  folder?: string;
  refs?: readonly StepRef[];
  /** Which computer it asked. Its name takes the place of `{computer}` in the words. */
  computer?: string | null;
  /** A page on the web the step leads to, beside its name. */
  link?: { url: string; text: string };
  /** A number that is the work itself, such as "2 of 4 done". */
  more?: string;
  /** In orange, because the person has to do something. */
  waits?: string;
  /** About the agent itself. It shows only when it failed. */
  itself?: true;
  look?: StepLook;
  /** A call to a connection: several in a row are one line with their names. */
  connection?: { server: string; name: string; tool: string };
  /** A change of the plan. A run shows one line for all of them. */
  plan?: true;
  /** Work on a chart. One line for all of it, and it goes when the chart is there. */
  chart?: true;
}

/** Done, while it runs, and as it's called when it didn't work. */
export type Verb = readonly [done: string, works: string, failed: string];
export const say = ([done, works, failed]: Verb, state: StepState): string =>
  state === "works" ? works : state === "done" ? done : failed;
