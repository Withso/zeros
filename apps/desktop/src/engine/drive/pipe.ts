import { randomUUID } from "node:crypto";
import { answer, type Discovery, type Repository } from "../../../shared/drive-control";

type Result = Discovery | "ready" | "offline" | "denied" | "unconfigured";
export class DrivePipe {
  private pending = new Map<string, (value: Result) => void>();
  private closed = false;
  constructor(
    readonly account: string,
    private write: (line: string) => void,
  ) {}
  ask(repositories?: Repository[]): Promise<Result> {
    if (this.closed) return Promise.resolve("denied");
    return new Promise((resolve) => {
      const id = randomUUID();
      const done = (value: Result) => {
        this.pending.delete(id);
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => done("offline"), 20000).unref();
      this.pending.set(id, done);
      try {
        this.write(JSON.stringify({ type: "drive.request", id, account: this.account, repositories }) + "\n");
      } catch {
        done("offline");
      }
    });
  }
  receive(value: unknown) {
    const parsed = answer.safeParse(value);
    if (!parsed.success || parsed.data.account !== this.account) return;
    const { id, data, error } = parsed.data;
    this.pending.get(id)?.(error ?? data ?? "ready");
  }
  close() {
    this.closed = true;
    for (const done of this.pending.values()) done("denied");
  }
}
