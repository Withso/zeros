// What the app and each computer hand each other in the live run of
// `zeros connect`: one private file at a time, named after the computer.

/** Written by the app. A person copies the line from the dialog and types it at the other computer. */
export type Told =
  | { do: "connect"; line: string }
  /** The dialog and the terminal are compared here, as a person would. */
  | { do: "compared"; same: boolean }
  /** `text` is what the command writes, `file` where, in the account's home folder. */
  | { do: "answer"; with: "yes" | "no"; command: string; file: string; text: string }
  /** The app answers. The computer only looks. */
  | { do: "watch"; for: "yes" | "always"; command: string; file: string; text: string }
  | { do: "restart" }
  | { do: "removed" }
  | { do: "stop" };
/** Written by the computer. */
export type Said = { ready?: string; code?: string; serving?: string; asked?: true; done?: true; failed?: string };

export const toComputer = (name: string) => `to-${name}.json`, toApp = (name: string) => `from-${name}.json`, signIn = (name: string) => `sign-in-${name}.json`;
/** Every step in order, for the report of either side. */
export const STEPS = ["ready", "paired", "terminal", "app", "always", "unasked", "asks again", "reconnected", "declined", "restarted", "removed", "done"] as const;
export type Step = (typeof STEPS)[number];
