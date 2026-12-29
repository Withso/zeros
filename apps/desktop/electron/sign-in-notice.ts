type Binding = { accountId: string; sessionId: string };
type Shown = { close(): void };
type Hooks = {
  session(): Partial<Binding> | null;
  show(title: string, body: string, click: () => void, closed: () => void): Shown;
  open(binding: Binding): void;
};

export class SignInNotices {
  private readonly shown = new Map<string, Shown>();
  private owner: Binding | null = null;
  constructor(private readonly hooks: Hooks) {}

  private current(binding: Binding): boolean {
    const session = this.hooks.session();
    return session?.accountId === binding.accountId && session.sessionId === binding.sessionId;
  }

  receive(binding: Binding, { title, body, sessionId }: Record<string, unknown>): void {
    if (typeof sessionId !== "string" || sessionId === binding.sessionId || !this.current(binding)) return;
    if (typeof title !== "string" || typeof body !== "string" || title.length > 256 || body.length > 512) return;
    this.sessionChanged();
    if (this.shown.has(sessionId)) return;
    this.owner = binding;
    const notification = this.hooks.show(title, body, () => {
      if (this.shown.get(sessionId) === notification && this.current(binding)) this.hooks.open(binding);
    }, () => {
      if (this.shown.get(sessionId) === notification) this.shown.delete(sessionId);
    });
    this.shown.set(sessionId, notification);
    if (this.shown.size > 64) {
      const oldest = this.shown.keys().next().value!;
      this.shown.get(oldest)?.close();
      this.shown.delete(oldest);
    }
  }

  sessionChanged(): void {
    if (this.owner && !this.current(this.owner)) this.clear();
  }

  clear(): void {
    this.owner = null;
    for (const notification of this.shown.values()) notification.close();
    this.shown.clear();
  }
}
