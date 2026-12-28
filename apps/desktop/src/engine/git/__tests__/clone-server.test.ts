import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as transfer from "../git-transfer";
import { cloneRepo } from "../init-clone";

async function withServer(respond: (res: ServerResponse) => void, run: (url: string, parentFolder: string) => Promise<void>) {
  const parentFolder = await mkdtemp(join(tmpdir(), "git-http-"));
  const server = createServer((_req, res) => respond(res));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server");
  try {
    await run(`http://127.0.0.1:${address.port}/remote.git`, parentFolder);
    expect(await readdir(parentFolder)).toEqual([]);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(parentFolder, { recursive: true, force: true });
  }
}

it("asks HTTP to detect a dead connection even when no progress is printed", async () => {
  const run = vi.spyOn(transfer, "runGitTransfer").mockRejectedValue(new Error("stop"));
  try {
    await withServer(res => res.destroy(), async (url, parentFolder) => {
      await expect(cloneRepo({ url, parentFolder })).rejects.toThrow();
      expect(run.mock.calls[0]?.[1]).toEqual(expect.arrayContaining(["http.lowSpeedLimit=1", "http.lowSpeedTime=60"]));
    });
  } finally { run.mockRestore(); }
});

it.skipIf(process.env.ZEROS_TEST_LONG_CLONE !== "1")("lets Git stop a silent server and clears staging", async () => {
  await withServer(() => {}, async (url, parentFolder) => {
    await expect(cloneRepo({ url, parentFolder })).rejects.toMatchObject({ code: "CLONE_TIMEOUT" });
  });
}, 90_000);

it("reports a server dropping the connection as a network error", async () => {
  await withServer(res => res.destroy(), async (url, parentFolder) => {
    await expect(cloneRepo({ url, parentFolder })).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });
});
