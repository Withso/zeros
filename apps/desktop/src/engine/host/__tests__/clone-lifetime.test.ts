import type { ChildProcess, SpawnOptions } from "node:child_process";
import { randomUUID, type KeyObject } from "node:crypto";
import { EventEmitter } from "node:events";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import type { RemotePrincipal } from "@zeros/protocol/remote-host";
import { RemoteFrameDecoder, type ControllerSessionHost } from "../../transport/remote-host";
import { generateDeviceKey } from "../device-keys";
import { hostServeSteps, serveHost } from "../serve";
import { cleanUpHostProcesses, remoteRequest, tempDir } from "./host-process-fixtures";
import { madeProfileRoot, profileRoot } from "./profile-fixtures";

const program = vi.hoisted(() => ({ mode: "", child: undefined as ChildProcess | undefined }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn(file: string, args: string[], options: SpawnOptions) {
    if (!args.includes("clone")) return actual.spawn(file, args, options);
    const script = program.mode === "flood" ? "process.stderr.write('x'.repeat(2000000),()=>process.exit(1))"
      : program.mode === "crash" ? "process.exit(23)" : "setTimeout(()=>process.exit(1),20000)";
    return program.child = actual.spawn(program.mode === "missing" ? join(options.cwd as string, "absent") : process.execPath,
      ["-e", script], options);
  } };
});

afterEach(async () => {
  if (program.child?.pid && program.child.exitCode === null && !program.child.signalCode) program.child.kill("SIGKILL");
  program.child = undefined;
  await cleanUpHostProcesses();
});

function device(host: ControllerSessionHost, principal: RemotePrincipal) {
  const replies = new Map<string, (value: unknown) => void>();
  const decoder = new RemoteFrameDecoder();
  const write = (data: Buffer) => {
    for (const frame of decoder.push(data) as { id: string; result: unknown }[]) replies.get(frame.id)?.(frame.result);
  };
  const events = new EventEmitter();
  const socket = Object.assign(events, {
    destroyed: false, writableLength: 0, writableEnded: false, write, writeControl: write,
    destroy() { this.destroyed = true; events.emit("close"); }, end() { this.destroy(); },
  });
  const send = host.admitted(socket, principal, () => { throw Error("Unexpected end"); });
  const call = async (type: string, body: object) => new Promise(resolve => {
    const id = randomUUID();
    replies.set(id, resolve);
    send({ type, id, ...body });
  });
  const read = (operation: string, params = {}) => call("read", { request: { principal, operation, params } });
  return { read, call, socket, principal };
}

it.each(["missing", "crash", "flood", "hang", "pipe"])("keeps both admitted devices reading after a clone child failure: %s", async mode => {
  program.mode = mode;
  const dir = tempDir("clone-life-"), root = profileRoot(join(dir, "profile"));
  const source = pathToFileURL(madeProfileRoot(join(dir, "source.git"))).href, folder = madeProfileRoot(join(dir, "clones"));
  let key: KeyObject | null = null;
  let host!: ControllerSessionHost;
  const running = await serveHost(hostServeSteps({ root, deviceAdmission: () => ({
    store: { kind: "protected", load: () => key, create: made => key = made! },
    relay: () => ({ localOptional: true, listen: async listener => { host = listener; }, stop: async () => {}, offer: async () => null }),
  }) }));
  const { controllers, repositories } = running.services;
  try {
    repositories.preparations.setFolder(folder);
    const connect = async () => {
      const grant = controllers.register({ displayName: "Device", deviceKey: generateDeviceKey().signer.publicKey,
        repositories: {}, preparation: { sources: [source], capabilities: ["read", "create-workspace"] } });
      const peer = device(host, { ...running.profile.identity, controllerId: grant.controllerId, grantEpoch: grant.epoch });
      expect(await peer.read("session.capabilities", { announce: ["repository-preparation"] })).toMatchObject({ ok: true });
      return peer;
    };
    const a = await connect(), b = await connect();
    const request = remoteRequest(a.principal, "repository.prepare", { kind: "host", hostId: host.hostId }, { source });
    const pending = a.call("operate", request);
    await vi.waitFor(() => expect(program.child).toBeDefined(), { timeout: 6000 });
    expect(await b.read("workspace.list")).toMatchObject({ ok: true });
    if (mode === "pipe") program.child!.stderr!.emit("error", new Error("pipe failed"));
    if (mode === "hang") expect(repositories.preparations.cancel(a.principal.controllerId, request.request.operationId)).toBe(true);
    expect(await pending).toMatchObject({ ok: false });
    for (const peer of [a, b]) {
      expect(peer.socket.destroyed).toBe(false);
      expect(await peer.read("workspace.list")).toMatchObject({ ok: true });
      peer.socket.destroy();
    }
    expect(readdirSync(folder)).toEqual([]);
  } finally { await running.stop(); }
}, 45_000);
