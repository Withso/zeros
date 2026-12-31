// A page in a Browser tab may ask the person to stay before it goes ("leave
// this page?"). Chromium says that some page in the window asked, not which
// one, so this decides whose tab shows the card. Electron-free; wired in
// ipc/iframe-leave-asks.ts.

import { NoticeThrottle } from "./page-notices";

/** What Leave does: the action the page held back. */
export type FrameLeaveAction = "navigate" | "back" | "forward" | "reload" | "form" | "close";

export interface FrameLeaveAsk {
  /** "history": the page went through its own history, and the browser says
   * neither where to nor which way. The tab offers it only when one way exists. */
  action: FrameLeaveAction | "history";
  url?: string;
  /** With "history": the ways the page itself sees, on its own site only. */
  back?: boolean;
  forward?: boolean;
  /** The page started it (a link, its own reload), not the toolbar. */
  fromPage?: true;
}

/** A page's own account of a navigation it started and held back. */
export interface FrameLeaveReport {
  kind: "link" | "reload" | "history" | "form";
  url?: string;
  /** With "history": where the page's own history leads. */
  back?: boolean;
  forward?: boolean;
  /** The person clicked or typed in the page just now. */
  active: boolean;
}

/** How long Leave lets its tab's page go. */
export const LEAVE_PASS_MS = 2_000;
/** A page that doesn't answer this long doesn't keep its tab open. */
export const TAB_CLOSE_WAIT_MS = 1_000;
/** A page asks within milliseconds; an older action isn't what it answers. */
const MOVE_MS = 5_000;
const REPORT_MS = 2_000;
/** The page also reports the question main has just settled for its tab. */
const SAME_ASK_MS = 500;
const MAX_URL = 8_192;

export function parseFrameLeaveReport(value: unknown): FrameLeaveReport | null {
  if (!value || typeof value !== "object") return null;
  const { kind, url: rawUrl, active, back, forward } = value as Record<string, unknown>;
  if (kind === "reload") return { kind, active: active === true };
  if (kind === "history") return { kind, active: active === true, back: back === true, forward: forward === true };
  if (kind !== "link" && kind !== "form") return null;
  if (typeof rawUrl !== "string" || rawUrl.length > MAX_URL) return null;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.username = "";
    url.password = "";
    return { kind, url: url.href, active: active === true };
  } catch {
    return null;
  }
}

interface Move extends FrameLeaveAsk {
  startedAt: number;
  /** A closing tab waits for this; true when the page held it. */
  settle?: (held: boolean) => void;
}

interface Pass {
  used: boolean;
  timer: ReturnType<typeof setTimeout>;
  end: (left: boolean) => void;
}

export interface FrameLeaveAsksHost {
  /** The tab's page is still in the window. */
  present(frameName: string): boolean;
  /** Answers once the tab's page has run everything main sent it before;
   * false when the page is gone. A busy page answers late or never. */
  ping(frameName: string): Promise<boolean>;
  onAsk(frameName: string, ask: FrameLeaveAsk): void;
  /** The tab's page is going, so its card is over. */
  onSettled(frameName: string): void;
}

/** A toolbar action is attributed by main alone: the tab it ran in is known,
 * and a page that has answered a ping without starting to go held it back.
 * For a link or form in the page, the page says so itself, but only about its
 * own tab and only while the browser reports a question. */
export class FrameLeaveAsks {
  private readonly moves = new Map<string, Move>();
  private readonly passes = new Map<string, Pass>();
  private readonly shown = new Map<string, { again?: string }>();
  private readonly settledAt = new Map<string, number>();
  private readonly throttles = new Map<string, NoticeThrottle>();
  private lastAsked = -Infinity;
  private questions = 0;

  constructor(private readonly host: FrameLeaveAsksHost) {}

  /** A toolbar action is about to run in the tab. */
  started(frameName: string, ask: FrameLeaveAsk): void {
    this.setMove(frameName, { ...ask, startedAt: Date.now() });
  }

  /** The tab's ✕: resolves true when the tab may close. */
  closing(frameName: string): Promise<boolean> {
    if (!this.host.present(frameName)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.moves.get(frameName) === move) this.setMove(frameName, null);
      }, TAB_CLOSE_WAIT_MS);
      const move: Move = {
        action: "close",
        startedAt: Date.now(),
        settle: (held) => {
          clearTimeout(timer);
          resolve(!held);
        },
      };
      this.setMove(frameName, move);
    });
  }

  /** Leave: the page may go once. Resolves false when it still hasn't. */
  leaving(frameName: string): Promise<boolean> {
    this.endPass(frameName, false);
    this.setMove(frameName, null);
    return new Promise((end) => {
      const timer = setTimeout(() => this.endPass(frameName, false), LEAVE_PASS_MS);
      this.passes.set(frameName, { used: false, timer, end });
    });
  }

  /** The key to a form the page held back, handed out once. */
  takeForm(frameName: string): string | null {
    const shown = this.shown.get(frameName);
    const again = shown?.again ?? null;
    if (shown) delete shown.again;
    return again;
  }

  /** The browser says a page asked. True lets that page go. */
  asked(): boolean {
    const now = Date.now();
    for (const [frameName, move] of this.moves) {
      if (now - move.startedAt > MOVE_MS) this.setMove(frameName, null);
    }
    for (const kept of [this.shown, this.settledAt, this.throttles]) {
      for (const frameName of kept.keys()) if (!this.host.present(frameName)) kept.delete(frameName);
    }
    const pass = [...this.passes].find(([name, { used }]) => !used && this.host.present(name))?.[1];
    // With another tab's action under way it could be that page asking. Its
    // text matters more: the leaving tab then gets a fresh frame instead.
    if (pass && this.moves.size === 0) {
      pass.used = true;
      return true;
    }
    this.lastAsked = now;
    this.questions += 1;
    for (const [frameName, move] of this.moves) void this.confirm(frameName, move, this.questions);
    return false;
  }

  private async confirm(frameName: string, move: Move, question: number): Promise<void> {
    const alive = await this.host.ping(frameName).catch(() => false);
    if (this.moves.get(frameName) !== move) return;
    if (!alive) {
      this.setMove(frameName, null);
      return;
    }
    this.moves.delete(frameName);
    this.settledAt.set(frameName, Date.now());
    // This question has its tab, so no page may claim it any more.
    if (question === this.questions) this.lastAsked = -Infinity;
    this.show(frameName, { action: move.action, ...(move.url ? { url: move.url } : {}) });
    move.settle?.(true);
  }

  /** The page reports that it held back a navigation of its own. `again` is
   * the key that sends a held form. */
  reported(frameName: string, report: FrameLeaveReport, again?: string): void {
    const now = Date.now();
    if (
      this.moves.has(frameName) ||
      this.passes.has(frameName) ||
      now - this.lastAsked > REPORT_MS ||
      now - (this.settledAt.get(frameName) ?? -Infinity) < SAME_ASK_MS ||
      !report.active
    ) return;
    let throttle = this.throttles.get(frameName);
    if (!throttle) this.throttles.set(frameName, (throttle = new NoticeThrottle()));
    if (!throttle.take()) return;
    const action = { link: "navigate", reload: "reload", history: "history", form: "form" } as const;
    this.show(
      frameName,
      {
        action: action[report.kind],
        ...(report.url ? { url: report.url } : {}),
        ...(report.kind === "history" ? { back: report.back === true, forward: report.forward === true } : {}),
        fromPage: true,
      },
      report.kind === "form" ? again : undefined,
    );
  }

  /** The tab's page started to go. */
  navigationStarted(frameName: string): void {
    this.setMove(frameName, null);
    // The page on its way out still reports the question that let it go.
    this.settledAt.set(frameName, Date.now());
    this.endPass(frameName, true);
    if (this.shown.delete(frameName)) this.host.onSettled(frameName);
  }

  /** The action moved within the page, or the person stopped it. */
  movedInPage(frameName: string): void {
    this.setMove(frameName, null);
  }

  dispose(): void {
    for (const frameName of [...this.moves.keys()]) this.setMove(frameName, null);
    for (const frameName of [...this.passes.keys()]) this.endPass(frameName, false);
    this.shown.clear();
    this.settledAt.clear();
    this.throttles.clear();
  }

  private show(frameName: string, ask: FrameLeaveAsk, again?: string): void {
    this.shown.set(frameName, again ? { again } : {});
    this.host.onAsk(frameName, ask);
  }

  private setMove(frameName: string, move: Move | null): void {
    const before = this.moves.get(frameName);
    if (move) this.moves.set(frameName, move);
    else this.moves.delete(frameName);
    before?.settle?.(false);
  }

  private endPass(frameName: string, left: boolean): void {
    const pass = this.passes.get(frameName);
    if (!pass) return;
    this.passes.delete(frameName);
    clearTimeout(pass.timer);
    pass.end(left);
  }
}

/** Runs in the page's own world, the only one a frame has: its promise is the
 * whole channel, so nothing stays on the page for it to read, and what it says
 * can only be about the page it runs in. It answers once, after the page held
 * back a navigation; when the page goes instead, it never answers.
 *
 * Only a page knows what its own link or form was doing. A held form is kept
 * here with exactly what was sent, and `again` (an event name main made up)
 * sends that once. */
export function frameLeaveWatchScript(again: string): string {
  return `new Promise((resolve) => {
  // A page's timers can be a second late while its tab is hidden.
  const later = (run) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); run(); };
    channel.port2.postMessage(0);
  };
  const navigation = window.navigation;
  let going = null;
  const onNavigate = (event) => {
    const source = event.sourceElement;
    const mine = going = {
      url: event.destination && event.destination.url,
      type: event.navigationType,
      data: event.formData || null,
      // A page that isn't inside another one has used up the person's press by the time it is asked.
      pressed: event.userInitiated === true,
      enctype: event.formData && source
        ? source.getAttribute("formenctype") || (source.form || source).getAttribute("enctype") || ""
        : "",
    };
    // The page is asked in this same task; a later question isn't about this.
    later(() => { if (going === mine) going = null; });
  };
  const sendAgain = (held) => {
    const form = document.createElement("form");
    form.hidden = true;
    form.method = "post";
    form.action = held.url;
    form.setAttribute("enctype", held.enctype);
    for (const [name, value] of held.data) {
      const field = document.createElement("input");
      if (typeof value === "string") {
        field.type = "hidden";
        field.value = value;
      } else {
        field.type = "file";
        if (value.name) {
          const files = new DataTransfer();
          files.items.add(value);
          field.files = files.files;
        }
      }
      field.name = name;
      form.append(field);
    }
    document.documentElement.append(form);
    HTMLFormElement.prototype.submit.call(form);
  };
  const onBeforeUnload = (event) => {
    const held = going;
    const active = Boolean((held && held.pressed) || (navigator.userActivation && navigator.userActivation.isActive));
    later(() => {
      if (!event.defaultPrevented && !event.returnValue) return;
      window.removeEventListener("beforeunload", onBeforeUnload);
      if (navigation) navigation.removeEventListener("navigate", onNavigate);
      if (held && held.data)
        window.addEventListener(${JSON.stringify(again)}, () => sendAgain(held), { once: true });
      resolve({
        kind: !held ? "history" : held.data ? "form" : held.type === "reload" ? "reload" : "link",
        ...(held ? { url: held.url } : {
          back: Boolean(navigation && navigation.canGoBack),
          forward: Boolean(navigation && navigation.canGoForward),
        }),
        active,
      });
    });
  };
  if (navigation) navigation.addEventListener("navigate", onNavigate);
  window.addEventListener("beforeunload", onBeforeUnload);
})`;
}
