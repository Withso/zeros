// Shared fixtures for the remote host transport tests: an engine port the test
// drives by hand, a real Unix-socket controller client, and a harness that
// builds the host's real stores over a temporary host.db.

import { HostRewinds } from "../../host/rewinds";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import "./pipe-on-windows";
import * as os from "node:os";
import * as path from "node:path";
import type { Duplex } from "node:stream";
import type Database from "better-sqlite3";
import {
  admitRemoteHello,
  canonicalRemoteOperationInput,
  type RemoteDestination,
  type RemoteEventCursor,
  type RemoteGrant,
  type RemotePrincipal,
} from "@zeros/protocol/remote-host";
import {
  HostAdapter,
  type HostAgentEvent, type HostAnswerResponse, type HostChatView, type HostEnginePort, type RemoteHostEvent,
} from "../../host/adapter";
import { HostAutomationChoices } from "../../host/automation";
import { HostHandouts } from "../../host/handouts";
import { HostSentWork } from "../../host/sent-work";
import { HostHandovers } from "../../host/handovers";
import { SqlitePromptStore, SqliteTranscriptSenders } from "../../host/prompt-store";
import { HostTranscript } from "../../host/transcript";
import { HostAttachments } from "../../host/attachments";
import { HostWorkspaceBindings } from "../../host/bindings";
import { controllerAuthority, HostControllers } from "../../host/controllers";
import { openHostStateDb } from "../../host/host-db";
import { HostReceiptLedger } from "../../host/receipt-ledger";
import { generateDeviceKey } from "../../host/device-keys";
import { HostPairings } from "../../host/pairing";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { encodeRemoteFrame, RemoteFrameDecoder, RemoteHostTransport } from "../remote-host";

export const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
export const HOST = uuid(1);
export const PROFILE = uuid(2);
export const START = 1_800_000_000_000;
export const sha256 = (input: string) => createHash("sha256").update(input).digest("hex");

/** An engine whose agent the test drives: turns start and wait, and the test emits their activity. */
export class ScriptedPort implements HostEnginePort {
  terminalIsolation: HostEnginePort["terminalIsolation"];
  useGithub?: HostEnginePort["useGithub"];
  terminal?: NonNullable<HostEnginePort["terminal"]>;
  emit: (event: HostAgentEvent) => void = () => undefined;
  workspaces = new Map<string, { repositoryId: string }>();
  chats = new Map<string, HostChatView & { native: string }>();
  retired = new Set<string>();
  turns = new Map<string, { chatId: string; running: boolean }>();
  /** Provider requests still open, by provider request id. */
  open = new Map<string, { turnId: string; kind: "permission" | "question" }>();
  answers: Array<{ providerRequestId: string; response: HostAnswerResponse }> = [];
  forgetSession = () => true;
  cancels: string[] = [];
  starts = 0;
  /** What a turn's agent calls to hand work to another computer. */
  handing?: Parameters<NonNullable<HostEnginePort["offerHanding"]>>[0];
  offerHanding(handing: NonNullable<ScriptedPort["handing"]>) { this.handing = handing; }
  private allocated = 0;
  private requests = 0;

  allocateNativeWorkspaceId() {
    this.allocated += 1;
    return `ws_${(0xabc000 + this.allocated).toString(16)}-task-${this.allocated}`;
  }
  async createWorkspace(input: { nativeWorkspaceId: string; repositoryId: string }) {
    if (this.holdCreate) {
      this.createHeld?.();
      await this.holdCreate;
    }
    this.workspaces.set(input.nativeWorkspaceId, { repositoryId: input.repositoryId });
    return { nativeWorkspaceId: input.nativeWorkspaceId };
  }
  async workspaceCreation(reservation: { nativeWorkspaceId: string }) {
    return this.workspaces.has(reservation.nativeWorkspaceId) ? "complete" as const : "absent" as const;
  }
  repositoryApproved(repositoryId: string) {
    return !this.retired.has(repositoryId);
  }
  async getWorkspace(native: string) {
    if (this.holdGet) {
      this.getHeld?.();
      await this.holdGet;
    }
    return this.workspaces.has(native) ? { branch: "task", title: null, status: "ready" } : null;
  }
  async chatWorkspace(chatId: string) {
    return this.chats.get(chatId)?.native ?? null;
  }
  async listChats(native: string) {
    return [...this.chats.values()].filter(chat => chat.native === native)
      .map(({ chatId, title, agentId, updatedAt }) => ({ chatId, title, agentId, updatedAt }));
  }
  async upsertChatIfOwnedOrAbsent(native: string, chat: { chatId: string; title?: string }) {
    const existing = this.chats.get(chat.chatId);
    if (existing && existing.native !== native) return { status: "foreign" as const };
    const row = { chatId: chat.chatId, title: chat.title ?? null, agentId: "fixture", updatedAt: START, native };
    this.chats.set(chat.chatId, row);
    return { status: "saved" as const, chat: { chatId: row.chatId, title: row.title, agentId: row.agentId, updatedAt: row.updatedAt } };
  }
  chatProvider(chatId: string) { return this.chats.get(chatId)?.agentId ?? null; }
  async startTurn(input: { chatId: string; turnId: string; authorize: () => boolean; dispatch?: () => boolean }) {
    this.starts += 1;
    if (this.holdStart) await this.holdStart;
    if (!input.authorize() || input.dispatch?.() === false) return false;
    this.turns.set(input.turnId, { chatId: input.chatId, running: true });
    return true;
  }
  async cancelTurn(input: { turnId: string }) {
    this.cancels.push(input.turnId);
    const turn = this.turns.get(input.turnId);
    if (!turn?.running) return { cancelled: false };
    this.finish(input.turnId, "cancelled");
    return { cancelled: true };
  }
  async answer(input: { providerRequestId: string; kind: "permission" | "question"; response: HostAnswerResponse }) {
    const open = this.open.get(input.providerRequestId);
    if (!open || open.kind !== input.kind) return false;
    this.open.delete(input.providerRequestId);
    this.answers.push({ providerRequestId: input.providerRequestId, response: input.response });
    return true;
  }

  /** A create or a turn start waits for these while set, for tests of lost acknowledgements. */
  holdCreate: Promise<void> | null = null;
  holdStart: Promise<void> | null = null;
  /** A workspace read waits for this while set. */
  holdGet: Promise<void> | null = null;
  private createHeld: (() => void) | null = null;
  private getHeld: (() => void) | null = null;

  /** Holds creates until released; `entered` settles once a create is waiting on the hold. */
  holdCreates(): { entered: Promise<void>; release(): void } {
    const hold = this.gate();
    this.holdCreate = hold.wait;
    this.createHeld = hold.enter;
    return { entered: hold.entered, release: () => {
      this.holdCreate = null;
      this.createHeld = null;
      hold.open();
    } };
  }

  /** Holds workspace reads until released; `entered` settles once one is waiting on the hold. */
  holdGets(): { entered: Promise<void>; release(): void } {
    const hold = this.gate();
    this.holdGet = hold.wait;
    this.getHeld = hold.enter;
    return { entered: hold.entered, release: () => {
      this.holdGet = null;
      this.getHeld = null;
      hold.open();
    } };
  }

  private gate() {
    let enter!: () => void;
    let open!: () => void;
    const entered = new Promise<void>(resolve => (enter = resolve));
    const wait = new Promise<void>(resolve => (open = resolve));
    return { entered, enter, wait, open };
  }
  async diff(native: string) {
    return this.workspaces.has(native) ? { files: [], patch: "", truncated: false } : null;
  }
  async writeFixtureFile(input: { nativeWorkspaceId: string; authorize: () => boolean; settle?: (outcome: "written" | "refused") => void }) {
    const outcome = this.workspaces.has(input.nativeWorkspaceId) && input.authorize() ? "written" as const : "refused" as const;
    input.settle?.(outcome);
    return outcome;
  }
  declineFixtureEdit() {}
  /** Permissions the host never offered for want of a capability. */
  capabilityRefusals: string[] = [];
  refuseForCapability(providerRequestId: string) {
    this.open.delete(providerRequestId);
    this.capabilityRefusals.push(providerRequestId);
  }

  text(turnId: string, text: string) {
    this.emit({ kind: "text", turnId, text });
  }
  permission(turnId: string, title = "Edit README.md", deadline?: number) {
    const providerRequestId = `provider-${++this.requests}`;
    this.open.set(providerRequestId, { turnId, kind: "permission" });
    this.emit({ kind: "permission", turnId, providerRequestId, title, ...(deadline === undefined ? {} : { deadline }) });
    return providerRequestId;
  }
  /** A permission that declares it needs Edit, as the fixture's edit script raises. */
  editPermission(turnId: string, title = "Edit README.md") {
    const providerRequestId = `provider-${++this.requests}`;
    this.open.set(providerRequestId, { turnId, kind: "permission" });
    this.emit({ kind: "permission", turnId, providerRequestId, title, needs: "edit" });
    return providerRequestId;
  }
  finish(turnId: string, stopReason: "end_turn" | "cancelled" = "end_turn") {
    const turn = this.turns.get(turnId);
    if (turn) turn.running = false;
    for (const [id, open] of this.open) if (open.turnId === turnId) this.open.delete(id);
    this.emit({ kind: "done", turnId, stopReason });
  }
}

export type Frame = { type: string; id?: string; [key: string]: unknown };
export type EventFrame = { type: "event"; cursor: RemoteEventCursor; event: RemoteHostEvent };

/** A controller on the real Unix socket (or another byte stream to it). Records every byte the host wrote. */
export class Client {
  readonly frames: Frame[] = [];
  bytes = 0;
  closed = false;
  readonly done: Promise<void>;
  private readonly decoder = new RemoteFrameDecoder();
  private waiters: Array<() => void> = [];
  private ids = 0;

  private constructor(readonly socket: Duplex) {
    this.done = new Promise(resolve => socket.on("close", () => {
      this.closed = true;
      this.wake();
      resolve();
    }));
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      this.bytes += chunk.length;
      for (const frame of this.decoder.push(chunk)) this.frames.push(frame as Frame);
      this.wake();
    });
  }

  /** A controller over any byte stream to the host, such as an SSH carrier's. */
  static over(stream: Duplex): Client {
    return new Client(stream);
  }

  static connect(socketPath: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      socket.once("connect", () => resolve(new Client(socket)));
      socket.once("error", reject);
    });
  }

  send(value: unknown) {
    this.socket.write(encodeRemoteFrame(value));
  }

  raw(bytes: Buffer) {
    this.socket.write(bytes);
  }

  close() {
    this.socket.destroy();
    return this.done;
  }

  events(): EventFrame[] {
    return this.frames.filter(frame => frame.type === "event") as unknown as EventFrame[];
  }

  async waitFor<T extends Frame>(match: (frame: Frame) => boolean, timeoutMs = process.platform === "win32" ? 20_000 : 2_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.frames.find(match);
      if (found) return found as T;
      if (this.closed) throw new Error("The host closed the connection.");
      if (Date.now() > deadline) throw new Error("Timed out waiting for a frame.");
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.max(1, deadline - Date.now()));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** Sends one request frame and waits for its result. */
  async call(type: string, body: Record<string, unknown>, timeoutMs?: number): Promise<{ ok: boolean; reason?: string; result?: unknown; replayed?: true }> {
    const id = `r${++this.ids}`;
    this.send({ type, id, ...body });
    const frame = await this.waitFor(candidate => candidate.type === "result" && candidate.id === id, timeoutMs);
    return frame.result as { ok: boolean; reason?: string; result?: unknown };
  }

  private wake() {
    for (const waiter of this.waiters.splice(0)) waiter();
  }
}

export interface Harness {
  dir: string;
  runtimeDir: string;
  db: Database.Database;
  bootId: string;
  clock: { now: number };
  port: ScriptedPort;
  controllers: HostControllers;
  bindings: HostWorkspaceBindings;
  adapter: HostAdapter;
  transport: RemoteHostTransport;
  socketPath: string;
  /** Device-key admission only. */
  pairings: HostPairings | null;
  hostSigner: RemoteDeviceSigner | null;
  handouts?: HostHandouts;
}

/** The host's real stores over a host.db in `dir`; a second call on the same dir is a restart. */
export async function startHarness(
  dir: string,
  options: {
    directory?: (deps: import("../../host/host-directory").HostDirectoryDeps) => Promise<import("../../host/host-directory").HostDirectory>;
    access?: import("../../host/workspace-access").HostAccessDirectory;
    sharedTurns?: boolean;
    /** Where the files that come with a message lie. */
    files?: Pick<import("../../host/checkout-attachments").HostCheckoutAttachments, "receive" | "full" | "discard" | "read" | "remove">;
    /** GitHub for programs on a person's own computer. */
    github?: (deps: { db: Database.Database; signer: RemoteDeviceSigner; hostId: string; profileId: string; controllers: HostControllers }, directory: import("../../host/host-directory").HostDirectory) => Pick<ConstructorParameters<typeof HostAdapter>[0], "github" | "standing">;
    accessFrames?: ConstructorParameters<typeof RemoteHostTransport>[0]["directory"];
    clock?: { now: number }; port?: ScriptedPort; replayLimit?: number; handshakeTimeoutMs?: number; closeFlushMs?: number;
    snapshotLimits?: { maxBytes: number; chatsPerWorkspace: number; transcriptEntries: number };
    /** Admit with the v2 device-key handshake instead of fixture credentials. */
    device?: {
      signer?: RemoteDeviceSigner; pairingTtlMs?: number;
      relay?: (db: Database.Database, controllers: HostControllers) => import("../remote-host").ControllerListener;
    };
    /** Another host than HOST, for a controller paired with several. */
    hostId?: string;
    /** `RemoteHostTransportDeps.sessionCapabilities`: null stands in for a host from before negotiation. */
    sessionCapabilities?: readonly import("@zeros/protocol/remote-agents").RemoteSessionCapability[] | null;
  } = {},
): Promise<Harness> {
  const clock = options.clock ?? { now: START };
  const now = () => clock.now;
  const hostId = options.hostId ?? HOST;
  const runtimeDir = path.join(dir, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const bootId = randomUUID();
  const db = openHostStateDb(path.join(dir, "host.db"), { bootId, now });
  const port = options.port ?? new ScriptedPort();
  let directory: import("../../host/host-directory").HostDirectory | null | undefined = null;
  const controllers = new HostControllers(db, { hostId, profileId: PROFILE }, { now, directory: () => directory ?? null });
  const hostSigner = options.device ? options.device.signer ?? generateDeviceKey().signer : null;
  directory = hostSigner && await options.directory?.({ db, identity: { hostId, profileId: PROFILE }, devices: controllers, signer: hostSigner });
  const bindings = new HostWorkspaceBindings(db, now, value => directory?.reserved(value));
  const pairings = hostSigner
    ? new HostPairings({ controllers, hostKey: hostSigner.publicKey, now, monotonic: now, ...(options.device?.pairingTtlMs ? { ttlMs: options.device.pairingTtlMs } : {}) })
    : null;
  const sink: { transport?: RemoteHostTransport } = {}, handouts = options.sharedTurns ? new HostHandouts(now) : undefined, sentWork = options.sharedTurns ? new HostSentWork(db) : undefined;
  const adapter = new HostAdapter({
    hostId, profileId: PROFILE, ledger: new HostReceiptLedger(db, bootId), bindings, port,
    grant: controllerId => controllers.grant(controllerId),
    publish: (scope, event, routing) => sink.transport?.publish(scope, event, routing),
    streamView: (scope, workspaceId, chatId, count) => sink.transport?.streamView(scope, workspaceId, chatId, count) ?? "standard",
    showsQuestions: may => sink.transport?.showsQuestions(may) ?? null,
    now,
    transcript: new HostTranscript(db, now, options.sharedTurns ? new SqliteTranscriptSenders(db) : undefined), rewinds: options.sharedTurns ? new HostRewinds(db, new SqliteTranscriptSenders(db), now) : undefined,
    promptStore: options.sharedTurns ? new SqlitePromptStore(db) : undefined, handovers: options.sharedTurns ? new HostHandovers(db) : undefined, automation: options.sharedTurns ? new HostAutomationChoices(db) : undefined, handouts, sentWork,
    access: directory ?? options.access,
    attachments: options.files && new HostAttachments(db, options.files as import("../../host/checkout-attachments").HostCheckoutAttachments, bindings, now),
    ...(directory && options.github?.({ db, signer: hostSigner!, hostId, profileId: PROFILE, controllers }, directory)),
    ...(options.snapshotLimits ? { snapshotLimits: options.snapshotLimits } : {}),
  });
  port.emit = event => adapter.onAgentEvent(event);
  if (directory) directory.onChange = () => void adapter.endTurnsWithoutAccess();
  adapter.recoverPrompts();
  const transport = sink.transport = new RemoteHostTransport({
    hostId, profileId: PROFILE, bootId, runtimeDir,
    authority: controllerAuthority(controllers), adapter, directory: options.accessFrames ?? directory ?? undefined,
    repositoryApproved: repositoryId => port.repositoryApproved(repositoryId),
    binding: workspaceId => bindings.get(workspaceId),
    now,
    ...(options.replayLimit === undefined ? {} : { replayLimit: options.replayLimit }),
    ...(options.handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs: options.handshakeTimeoutMs }),
    ...(options.closeFlushMs === undefined ? {} : { closeFlushMs: options.closeFlushMs }),
    ...(options.sessionCapabilities === undefined ? {} : { sessionCapabilities: options.sessionCapabilities }),
    ...(hostSigner && pairings ? { admission: { kind: "device" as const, signer: hostSigner, pairings, relay: options.device?.relay?.(db, controllers) } } : {}),
  });
  await transport.start();
  return {
    dir, runtimeDir, db, bootId, clock, port, controllers, bindings, adapter, transport, socketPath: transport.socketPath!,
    pairings, hostSigner, handouts,
  };
}

export function tempDir(prefix = "zrh-"): string {
  // Short, so the socket path stays inside the Unix socket length limit.
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export const helloFrame = (controllerId: string, credential: string, change: Record<string, unknown> = {}) => ({
  type: "hello",
  hello: { protocol: "zeros.remote", versions: [1], hostId: HOST, profileId: PROFILE },
  controllerId,
  credential,
  ...change,
});

/** Connects and authenticates; the welcome is admitted exactly as a controller would. */
export async function admitted(h: Harness, controllerId: string, secret: string): Promise<{ client: Client; principal: RemotePrincipal }> {
  const client = await Client.connect(h.socketPath);
  client.send(helloFrame(controllerId, secret));
  const welcome = await client.waitFor(frame => frame.type === "welcome");
  const admission = admitRemoteHello(welcome.hello, { hostId: HOST, profileId: PROFILE }, [1]);
  if (!("version" in admission)) throw new Error(`welcome refused: ${admission.error}`);
  return { client, principal: welcome.principal as RemotePrincipal };
}

let operations = 1000;
export function operation(principal: RemotePrincipal, name: string, destination: RemoteDestination, params: unknown, operationId = uuid(operations++)) {
  const unsigned = { operationId, principal, destination, operation: name };
  return { request: { ...unsigned, payloadDigest: sha256(canonicalRemoteOperationInput(unsigned, params)) }, params };
}

export const repoDestination = (repositoryId: string): RemoteDestination => ({ kind: "repository", hostId: HOST, repositoryId });
export const workspaceDestination = (workspaceId: string): RemoteDestination => ({ kind: "workspace", hostId: HOST, workspaceId });

export const FULL: RemoteGrant["repositories"][string] = ["read", "create-workspace", "run-agent"];

/** Creates a workspace and a chat, then starts a turn; returns the ids a controller learns. */
export async function startTurn(client: Client, principal: RemotePrincipal, repositoryId: string) {
  const create = operation(principal, "workspace.create", repoDestination(repositoryId), {});
  const created = await client.call("operate", create);
  if (!created.ok) throw new Error(`create refused: ${created.reason}`);
  const workspaceId = (created.result as { workspaceId: string }).workspaceId;
  const chatId = randomUUID();
  const chat = await client.call("operate", operation(principal, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } }));
  if (!chat.ok) throw new Error(`chat refused: ${chat.reason}`);
  const prompt = operation(principal, "AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" });
  const started = await client.call("operate", prompt);
  if (!started.ok) throw new Error(`prompt refused: ${started.reason}`);
  return { workspaceId, chatId, turnId: (started.result as { turnId: string }).turnId, prompt };
}

export function answerRequest(principal: RemotePrincipal, prompt: Extract<RemoteHostEvent, { kind: "permission" }>, decision: "allow" | "deny" = "allow") {
  return {
    request: {
      principal,
      answer: {
        destination: { hostId: HOST, workspaceId: prompt.workspaceId },
        requestId: prompt.requestId, resolverEpoch: prompt.resolverEpoch, turnId: prompt.turnId, kind: "permission",
      },
      response: { decision },
    },
  };
}

/** Lets queued socket I/O settle. */
export const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
