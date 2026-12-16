import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { randomToken, relayContext, type RelayCertificate } from "@zeros/protocol/relay/credentials";
import { beginRelay } from "@zeros/protocol/relay/noise";
import { handshakeRecord, readHandshake } from "@zeros/protocol/relay/records";
import { ReassemblyBudget, RelayStream } from "@zeros/protocol/relay/stream";
import { Client, tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { encodeRemoteFrame } from "../../../src/engine/transport/remote-frames";
import { procSocketsOf } from "../../../src/engine/host/__tests__/proc-sockets";
import { mf, ticket } from "../../../../../apps/relay/test/harness";
import { open, signed } from "../../../../../apps/relay/test/client";
import { registerDevRoom, RelayConnector } from "../relay-connector";

it("leaves the engine offline while Electron relays encrypted traffic and keeps the direct controller socket alive after connector loss", async () => {
  const dir = tempDir("zr o-");
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const deadline = AbortSignal.timeout(20_000);
  const log = path.join(dir, "network.jsonl");
  fs.writeFileSync(log, "");
  const fixtures = path.resolve(__dirname, "../../../src/engine/host/__tests__/fixtures");
  const { headers, slot, pair, roomId } = await ticket();
  const runtimeDir = path.join(dir, "runtime");
  const abort = new AbortController();
  const token = randomToken(32);
  const options = {
    enabled: true, token, runtimeDir, roomId, slot, port: Number((await mf.ready).port),
    roomKey: signed(pair), signal: abort.signal,
  };
  const nodeArgs = ["--require", path.join(fixtures, "network-guard.cjs"), "--import", "tsx"];
  const guarded = process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64");
  const launcher = path.join(dir, "deny-network");
  if (guarded) execFileSync("cc", ["-o", launcher, path.join(fixtures, "deny-network.c")]);
  const child = fork(path.join(fixtures, "relay-probe.ts"), [], {
    execPath: guarded ? launcher : process.execPath,
    execArgv: guarded ? [process.execPath, ...nodeArgs] : nodeArgs,
    env: { ...process.env, ZEROS_TEST_NETWORK_LOG: log },
  });
  const exit = once(child, "exit");
  const timedOut = () => {
    abort.abort();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  deadline.addEventListener("abort", timedOut, { once: true });
  async function exchange(message: object | string) {
    const answer = once(child, "message", { signal: deadline });
    child.send(message);
    return Promise.race([answer.then(([data]) => data), exit.then(() => { throw new Error("probe ended early"); })]);
  }
  async function directAvailable() {
    const client = await Client.connect(path.join(runtimeDir, "remote", "controller.sock"));
    try {
      client.send({ type: "introduce", protocol: "zeros.remote", versions: [3], mode: "pair", nonce: randomToken(32) });
      expect((await client.waitFor(f => f.type === "challenge")).version).toBe(3);
    } finally {
      await client.close();
    }
  }
  try {
    expect(await exchange({ dir, roomId, token, roomKey: options.roomKey.publicKey })).toBe("ready");
    await directAvailable();
    await registerDevRoom(options, headers.Authorization.slice(7));
    const connector = await RelayConnector.connect(options);
    const { cert, pass } = await exchange("probe") as { cert: RelayCertificate; pass: unknown };
    const client = await open("/stream", pass);
    const { stream, generation } = await client.json();
    const id = { streamId: Buffer.from(stream, "base64url").readBigUInt64BE(), generation };
    const start = beginRelay(relayContext(cert), Buffer.from(cert.relayKey, "base64url"));
    client.binary(handshakeRecord(id, start.message));
    const noise = start.finish(readHandshake(id, new Uint8Array(await client.receive() as ArrayBuffer)));
    const controller = new RelayStream(id, noise, "controller", new ReassemblyBudget());
    const frame = encodeRemoteFrame({ proof: "round trip through two private sockets" });
    controller.queue("control", frame);
    client.binary(controller.next()!);
    const ciphertext = Buffer.from(await client.receive() as ArrayBuffer);
    expect(ciphertext.includes("round trip")).toBe(false);
    expect(Buffer.from(controller.receive(ciphertext)!)).toEqual(frame);
    const listeners = ["controller.sock", "relay-control.sock", "relay.sock"].map(s => path.join(runtimeDir, "remote", s));
    if (process.platform === "linux") {
      const sample = procSocketsOf(child.pid!);
      expect(sample.inet).toEqual([]);
      expect(sample.unixListening.filter(s => s.startsWith(dir))).toEqual(listeners);
    }
    abort.abort();
    await connector.ended;
    await expect.poll(() => exchange("detached")).toBe(true);
    await directAvailable();
    child.send("stop");
    expect((await exit)[0]).toBe(0);
    const events = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(events.every(e => e.kind === "unix-connect" || e.kind === "unix-listen")).toBe(true);
    expect(events.filter(e => e.kind === "unix-listen").map(e => e.path).sort()).toEqual(listeners);
  } finally {
    deadline.removeEventListener("abort", timedOut);
    timedOut();
    await exit;
  }
}, 25_000);
