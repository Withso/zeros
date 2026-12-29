export type ChatShare = { count: number; position: number; server: number };

/** A place in a round of 100 ms slots. Changing the share never refills the current slot. */
export class ChatSlots {
  private received: number;
  private last = -Infinity;

  constructor(private share: ChatShare, private readonly clock = () => performance.now()) {
    this.received = clock();
  }

  set(share: ChatShare) {
    this.share = share;
    this.received = this.clock();
  }

  sent() { this.last = this.clock(); }

  next(ready: number, now = this.clock()): number {
    const { count, position, server } = this.share;
    const earliest = Math.max(now, ready, this.last + 100);
    const at = server + (earliest - this.received);
    const slot = Math.floor(at / 100);
    const skip = (position + count - slot % count) % count;
    const next = skip ? this.received + ((slot + skip) * 100 - server) : earliest;
    const expiry = this.received + 30_000;
    return next < expiry ? next : Math.max(expiry, earliest, this.last + 20_000);
  }
}
