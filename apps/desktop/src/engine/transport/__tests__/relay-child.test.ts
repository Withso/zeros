import { fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { RelayChildLink } from "../relay-child";
import { localFrames, sendLocal, sendPacket, records } from "../relay-link";
import { randomToken } from "@zeros/protocol/relay/credentials";

test.each([false, true])("a private child channel admits only authenticated relay links and drains them on disconnect (many %s)", async (many) => {
  const token = randomToken(32);
  const roomId = randomToken(16);
  const child = fork(join(__dirname, "relay-child-fixture.ts"), [], {
    execArgv: ["--import", "tsx"], serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exit = once(child, "exit");
  const link = new RelayChildLink(child);
  try {
    const ready = once(child, "message");
    child.send({ token, roomId });
    expect((await ready)[0]).toBe("listening");
    const control = (secret: string) => link.open("relay-control.sock", s =>
      sendLocal(s, { kind: "connect", token: secret, roomId, epoch: 1, ...(many ? { features: ["many"] } : {}) }));
    const bad = control(randomToken(32));
    await once(bad, "close");
    expect(bad.readableLength).toBe(0);
    const channel = control(token);
    const response = await new Promise<unknown>(resolve => localFrames(channel, resolve));
    expect(response).toMatchObject({ kind: "connected" });
    const stream = randomBytes(8);
    const info = { stream: stream.toString("base64url"), generation: 1 };
    const packet = Buffer.alloc(65559, 42);
    packet[0] = 4;
    stream.copy(packet, 4);
    packet.writeUInt32BE(1, 12);
    const data = link.open("relay.sock", s => {
      sendLocal(s, { ...info, token: (response as { token: string }).token, passId: randomToken(16), kind: "attach", scope: "session" });
      sendPacket(s, info, packet);
    });
    const echoed = await new Promise<Buffer>(resolve => data.on("data", records(data, resolve)));
    expect(echoed.equals(packet)).toBe(true);
    // One control link, 32 admitted sessions, 16 handshakes and a pairing must fit in the same child.
    for (let generation = 2; generation <= (many ? 49 : 9); generation++) {
      const route = { stream: randomBytes(8).toString("base64url"), generation };
      const next = Buffer.from(packet);
      Buffer.from(route.stream, "base64url").copy(next, 4);
      next.writeUInt32BE(generation, 12);
      const extra = link.open("relay.sock", socket => {
        sendLocal(socket, { ...route, token: (response as { token: string }).token, passId: randomToken(16), kind: "attach", scope: "session" });
        sendPacket(socket, route, next);
      });
      const answer = await new Promise<Buffer>(resolve => extra.on("data", records(extra, resolve)));
      expect(answer.equals(next)).toBe(true);
    }
    const ended = once(data, "close");
    channel.destroy();
    await ended;
    child.disconnect();
    expect(await exit).toEqual([0, null]);
  } finally {
    link.close();
    if (child.exitCode === null) child.kill();
  }
}, 15_000);
