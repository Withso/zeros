import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { expect, it, vi } from "vitest";
import { FileService } from "../../apps/cloud-worker/src/workspace/files";
import { repositoryFixture } from "../../apps/cloud-worker/src/workspace/__tests__/repository-fixture";
import { runCliAccount, type VerifiedCliAccount } from "../../apps/desktop/src/cli-account";
import { runCloudCopy } from "../../apps/desktop/src/cli-cloud-copy";

vi.mock("../../apps/desktop/src/cli-account", () => ({ runCliAccount: vi.fn() }));

it.skipIf(process.platform !== "linux")("keeps two actual Cloud file services in sync and stops at a conflicting edit", async () => {
  const a = randomUUID(), b = randomUUID(), org = randomUUID(), accountId = randomUUID();
  const source = await repositoryFixture(), target = await repositoryFixture();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("Expected loopback");
  const issued = new Map<string, FileService>();
  const base = "https://dev-api.zeros.build/p/zd-1234abcd/12345678abcd";
  let checkpoint: unknown;
  let destinationWrites = 0;
  let loseReply = false;
  let revoked = false;
  server.on("connection", (socket, req) => {
    const token = req.headers["sec-websocket-protocol"]?.split(/,\s*/)[1] ?? "";
    const service = issued.get(token);
    if (!service) return socket.terminate();
    issued.delete(token);
    socket.on("message", async raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === "CONNECTED") return;
      if (frame.op === "file.write") destinationWrites++;
      const result = await service.handle(frame.op, frame.params);
      if (frame.op === "file.write" && loseReply) {
        loseReply = false;
        return socket.terminate();
      }
      socket.send(JSON.stringify({ type: "WORKSPACE_RESPONSE", requestId: frame.id, result }));
    });
    socket.send(JSON.stringify({ type: "ENGINE_READY", protocolVersion: 1 }));
  });
  const account: VerifiedCliAccount = {
    base, accountId, expiresAt: Date.now() + 60000,
    post: async () => { throw new Error("Unexpected passive device connection"); },
    mirrorRecord: () => ({ read: () => checkpoint, exists: () => !!checkpoint, write: state => { checkpoint = state; }, release() {} }),
    async editor(id, connect) {
      if (revoked) throw new Error("Access revoked");
      if (!connect) return { workspace: {
        id, creatorUserId: accountId, organizationId: org, repository: "test/test", state: "running", archivedAt: null,
      } };
      const token = "ticket." + randomUUID();
      issued.set(token, new FileService((id === a ? source : target).scope));
      return {
        url: base.replace("https:", "wss:") + "/v2/cloud/workspaces/" + id + "/bridge",
        protocols: ["zeros.cloud.v2", token], expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    },
  };
  vi.mocked(runCliAccount).mockImplementation(async (_args, _options, run) => run!(account));
  const lines: string[] = [];
  let cycles = 0;
  try {
    const file = join(target.root, "readme.txt");
    const code = await runCloudCopy(["connect", "--cloud", a, "--preview", "zd-1234abcd/12345678abcd",
      "--to-cloud", b, "--file", "readme.txt"], {
      out: line => lines.push(line),
      openEditor: (_, protocols) => new WebSocket("ws://127.0.0.1:" + address.port, protocols),
      wait: async () => {
        cycles++;
        if (cycles === 1) await writeFile(join(source.root, "readme.txt"), "new content");
        else if (cycles === 2) {
          expect(await readFile(file, "utf8")).toBe("new content");
          await writeFile(file, "independent edit");
        } else throw new Error("Failed to stop on conflict");
      },
    });
    expect(code).toBe(1);
    expect(cycles).toBe(2);
    expect(lines.at(-1)).toMatch(/differs/);
    expect(await readFile(file, "utf8")).toBe("independent edit");
    expect(destinationWrites).toBe(1);
    expect(JSON.stringify(checkpoint)).not.toContain("new content");
    const onceMore = () => runCloudCopy(["connect", "--cloud", a, "--preview", "zd-1234abcd/12345678abcd",
      "--to-cloud", b, "--file", "readme.txt", "--once"], {
      out: line => lines.push(line),
      openEditor: (_, protocols) => new WebSocket("ws://127.0.0.1:" + address.port, protocols),
    });

    // The owner has resolved the conflict in both editors. No write is needed.
    await writeFile(join(source.root, "readme.txt"), "independent edit");
    expect(await onceMore()).toBe(0);
    expect(destinationWrites).toBe(1);

    await writeFile(join(source.root, "readme.txt"), "after resolution");
    loseReply = true;
    expect(await onceMore()).toBe(1);
    expect(await readFile(file, "utf8")).toBe("after resolution");
    expect(await onceMore()).toBe(0);
    expect(destinationWrites).toBe(2);
    await writeFile(join(source.root, "readme.txt"), "no access");
    revoked = true;
    expect(await onceMore()).toBe(1);
    expect(await readFile(file, "utf8")).toBe("after resolution");
    expect(destinationWrites).toBe(2);
    expect(issued.size).toBe(0);
  } finally {
    for (const client of server.clients) client.terminate();
    server.close();
    await once(server, "close");
  }
});
