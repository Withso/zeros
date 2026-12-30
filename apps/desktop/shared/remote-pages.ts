// A page of another computer in a Browser tab: what its tab in the window and main say to each other.
import type { PREVIEW_CUTS } from "@zeros/protocol/remote-previews";

/**
 * Why there is no connection. `offline`: the computer isn't connected. `unavailable`: it offers no pages.
 * `address`: this Mac refused where it leads. `no-name`: nobody knows that name. `unreadable`: something answered there, and
 * that was no answer.
 */
export type PageReason = (typeof PREVIEW_CUTS)[number] | "offline" | "unavailable" | "address" | "no-name" | "unreadable";

export const REMOTE_PAGE_EVENT = "remote-page";
/** All that a tab shows of its page, each time as a whole. */
export interface RemotePageState {
  tab: string;
  url: string;
  title: string;
  favicon: string | null;
  loading: boolean;
  /** Asked for, and nothing of it has come yet. */
  arriving: boolean;
  /** Its server's own answer is there, also while another address is asked for. */
  stands: boolean;
  back: boolean;
  forward: boolean;
  /** Chromium's own number for why it isn't there. */
  failed: number | null;
  /** `until`: when the day's allowance starts anew. */
  refused: { why: PageReason; until?: number } | null;
  /** It may have changes that aren't saved, and held back what the person did, or that its tab closes. */
  holds: false | "page" | "tab";
  /** Its site wants a name and a password. */
  signIn: string | null;
}
