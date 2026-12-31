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
  /** The person stopped it, and has asked for nothing since. Nothing else loads it again. */
  stopped: boolean;
  /** It may have changes that aren't saved, and held back what the person did, or that its tab closes. */
  holds: false | "page" | "tab";
  /** Its site wants a name and a password. */
  signIn: string | null;
  /** Counts the pages that have loaded: what was picked belongs to one of them. 0 while none is there. */
  loaded: number;
}

export const REMOTE_PAGE_PICKER_EVENT = "remote-page-picker";
/** What the picker in a page said, each as JSON. The page can say the same: nothing in it is more than its own word. */
export interface RemotePagePicks {
  tab: string;
  /** Of the page, as Chromium has it. */
  origin: string;
  /** Whether what the person types goes to the page. */
  keys: boolean;
  said: string[];
}

/** In the page's own pixels. */
export interface RemotePageRect { x: number; y: number; width: number; height: number }

/** A picture of a part of the page, and which part that is. */
export interface RemotePagePart {
  dataUrl?: string;
  box?: RemotePageRect;
  error?: string;
}

/** Something that Annotate marks: a box, a name or a pin, and its CSS. */
export interface RemotePageMark {
  box: RemotePageRect;
  look: Partial<Record<"zIndex" | "border" | "borderRadius" | "background" | "color" | "font" | "padding" | "textAlign" | "whiteSpace" | "overflow" | "textOverflow" | "boxShadow", string>>;
  text: string;
}

/** The picture that stands in the page's place while the page goes on behind it. */
export interface RemotePageStill {
  number: number;
  /** A PNG or a JPEG. Not there where the page still looks as on the one that it was compared with. */
  picture?: Uint8Array;
  /** What Annotate marks on it. It isn't in the picture then, so that a part of that can be sent. Not there: it is in it. */
  marks?: RemotePageMark[];
  /** How far the page was scrolled. */
  scroll?: { x: number; y: number };
}
