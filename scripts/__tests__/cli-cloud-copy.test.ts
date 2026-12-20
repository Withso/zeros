import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { expect, it, vi } from "vitest";
import { FileService } from "../../apps/cloud-worker/src/workspace/files";
import { repositoryFixture } from "../../apps/cloud-worker/src/workspace/__tests__/repository-fixture";
import { runCliAccount, type VerifiedCliAccount } from "../../apps/desktop/src/cli-account";
import { runCloudCopy } from "../../apps/desktop/src/cli-cloud-copy";

vi.mock("node:fs/promises", async load => ({ ...await load<typeof import("node:fs/promises")>() }));
vi.mock("../../apps/desktop/src/cli-account", async load => ({
  ...await load<typeof import("../../apps/desktop/src/cli-account")>(), runCliAccount: vi.fn(),
}));

it.skipIf(process.platform !== "linux")("keeps two actual Cloud file services in sync and stops at a conflicting edit", async () => {
  const a = randomUUID(), b = randomUUID(), org = randomUUID(), accountId = randomUUID();
  const source = await repositoryFixture(), target = await repositoryFixture();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("Expected loopback");
  const issued = new Map<string, FileService>();
  const base = "https://dev-api.zeros.build/p/zd-1234abcd/12345678abcd";
  const checkpoints = new Map<string, unknown>();
  const locked = new Set<string>();
  let tickets = 0;
  let destinationWrites = 0;
  let loseReply = false;
  let revoked = false;
  let changeSourceDuringScan = false;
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
      if (changeSourceDuringScan && frame.op === "file.read" && frame.params.path === "notes.txt") {
        changeSourceDuringScan = false;
        await writeFile(join(source.root, "readme.txt"), "moved on");
      }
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
    mirrorRecord: key => {
      if (locked.has(key)) throw new Error("Already syncing");
      locked.add(key);
      return { read: () => checkpoints.get(key), exists: () => checkpoints.has(key),
        write: state => { checkpoints.set(key, state); }, release: () => { locked.delete(key); } };
    },
    async editor(id, connect) {
      if (revoked) throw new Error("Access revoked");
      if (!connect) return { workspace: {
        id, creatorUserId: accountId, organizationId: org, repository: "test/test", state: "running", archivedAt: null,
      } };
      tickets++;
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
    expect(tickets).toBe(2);
    expect(lines.at(-1)).toMatch(/differs/);
    expect(await readFile(file, "utf8")).toBe("independent edit");
    expect(destinationWrites).toBe(1);
    expect(JSON.stringify([...checkpoints.values()])).not.toContain("new content");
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
    const notes = "notes.txt";
    const second = join(target.root, notes);
    await writeFile(second, "v1");
    await writeFile(join(source.root, notes), "v1");
    const copyBoth = () => runCloudCopy(["connect", "--cloud", a, "--preview", "zd-1234abcd/12345678abcd",
      "--to-cloud", b, "--file", "readme.txt", "--file", notes, "--once"], {
      out: line => lines.push(line),
      openEditor: (_, protocols) => new WebSocket("ws://127.0.0.1:" + address.port, protocols),
    });
    const before = tickets;
    expect(await copyBoth()).toBe(0);
    expect(tickets - before).toBe(2);
    expect(checkpoints.size).toBe(2);
    expect(locked.size).toBe(0);

    await writeFile(join(source.root, "readme.txt"), "v2");
    await writeFile(join(source.root, notes), "v2");
    await writeFile(second, "independent");
    expect(await copyBoth()).toBe(1);
    expect(lines.at(-1)).toMatch(/differs/);
    expect(destinationWrites).toBe(2);
    expect(await readFile(file, "utf8")).toBe("after resolution");
    expect(await readFile(second, "utf8")).toBe("independent");
    expect(locked.size).toBe(0);

    await writeFile(second, "v1");
    changeSourceDuringScan = true;
    expect(await copyBoth()).toBe(1);
    expect(destinationWrites).toBe(2);
    expect(await readFile(file, "utf8")).toBe("after resolution");
    expect(await readFile(second, "utf8")).toBe("v1");
    await writeFile(join(source.root, "readme.txt"), "v2");
    loseReply = true;
    expect(await copyBoth()).toBe(1);
    expect(locked.size).toBe(0);
    expect(await copyBoth()).toBe(0);
    expect(destinationWrites).toBe(4);
    expect(await readFile(file, "utf8")).toBe("v2");
    expect(await readFile(second, "utf8")).toBe("v2");
    expect(await onceMore()).toBe(0);
    expect(locked.size).toBe(0);
    await writeFile(join(source.root, "readme.txt"), "no access");
    revoked = true;
    expect(await onceMore()).toBe(1);
    expect(await readFile(file, "utf8")).toBe("v2");
    expect(destinationWrites).toBe(4);
    expect(issued.size).toBe(0);
  } finally {
    for (const client of server.clients) client.terminate();
    server.close();
    await once(server, "close");
  }
});

it.skipIf(process.platform !== "linux")("preserves a destination edit even at the final publication boundary", async () => {
  const { scope, root } = await repositoryFixture();
  const file = join(root, "readme.txt");
  const fs = await import("node:fs/promises");
  const rename = fs.rename;
  const service = new FileService(scope);
  const hook = vi.spyOn(fs, "rename").mockImplementationOnce(async (a, b) => {
    await writeFile(file, "late editor");
    return rename(a, b);
  });
  try {
    const result = await service.handle("file.write", {
      path: "readme.txt", mirrorText: "incoming", expectedContent: "initial\n",
    });
    expect(hook).toHaveBeenCalled();
    expect(await readFile(file, "utf8")).toBe("late editor");
    expect(result).toMatchObject({ kind: "error" });
  } finally { hook.mockRestore(); }
});

it.skipIf(process.platform !== "linux")("distinguishes literal replacement characters from invalid bytes during publication", async () => {
  const { scope, root } = await repositoryFixture();
  const file = join(root, "readme.txt");
  const service = new FileService(scope);
  await writeFile(file, "\uFFFD");
  const params = { path: "readme.txt", exactUtf8: true };
  expect(await service.handle("file.read", params)).toMatchObject({ content: "\uFFFD", bytes: 3 });
  await writeFile(file, Buffer.of(0xff));
  expect(await service.handle("file.read", params)).not.toMatchObject({ kind: "text" });
  expect(await service.handle("file.write", { path: "readme.txt", mirrorText: "changed", expectedContent: "\uFFFD" }))
    .toMatchObject({ kind: "error" });
  expect(await readFile(file)).toEqual(Buffer.of(0xff));
});

it("refuses unsafe, repeated and oversized file lists before opening a login", async () => {
  const args = ["connect", "--cloud", randomUUID(), "--preview", "zd-1234abcd/12345678abcd",
    "--to-cloud", randomUUID(), "--file", "a.txt"];
  vi.mocked(runCliAccount).mockClear();
  for (const tail of [["--file"], ["--file", "a.txt"], ["--file", "../file"], ["--file", "id_rsa"],
    ["--once", "--file", "b.txt"], ["--once", "--once"], Array.from({ length: 8 }, (_, i) => ["--file", String(i)]).flat()]) {
    expect(await runCloudCopy([...args, ...tail], {})).toBe(2);
  }
  expect(runCliAccount).not.toHaveBeenCalled();
});

it("releases earlier file locks if a later bind fails", async () => {
  const release = vi.fn();
  const record = vi.fn().mockReturnValueOnce({ exists: () => false, release }).mockImplementation(() => { throw new Error("busy"); });
  vi.mocked(runCliAccount).mockImplementationOnce(async (_args, _options, run) =>
    run!({ accountId: randomUUID(), mirrorRecord: record } as unknown as VerifiedCliAccount));
  expect(await runCloudCopy(["connect", "--cloud", randomUUID(), "--preview", "zd-1234abcd/12345678abcd",
    "--to-cloud", randomUUID(), "--file", "a", "--file", "b", "--once"], { out: vi.fn() })).toBe(1);
  expect(release).toHaveBeenCalledOnce();
});

it("attempts every release even if another file lock could not be removed", async () => {
  const releases = [vi.fn(), vi.fn()];
  const record = vi.fn();
  for (const release of releases) {
    release.mockImplementation(() => { throw new Error("release unavailable"); });
    record.mockReturnValueOnce({ exists: () => false, release });
  }
  vi.mocked(runCliAccount).mockImplementationOnce(async (_args, _options, run) =>
    run!({ accountId: randomUUID(), mirrorRecord: record, editor: async () => { throw new Error("revoked"); } } as unknown as VerifiedCliAccount));
  expect(await runCloudCopy(["connect", "--cloud", randomUUID(), "--preview", "zd-1234abcd/12345678abcd",
    "--to-cloud", randomUUID(), "--file", "a", "--file", "b", "--once"], { out: vi.fn() })).toBe(1);
  for (const release of releases) expect(release).toHaveBeenCalledOnce();
});

function sharedCopyFixture(onSocket: (socket: import("node:events").EventEmitter & { frames: Record<string, unknown>[] }) => void) {
  const accountId = randomUUID(), org = randomUUID(), a = randomUUID(), b = randomUUID();
  const base = "https://dev-api.zeros.build/p/zd-1234abcd/12345678abcd";
  const connects: Array<{ id: string; instance?: string; notExpiringBefore?: number }> = [];
  const account: VerifiedCliAccount = {
    base, accountId, expiresAt: Date.now() + 600_000, serverNow: () => Date.now(),
    post: async () => { throw new Error("Unexpected passive device connection"); },
    mirrorRecord: () => ({ read: () => undefined, exists: () => false, write: () => {}, release: () => {} }),
    async editor(id, connect, _signal, rollover) {
      if (!connect) return { workspace: { id, creatorUserId: accountId, organizationId: org, repository: "test/test", state: "running", archivedAt: null } };
      connects.push({ id, ...rollover && { instance: rollover.instance }, ...rollover?.notExpiringBefore && { notExpiringBefore: rollover.notExpiringBefore } });
      return { url: base.replace("https:", "wss:") + "/v2/cloud/workspaces/" + id + "/bridge",
        protocols: ["zeros.cloud.v2", "ticket.zw2c_" + "A".repeat(43)], expiresAt: new Date(Date.now() + 60_000).toISOString() };
    },
  };
  vi.mocked(runCliAccount).mockImplementation(async (_args, _options, run) => run!(account));
  const sockets: Array<import("node:events").EventEmitter & { frames: Record<string, unknown>[]; protocols: string[] }> = [];
  const openEditor = (_url: string, protocols: string[]) => {
    const socket = Object.assign(new EventEmitter(), { frames: [] as Record<string, unknown>[], protocols,
      terminate() { socket.emit("close", 1006, Buffer.alloc(0)); },
      send(raw: string) {
        const frame = JSON.parse(raw);
        socket.frames.push(frame);
        if (frame.type === "WORKSPACE_REQUEST") socket.emit("message", JSON.stringify({ type: "WORKSPACE_RESPONSE", requestId: frame.id,
          result: { kind: "text", exactUtf8: true, path: frame.params.path, content: "same", bytes: 4 } }), false);
      } });
    sockets.push(socket);
    queueMicrotask(() => { socket.emit("message", JSON.stringify({ type: "ENGINE_READY", protocolVersion: 1 }), false); onSocket(socket); });
    return socket;
  };
  const args = ["connect", "--cloud", a, "--preview", "zd-1234abcd/12345678abcd", "--to-cloud", b, "--file", "readme.txt"];
  return { args, connects, sockets, openEditor };
}

it("renews a shared workspace's editor sockets in place, without an interruption", async () => {
  const tokenEnd = Date.now() + 300_000;
  const { args, connects, sockets, openEditor } = sharedCopyFixture(socket => {
    socket.emit("message", JSON.stringify({ type: "CLOUD_CONNECTION_AUTH", expiresAt: tokenEnd, refreshAt: Date.now() + 20, retryUntil: tokenEnd - 30_000 }), false);
  });
  const stop = new AbortController(), lines: string[] = [];
  const renewals = () => sockets.flatMap(socket => socket.frames.filter(frame => frame.type === "CLOUD_CONNECTION_RENEW"));
  const code = await runCloudCopy(args, { out: line => lines.push(line), openEditor: openEditor as never, signal: stop.signal,
    wait: async () => {
      await vi.waitFor(() => expect(renewals()).toHaveLength(2));
      for (const socket of sockets) {
        const renew = socket.frames.find(frame => frame.type === "CLOUD_CONNECTION_RENEW")!;
        expect(Object.keys(renew).sort()).toEqual(["id", "ticket", "type"]);
        socket.emit("message", JSON.stringify({ type: "CLOUD_CONNECTION_RENEWED", requestId: renew.id,
          expiresAt: tokenEnd + 300_000, refreshAt: tokenEnd + 200_000, retryUntil: tokenEnd + 270_000 }), false);
      }
      stop.abort();
    } });
  expect(code).toBe(0);
  expect(sockets).toHaveLength(2);
  expect(sockets.every(socket => socket.protocols.includes("zeros.cloud.v2.client-token-rollover-v1"))).toBe(true);
  const [first, second, ...renewed] = connects;
  expect(first!.instance).not.toBe(second!.instance);
  expect(renewed).toEqual(expect.arrayContaining([{ id: first!.id, instance: first!.instance, notExpiringBefore: tokenEnd + 1_000 },
    { id: second!.id, instance: second!.instance, notExpiringBefore: tokenEnd + 1_000 }]));
  expect(lines.filter(line => /interrupted|resumed/.test(line))).toEqual([]);
});

it.each(["lasted", "brief"] as const)("reconnects quietly only when the relay ends a lasting editor socket at its token's end (%s)", async kind => {
  const { args, connects, sockets, openEditor } = sharedCopyFixture(() => {});
  const stop = new AbortController(), lines: string[] = [], waits: number[] = [];
  let clock = Date.now();
  const code = await runCloudCopy(args, { out: line => lines.push(line), openEditor: openEditor as never, signal: stop.signal,
    now: () => clock,
    wait: async ms => {
      waits.push(ms);
      if (kind === "lasted") clock += ms;
      if (waits.length === 1) for (const socket of sockets) socket.emit("close", 1013, Buffer.from("token_expired"));
      if (waits.length === 3) stop.abort();
    } });
  expect(code).toBe(0);
  expect(waits).toEqual([30_000, 1_000, 30_000]);
  expect(connects).toHaveLength(4);
  expect(lines.filter(line => /interrupted|resumed/.test(line))).toEqual(kind === "lasted" ? []
    : ["Cloud file sync interrupted. Retrying.", "Cloud file sync resumed."]);
});

it("waits out a 503 from Zeros as its Retry-After says, at most five minutes, and carries on", async () => {
  const { CliRequestRefused } = await vi.importActual<typeof import("../../apps/desktop/src/cli-account")>("../../apps/desktop/src/cli-account");
  const { args, sockets, openEditor } = sharedCopyFixture(() => {});
  const account = vi.mocked(runCliAccount).getMockImplementation()!;
  let refusals = 0;
  vi.mocked(runCliAccount).mockImplementation(async (a, o, run) => account(a, o, async verified => run!({ ...verified,
    async editor(...input) {
      if (refusals < 2) throw new CliRequestRefused(503, "authentication_temporarily_unavailable", ++refusals === 1 ? 90_000 : 300_000);
      return verified.editor(...input);
    } })));
  const stop = new AbortController(), lines: string[] = [], waits: number[] = [];
  const code = await runCloudCopy(args, { out: line => lines.push(line), openEditor: openEditor as never, signal: stop.signal,
    wait: async ms => { waits.push(ms); if (ms === 30_000) stop.abort(); } });
  expect(code).toBe(0);
  expect(waits).toEqual([90_000, 300_000, 30_000]);
  expect(sockets).toHaveLength(2);
  expect(lines).toEqual(["Cloud file sync interrupted. Retrying.", "Cloud file synchronized. Watching for changes until Ctrl+C.", "Cloud file sync stopped."]);
});
