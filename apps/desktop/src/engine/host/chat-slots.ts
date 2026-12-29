export type ChatShare = { count: number; position: number; server: number };

/** A place in a round of 100 ms slots. Changing the share never refills the current slot. */
export class ChatSlots {
  private received: number;
  private last = -Infinity;
  private copies = 1;
  private round = 100;

  constructor(private share: ChatShare, private readonly clock = () => performance.now()) {
    this.received = clock();
  }

  set(share: ChatShare) {
    this.share = share;
    this.received = this.clock();
  }

  sent(copies = 1) {
    this.last = this.clock();
    this.copies = Math.max(1, copies);
    this.round = this.share.count * 100;
  }

  next(ready: number, now = this.clock()): number {
    const { count, position, server } = this.share;
    // A single write can fan out to several connections. Skip one round for each
    // extra copy. A larger group must not retroactively lengthen an earlier charge.
    const skipped = (this.copies - 1) * Math.min(this.round, count * 100);
    const earliest = Math.max(now, ready, this.last + 100 + skipped);
    const at = server + (earliest - this.received);
    const slot = Math.floor(at / 100);
    const skip = (position + count - slot % count) % count;
    const next = skip ? this.received + ((slot + skip) * 100 - server) : earliest;
    const expiry = this.received + 45_000;
    return next < expiry ? next : Math.max(expiry, earliest, this.last + this.copies * 20_000);
  }
}
