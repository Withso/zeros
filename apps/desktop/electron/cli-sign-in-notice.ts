type Binding = { accountId: string; sessionId: string };
type Hooks = {
  machine(salt: string): Promise<string | null>;
  session(): Promise<Partial<Binding> | null>;
  show(title: string, body: string, click: () => Promise<void>): void;
  open(): void;
};

export async function showCliSignIn(binding: Binding, payload: Record<string, unknown>, hooks: Hooks): Promise<void> {
  const { title, body, origin } = payload;
  if (typeof title !== "string" || typeof body !== "string" || title.length > 100 || body.length > 512) return;
  if (typeof origin === "string") {
    const [salt, id] = origin.split(":");
    if (salt && id && await hooks.machine(salt) === id) return;
  }
  const current = async () => {
    const session = await hooks.session().catch(() => null);
    return session?.accountId === binding.accountId && session.sessionId === binding.sessionId;
  };
  if (await current()) hooks.show(title, body, async () => {
    if (await current()) hooks.open();
  });
}
