import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, connect } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openProfileChannel } from "../profile-channel";

describe.skipIf(process.platform === "win32")("private profile channels", () => {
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
