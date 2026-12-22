import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, connect } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openProfileChannel } from "../profile-channel";
import { RemoteFrameDecoder } from "../transport/remote-frames";

describe.skipIf(process.platform === "win32")("private profile channels", () => {
  it("opens to a client from any release: the wire version never follows the workspace protocol", async () => {
    const root = mkdtempSync(join(tmpdir(), "zeros-ipc-"));
    const server = createServer();
    try {
      server.listen(join(root, "channel"));
      await once(server, "listening");
      const accepted = once(server, "connection");
      const client = connect(join(root, "channel"));
      const [peer] = await accepted;
      try {
        const opening = openProfileChannel(client, randomBytes(32), "client").catch(() => {});
        const [bytes] = await once(peer, "data");
        const decoder = new RemoteFrameDecoder(8192);
        decoder.append(bytes);
        expect(JSON.parse(String(decoder.next()!.frame))).toMatchObject({ t: "hello", v: 22 });
        peer.destroy();
        await opening;
      } finally { client.destroy(); peer.destroy(); }
    } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it.each([true, false])("authenticates before delivering any control records (same key %s)", async same => {
    const root = mkdtempSync(join(tmpdir(), "zeros-ipc-"));
    const path = join(root, "channel");
    const key = randomBytes(32);
    const server = createServer();
    try {
      server.listen(path);
      await once(server, "listening");
      const accepted = once(server, "connection");
      const client = connect(path);
      const [peer] = await accepted;
      const opened = Promise.all([
        openProfileChannel(client, same ? key : randomBytes(32), "client"),
        openProfileChannel(peer, key, "owner"),
      ]);
      try {
        if (!same) await expect(opened).rejects.toThrow();
        else {
          const [a, b] = await opened;
          a.send("first");
          a.send("second");
          expect(await b.receive()).toBe("first");
          expect(await b.receive()).toBe("second");
          b.send("receipt");
          expect(await a.receive()).toBe("receipt");
        }
      } finally { client.destroy(); peer.destroy(); }
    } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
  });
});
