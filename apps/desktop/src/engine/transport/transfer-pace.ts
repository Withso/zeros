import { RELAY_ALLOWANCE } from "@zeros/protocol/relay/allowance";

/**
 * The Relay meters each host's room at 2 MiB/s with an 8 MiB burst, across
 * every peer and both directions, and ends a stream that overspends. Its
 * bucket may be nearly empty when a transfer starts, so transfers on one
 * connection start with nothing saved and earn at half its rate, up to half
 * its burst: they never overtake the Relay's refill.
 */
export const RELAY_TRANSFER_PACE = Object.freeze({ bytesPerSecond: 1024 * 1024, burstBytes: 4 * 1024 * 1024 });

/** A token bucket of wire bytes, empty at first. `take` resolves once the bytes fit. */
export class TransferPacer {
  private tokens = 0;
  private rate: number;
  private at: number;
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly pace: { bytesPerSecond: number; burstBytes: number },
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
    private readonly slow: () => boolean = () => false) {
    this.rate = this.currentRate();
    this.at = now();
  }

  take(bytes: number): Promise<void> {
    const turn = this.queue.then(async () => {
      const cost = Math.min(bytes, this.pace.burstBytes);
      this.refill(cost);
      while (this.tokens < cost) {
        await this.sleep(Math.ceil((cost - this.tokens) / this.rate * 1000));
        this.refill(cost);
      }
      this.tokens -= cost;
    });
    this.queue = turn.catch(() => {});
    return turn;
  }

  private currentRate() {
    return this.slow() ? RELAY_ALLOWANCE.slowTransferBytesPerSecond : this.pace.bytesPerSecond;
  }

  private refill(cost: number) {
    const now = this.now();
    const rate = this.currentRate();
    if (this.rate !== rate) {
      this.tokens = 0;
      this.rate = rate;
      this.at = now;
    }
    // While slow, idle time may pay for one piece, never a burst of pieces.
    const cap = this.slow() ? cost : this.pace.burstBytes;
    this.tokens = Math.min(cap, this.tokens + Math.max(0, now - this.at) / 1000 * rate);
    this.at = now;
  }
}

/** What a chunk costs on the wire: its base64 text and room for the envelope and records around it. */
export const wireBytes = (chunk: number) => Math.ceil(chunk / 3) * 4 + 4096;
