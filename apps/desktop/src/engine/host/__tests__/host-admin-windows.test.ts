import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { encodeRemoteFrame } from "../../transport/remote-host";
import type { HostAdmin } from "../admin";
import { callHostAdmin, HostAdminChannel, hostAdminPaths, HostNotRunningError, type HostStatus } from "../admin-channel";
import { hostProfileLayout } from "../profile";
import { openHostProfile } from "../start";
import { createPrivateWindowsProfile } from "../windows-profile";

describe.runIf(process.platform === "win32")("the admin channel on Windows", () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const base of folders.splice(0)) rmSync(base, { recursive: true, force: true });
  });

  test("answers its owner over a private per-run pipe and refuses a token sent in the clear", async () => {
    // TEMP may hold an 8.3 short name, which a profile path may not use.
    const base = realpathSync.native(mkdtempSync(path.join(realpathSync.native(tmpdir()), "ha-")));
    folders.push(base);
    const root = path.join(base, "profile");
    createPrivateWindowsProfile(root);
    openHostProfile({ root }).release();
    const layout = hostProfileLayout(root);
    const status = { profileRoot: layout.root } as HostStatus;
    const channel = new HostAdminChannel({ profileRoot: layout.root, runtimeDir: layout.runtimeDir, admin: {} as HostAdmin, status: () => status });
    await channel.start();
    const { endpointFile } = hostAdminPaths(layout.runtimeDir);
    let pipe: string;
    try {
      const endpoint = JSON.parse(readFileSync(endpointFile, "utf8")) as { pipe: string; token: string };
      pipe = endpoint.pipe;
      expect(pipe).toMatch(/^\\\\\.\\pipe\\zeros-host-[0-9a-f]{32}$/);
      expect(channel.socketPath).toBe(pipe);
      expect(await callHostAdmin(layout.root, { op: "status" })).toEqual({ ok: true, status });
      const clear = net.createConnection(pipe);
      const received: Buffer[] = [];
      clear.on("data", chunk => received.push(chunk));
      clear.on("error", () => undefined);
      clear.write(encodeRemoteFrame({ type: "admin", id: "a", token: endpoint.token, profileRoot: layout.root, op: "status" }));
      await new Promise(resolve => clear.once("close", resolve));
      expect(received).toEqual([]);
    } finally { await channel.stop(); }
    expect(() => readFileSync(endpointFile)).toThrow();
    await expect(callHostAdmin(layout.root, { op: "status" })).rejects.toThrow(HostNotRunningError);
  });
});
