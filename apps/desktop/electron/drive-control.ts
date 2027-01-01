import { request, discovery } from "../shared/drive-control";

type Owner = { accountId: string; sessionId: string };
type Main = {
  user(): Owner | null;
  session(): Promise<(Owner & { accessToken: string }) | null>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  base(): string;
  write: (line: string) => boolean;
};
export class DriveControl {
  private bound?: Owner;
  private retiring = false;
  private missingUntil = 0;
  private retryAt = 0;
  private retryMs = 60000;
  private emptyUntil = 0;
  private readonly quiet = 6 * 3600_000;
  private generation = new AbortController();
  constructor(private main: Main) {}
  changed() {
    const now = this.main.user();
    if (this.bound && (now?.accountId !== this.bound.accountId || now.sessionId !== this.bound.sessionId)) this.reset();
    if (
      !this.bound &&
      now &&
      !this.retiring &&
      this.main.write(JSON.stringify({ type: "host.drive.account", account: now.accountId }) + "\n")
    )
      this.bound = { accountId: now.accountId, sessionId: now.sessionId };
  }
  retire(user: Owner) {
    if (this.bound?.accountId === user.accountId && this.bound.sessionId === user.sessionId) this.reset();
  }
  beforeSignOut() {
    this.retiring = true;
    this.reset();
  }
  resume() {
    if (!this.retiring) return;
    this.retiring = false;
    this.changed();
  }
  reset() {
    this.generation.abort();
    this.generation = new AbortController();
    if (this.bound) this.main.write('{"type":"host.drive.reset"}\n');
    this.emptyUntil = 0;
    this.retryAt = 0;
    this.retryMs = 60000;
    this.bound = undefined;
  }
  async receive(value: unknown) {
    const parsed = request.safeParse(value);
    if (!parsed.success) return;
    const { id, account, repositories } = parsed.data;
    const reply = (fields: object) =>
      this.main.write(JSON.stringify({ type: "host.drive.reply", id, account, ...fields }) + "\n");
    this.changed();
    const user = this.main.user();
    if (this.retiring || !user || user.accountId !== account) {
      reply({ error: "denied" });
      return;
    }
    this.bound = { accountId: account, sessionId: user.sessionId };
    if (!repositories) {
      reply({});
      return;
    }
    if (Date.now() < this.missingUntil) {
      reply({ error: "unconfigured" });
      return;
    }
    if (Date.now() < this.emptyUntil) {
      reply({ data: { grant: null, matches: [], ambiguous: [], noProjects: true } });
      return;
    }
    if (performance.now() < this.retryAt) {
      reply({ error: "offline" });
      return;
    }
    const { signal } = this.generation;
    try {
      const session = await this.main.session();
      this.changed();
      if (signal.aborted) return;
      if (!session) {
        reply({ error: "offline" });
        return;
      }
      if (session.accountId !== account || session.sessionId !== user.sessionId) {
        reply({ error: "denied" });
        return;
      }
      const response = await this.main.fetch(this.main.base() + "/v1/drive/ticket", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + session.accessToken },
        body: JSON.stringify({ repositories }),
      });
      const data = response.ok ? discovery.parse(await response.json()) : undefined;
      this.changed();
      if (signal.aborted) return;
      if (response.status === 429 || response.status >= 500) {
        this.retryAt = performance.now() + this.retryMs;
        this.retryMs = Math.min(600000, this.retryMs * 2);
        reply({ error: "offline" });
        return;
      }
      this.retryAt = 0;
      this.retryMs = 60000;
      if (response.status === 404) {
        this.missingUntil = Date.now() + this.quiet;
        reply({ error: "unconfigured" });
        return;
      }
      if (data?.noProjects) this.emptyUntil = Date.now() + this.quiet;
      reply(data ? { data } : { error: [401, 403].includes(response.status) ? "denied" : "offline" });
    } catch {
      this.changed();
      if (!signal.aborted) reply({ error: "offline" });
    }
  }
}
