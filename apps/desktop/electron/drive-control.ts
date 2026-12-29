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
  private generation = new AbortController();
  constructor(private main: Main) {}
  changed() {
    const now = this.main.user();
    if (this.bound && (now?.accountId !== this.bound.accountId || now.sessionId !== this.bound.sessionId)) this.reset();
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
    const account = this.main.user()?.accountId;
    if (account) this.main.write(JSON.stringify({ type: "host.drive.resume", account }) + "\n");
  }
  reset() {
    this.generation.abort();
    this.generation = new AbortController();
    if (this.bound) this.main.write('{"type":"host.drive.reset"}\n');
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
      if (!signal.aborted)
        reply(data ? { data } : { error: [401, 403, 404].includes(response.status) ? "denied" : "offline" });
    } catch {
      this.changed();
      if (!signal.aborted) reply({ error: "offline" });
    }
  }
}
