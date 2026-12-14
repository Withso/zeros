import { randomUUID } from "node:crypto";

/** A host→engine update is complete only after the current engine has
 * installed it. The acknowledgment carries an opaque request ID, never the
 * update itself. The engine reads host lines only after its startup recovery,
 * which a cold launch can take longer than the deadline to finish; stdin
 * buffers the update until then, so the deadline starts once that engine
 * reads them (`listening`). Its exit fails what it never confirmed. */
export class EngineAppliedSync {
  private pending = new Map<
    string,
    { owner: object; arm: () => void; finish: (error?: Error) => void }
  >();
  private readonly reading = new WeakSet<object>();

  constructor(
    private readonly acknowledgmentType: string,
    private readonly timeoutMessage: string,
  ) {}

  send(owner: object, write: (requestId: string) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve();
      };
      const arm = () => {
        if (timer || !this.pending.has(id)) return;
        timer = setTimeout(
          () => finish(new Error(this.timeoutMessage)),
          10_000,
        );
        timer.unref?.();
      };
      this.pending.set(id, { owner, arm, finish });
      try {
        write(id);
      } catch {
        finish(new Error("The engine connection changed. Try again."));
        return;
      }
      if (this.reading.has(owner)) arm();
    });
  }

  /** That engine now reads host lines: its updates' deadlines start. */
  listening(owner: object): void {
    this.reading.add(owner);
    for (const pending of [...this.pending.values()])
      if (pending.owner === owner) pending.arm();
  }

  /** That engine exited: nothing it did not confirm will be. */
  closed(owner: object): void {
    for (const pending of [...this.pending.values()])
      if (pending.owner === owner)
        pending.finish(new Error("The engine connection changed. Try again."));
  }

  acknowledge(owner: object, value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const msg = value as Record<string, unknown>;
    if (
      msg.type !== this.acknowledgmentType ||
      typeof msg.requestId !== "string"
    )
      return false;
    const pending = this.pending.get(msg.requestId);
    if (pending?.owner === owner) pending.finish();
    return true;
  }
}

/** A connection switch is complete only after the current engine has
 * installed the new credentials. */
export class ProviderCredentialSync extends EngineAppliedSync {
  constructor() {
    super(
      "engine.providerCredentialsApplied",
      "The engine did not confirm the connection change. Refresh and try again.",
    );
  }
}
