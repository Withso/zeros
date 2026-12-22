import { createPrivateKey } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { encoded } from "@zeros/protocol/relay/credentials";
import { RelayConnector, RelayRefusedError } from "../../../electron/remote-hosts/relay-connector";
import { RelayChildLink } from "../transport/relay-child";
import { askDirectoryAt } from "./directory-requests";
import { serveDirectory } from "./mac-directory";
import { deviceSigner } from "./device-keys";
import { waitForMacRelay } from "./mac-relay-ready";
import { RelayRetry, type RelayAttempt } from "./relay-retry";
import { provisionRoom, room } from "./relay-room";

const start = z.strictObject({
  channel: z.literal("mac-relay"), action: z.literal("start"), origin: z.string().max(256),
  directoryOrigin: z.url({ protocol: /^https$/ }).max(2048), saved: room.nullable(), token: encoded(32),
});
const issuerReply = z.strictObject({ status: z.int(), data: z.unknown() });

/** The inherited IPC channel is the only way into this process. It has
 * neither a profile path nor an account token or a host signing key. */
export async function runMacRelay() {
  if (!process.connected || !process.send) throw new Error("Missing Relay channel");
  const stop = new AbortController();
  const { signal } = stop;
  process.once("disconnect", () => process.exit(0));
  const first = await new Promise<unknown>(resolve => process.once("message", resolve));
  const { origin, directoryOrigin, saved, token } = start.parse(first);
  serveDirectory(process, data => process.send!(data), askDirectoryAt(directoryOrigin));
  if (saved && saved.origin !== origin) throw new Error("Unexpected Relay");
  const link = new RelayChildLink(process);
  let sequence = 0;
  const call = (action: string, value?: unknown) => new Promise<unknown>((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => { process.off("message", receive); reject(new Error("No answer")); }, 30_000);
    const receive = (message: unknown) => {
      if (!message || typeof message !== "object" || !("channel" in message) || message.channel !== "mac-relay") return;
      process.off("message", receive);
      clearTimeout(timeout);
      const parsed = z.strictObject({ channel: z.literal("mac-relay"), id: z.literal(id), value: z.unknown().optional() }).safeParse(message);
      if (parsed.success) resolve(parsed.data.value);
      else reject(new Error("Invalid answer"));
    };
    process.on("message", receive);
    process.send!({ channel: "mac-relay", id, action, ...(value === undefined ? {} : { value }) });
  });
  await call("ready");
  await waitForMacRelay(origin, signal);
  const account = { origin };
  const record = saved?.registered ? saved : await provisionRoom(
    async (action, body) => issuerReply.parse(await call(action, body)),
    { account }, saved, async record => { await call("save", record); }, signal);
  const roomKey = deviceSigner(createPrivateKey({ key: Buffer.from(record.key, "base64url"), format: "der", type: "pkcs8" }));
  const { roomId, slot } = record;
  await call("attach", { roomId, roomKey: roomKey.publicKey });
  const retry = new RelayRetry();
  while (!signal.aborted) {
    let connector: RelayConnector | undefined;
    let attempt: RelayAttempt = { kind: "failed" };
    try {
      connector = await RelayConnector.connect({ enabled: true, account, token, link, roomId, roomKey, slot, signal, runtimeDir: "" });
      await call("publish");
      if (!record.registered) {
        await call("save", { ...record, registered: true });
        record.registered = true;
      }
      attempt = { kind: "connected" };
      await connector.ended;
    } catch (error) {
      connector?.stop();
      if (error instanceof RelayRefusedError) {
        if (error.status === 410 && error.notice === "room-unknown") {
          await call("save", { ...record, registered: false, ...(record.registered && { expired: true }) });
          return;
        }
        attempt = { kind: "refused", status: error.status, notice: error.notice };
      }
    }
    await sleep(retry.next(attempt), undefined, { signal });
  }
}
