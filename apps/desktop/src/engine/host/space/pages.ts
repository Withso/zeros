// The way into a closed space, for the pages of whoever it belongs to. The host itself connects nowhere: the program inside
// dials a port of the space and calls here, so a page can't lead outside. That program belongs to whoever is in the space,
// so a call proves only which space it came from, as everything it says.
import { randomBytes } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { knocks } from "./door";

/** Letters of a token, and after it one for what became of the port. */
const TOKEN = 32, OPEN = "+", NOBODY = "-";
/** So many callers may be here that didn't say whose they are yet, each for so long. */
const UNNAMED = 64, NAMES_ITSELF = 5_000;

export type Called = Socket | "closed" | "failed";
export interface Pages {
  path: string;
  /** Asks the program inside with a token of its own, and waits for its call. */
  call(ask: (token: string) => void, waitMs: number): Promise<Called>;
  close(): void;
}

export function openPages(path: string): Promise<Pages> {
  const waiting = new Map<string, (called: Called) => void>(), unnamed = new Set<Socket>();
  let open = true;
  const close = () => {
    open = false;
    server.close();
    for (const client of unnamed) client.destroy();
    for (const done of [...waiting.values()]) done("failed");
  };
  // Whoever calls unasked without end has no new pages for as long as this space lives. The rest of it goes on.
  const knock = knocks(close);
  // It reads one chunk ahead and no more, as from any page's server (previews.ts).
  const server = createServer({ allowHalfOpen: true, highWaterMark: 1 }, client => {
    client.on("error", () => client.destroy());
    if (!open || unnamed.size >= UNNAMED) { client.destroy(); return knock(); }
    unnamed.add(client);
    const late = setTimeout(() => client.destroy(), NAMES_ITSELF), named = () => { clearTimeout(late); unnamed.delete(client); };
    const stranger = () => { named(); knock(); };
    const read = () => {
      const word = (client.read(TOKEN + 1) as Buffer | null)?.toString("latin1");
      // Nothing yet, or never.
      if (word === undefined) { if (client.readableEnded) client.destroy(); return; }
      const done = waiting.get(word.slice(0, TOKEN)), found = word[TOKEN];
      if (!done || !found) return void client.destroy();
      client.off("readable", read).off("end", read).off("close", stranger);
      named();
      if (found === OPEN) return done(client);
      client.destroy();
      done(found === NOBODY ? "closed" : "failed");
    };
    client.on("readable", read).on("end", read).on("close", stranger);
  });
  return new Promise((ready, fail) => {
    server.once("error", fail).listen(path, () => ready({
      path, close,
      call: (ask, waitMs) => new Promise(resolve => {
        if (!open) return resolve("failed");
        const token = randomBytes(TOKEN / 2).toString("hex");
        const done = (called: Called) => { clearTimeout(late); waiting.delete(token); resolve(called); };
        const late = setTimeout(() => done("failed"), waitMs);
        waiting.set(token, done);
        ask(token);
      }),
    }));
  });
}
