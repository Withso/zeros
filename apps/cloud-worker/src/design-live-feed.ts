import type { CDPSession } from "playwright-core";
import { createHash } from "node:crypto";
import { DESIGN_LIMITS, type DesignPreviewImage } from "@zeros/protocol/cloud-design";

/** One unacknowledged picture provides backpressure all the way to Chromium.
 * A static page produces no repeated captures. The consumer can abandon its
 * wait independently of a click or a new session. */
export class DesignLiveFeed {
  private frame?: { data: string; sessionId: number };
  private receive?: (picture?: DesignPreviewImage) => void;
  private running = false;
  private ack?: NodeJS.Timeout;
  private last?: string;

  constructor(private cdp: CDPSession) {
    cdp.on("Page.screencastFrame", frame => {
      if (!this.running || this.frame || frame.data.length > DESIGN_LIMITS.pngChars) {
        this.confirm(frame.sessionId);
        return;
      }
      this.frame = frame;
      this.flush();
    });
  }

  async start() {
    if (this.running) return;
    this.running = true;
    await this.cdp.send("Page.startScreencast", { format: "png", maxWidth: 1280, maxHeight: 1280, everyNthFrame: 1 });
  }

  private confirm(sessionId: number) {
    void this.cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  }

  private flush() {
    if (!this.frame || !this.receive || this.ack || !this.running) return;
    const { data, sessionId } = this.frame;
    this.frame = undefined;
    this.ack = setTimeout(() => {
      this.ack = undefined;
      this.confirm(sessionId);
      this.flush();
    }, 50).unref();
    const revision = createHash("sha256").update(data).digest("hex");
    if (revision === this.last) return;
    this.last = revision;
    this.receive({ png: data, revision });
  }

  next(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.receive) throw new Error("Already receiving this page.");
    if (!this.running) return Promise.resolve(undefined);
    return new Promise<DesignPreviewImage | undefined>(resolve => {
      const cancel = () => done();
      const done = (picture?: DesignPreviewImage) => {
        this.receive = undefined;
        signal.removeEventListener("abort", cancel);
        resolve(picture);
      };
      this.receive = done;
      signal.addEventListener("abort", cancel, { once: true });
      this.flush();
    });
  }

  reset() {
    this.receive?.();
    if (this.frame) this.confirm(this.frame.sessionId);
    this.frame = undefined;
  }

  async pause() {
    this.running = false;
    this.reset();
    clearTimeout(this.ack);
    this.ack = undefined;
    await this.cdp.send("Page.stopScreencast").catch(() => {});
  }
}
