// What stands in a tab in place of a page of another computer, and why.
import { previewUnavailableWords } from "../../platform/cloud-workspace-access";
import { panelFailure } from "../../platform/bridge/remote-unavailable";
import { isLoopbackUrl } from "../../shell/workbench/tabs/localhost-url";
import type { RemotePageState } from "../../../../shared/remote-pages";
import { offlineLine } from "../remote-hosts/remote-chat-words";
import { describeBrowserLoadFailure, type BrowserLoadFailureCopy } from "./browser-load-failure";

export interface PageComputer {
  name: string;
  /** `soon`: its connection comes back by itself in a moment. */
  reach: "here" | "soon" | "away";
  /** Zeros has paused everybody's connections. */
  paused?: boolean;
}
/** `nothing`: it isn't there yet. */
export type InsteadOfPage = "nothing" | { failure: BrowserLoadFailureCopy } | { why: "offline" | "right" | "paused" | "address" | "unavailable"; words: string };

export const offlineWords = ({ name, paused }: PageComputer, comes: boolean): string =>
  offlineLine(`${name} is offline.${comes ? " The page loads again when it’s back." : ""}`, paused);

/** Only whoever has a full terminal there may open its pages. The others get the sentence that Run shows them. */
export const rightWords = (reason: string, name: string): string =>
  reason === "full-terminal-required" || reason === "capability-not-granted"
    ? `You need a full terminal on ${name} to open its pages.`
    : panelFailure(reason, name).message;

const time = (at: number) => new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(at);

/** Null: the page itself shows. */
export function insteadOfPage(state: RemotePageState, computer: PageComputer): InsteadOfPage | null {
  // A public site doesn't come from that computer, so one that is there stays.
  const theirs = isLoopbackUrl(state.url);
  if (computer.reach === "away" && (theirs || !state.stands)) return { why: "offline", words: offlineWords(computer, !state.stopped) };
  const { refused, failed, url } = state;
  if (refused) switch (refused.why) {
    // It is asked again as soon as the computer answers.
    case "offline": return "nothing";
    case "paused": return { why: "paused", words: `Previews are paused until ${time(refused.until ?? new Date().setUTCHours(24, 0, 0, 0))}. Chats go on.` };
    case "address": case "not-allowed": return { why: "address", words: "This address can’t be opened here." };
    case "unavailable": return { why: "unavailable", words: previewUnavailableWords(false) };
    default: return { why: "right", words: rightWords(refused.why, computer.name) };
  }
  if (failed !== null) {
    // The connection went, and not its server.
    if (theirs && computer.reach === "soon") return "nothing";
    const failure = describeBrowserLoadFailure({ url, errorCode: failed }, { fallback: true });
    if (failure) return { failure };
  }
  return state.stands ? null : "nothing";
}
