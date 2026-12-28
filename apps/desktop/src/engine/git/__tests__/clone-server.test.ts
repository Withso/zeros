import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CloneProgress } from "../clone-progress";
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

it("stops a real process group when the server falls silent and clears staging", async () => {
  const progress = new CloneProgress(() => {});
  const clock = vi.spyOn(Date, "now");
  try {
    await withServer(() => { clock.mockReturnValue(Date.now() + 61_000); }, async (url, parentFolder) => {
      await expect(cloneRepo({ url, parentFolder }, progress)).rejects.toThrow();
      expect(progress.timedOut).toBe(true);
    });
  } finally {
    clock.mockRestore();
    progress.dispose();
  }
}, 15_000);

it("reports a server dropping the connection as a network error", async () => {
  await withServer(res => res.destroy(), async (url, parentFolder) => {
    await expect(cloneRepo({ url, parentFolder })).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });
});
