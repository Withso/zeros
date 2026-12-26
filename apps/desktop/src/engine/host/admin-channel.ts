import { PersonalProjectChoiceSchema, type PersonalProjectView } from "./personal-projects";
import { RemoteGithubProjectSchema } from "@zeros/protocol/remote-github";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, type Stats, writeSync,
} from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { z } from "zod";
import { RemoteCapabilitySchema, RemotePreparationSchema, type RemoteGrant } from "@zeros/protocol/remote-host";
import { RemoteDeviceNameSchema, RemoteDeviceKeySchema } from "@zeros/protocol/remote-pairing";
import { encoded } from "@zeros/protocol/relay/credentials";
import {
  assertPrivateSocket, encodeRemoteFrame, preparePrivateSocket, RemoteFrameDecoder, removePrivateSocket,
  type ControllerSocketLocation,
} from "../transport/remote-host";
import type { AddingNow } from "./adding";
import type { HostAdmin, RelayOffer } from "./admin";
import { HostControllerError, type ListedController } from "./controllers";
import type { DesktopStanding } from "./desktop-attachment";
import { EnrollmentError, type Assigned, type EditableWorkspace, type EnrollmentView, type OwnedWorkspace } from "./enrollment";
import type { PairingView } from "./pairing";
import { assertHostProfilePathsSafe, hostProfileLayout } from "./profile";
import type { RepositoryState } from "./repositories";
import { HOST_UPDATING, HostUpdatingError } from "./update-gate";
import { assertWindowsStorage } from "./windows-profile";
import type { HostWorkspaceAdmin, WorkspaceRemovalOutcome } from "./workspace-removal";

/** What `zeros host status` reports about a running host. Paths and ids only: never a credential. */
export interface HostStatus {
  pid: number;
  bootId: string;
  hostId: string;
  profileId: string;
  profileRoot: string;
  startedAt: number;
  controllerSocket: string | null;
  adminSocket: string | null;
  services: Readonly<Record<string, boolean>>;
  controllers: { active: number; expired: number; revoked: number };
  repositories: { approved: number; retired: number };
  /** A new version of Zeros that its updater has not accepted yet. It lets no device in and says nothing about them. */
  updating?: true;
}

/** What a running host reports about itself, whichever command serves the profile. */
export function describeHost(input: {
  admin: Pick<HostAdmin, "listControllers" | "listRepositories">;
  profile: { bootId: string; identity: { hostId: string; profileId: string }; layout: { root: string } };
  startedAt: number;
  services: Readonly<Record<string, boolean>>;
  controllerSocket: string | null;
  adminSocket: string | null;
}): HostStatus {
  const { admin, profile } = input;
  const grants = admin.listControllers();
  const repositories = admin.listRepositories();
  const now = Date.now();
  const revoked = grants.filter(grant => grant.revokedAt !== undefined);
  const expired = grants.filter(grant => grant.revokedAt === undefined && grant.expiresAt !== undefined && grant.expiresAt <= now);
  return {
    pid: process.pid,
    bootId: profile.bootId,
    hostId: profile.identity.hostId,
    profileId: profile.identity.profileId,
    profileRoot: profile.layout.root,
    startedAt: input.startedAt,
    controllerSocket: input.controllerSocket,
    adminSocket: input.adminSocket,
    services: input.services,
    controllers: { active: grants.length - revoked.length - expired.length, expired: expired.length, revoked: revoked.length },
    repositories: { approved: repositories.filter(row => row.state === "approved").length, retired: repositories.filter(row => row.retired).length },
  };
}

export type HostAdminResult =
  | { ok: true; status: HostStatus }
  | { ok: true; stopping: true }
  | { ok: true; grants: ListedController[]; enrolled?: boolean; personal?: boolean }
  | { ok: true; projects: PersonalProjectView }
  | { ok: true; grant: RemoteGrant | null }
  | { ok: true; listening: true }
  | { ok: true; decision: ConsentDecision }
  | { ok: true; fullTerminal: boolean }
  | { ok: true; untrackedFiles: boolean }
  | { ok: true; pairings: PairingView[] }
  | { ok: true; approved: { controllerId: string; grant: RemoteGrant } }
  | { ok: true; refused: true }
  | { ok: true; standing: DesktopStanding }
  | { ok: true; repositories: Array<{ repositoryId: string; root: string; retired: boolean; state: RepositoryState }> }
  | { ok: true; suggestion?: string | null; repository: { repositoryId: string; root: string; retired: boolean } }
  | { ok: true; cloneKeySet: boolean }
  | { ok: true; preparation: { folder: string | null; usable: boolean } }
  | { ok: true; enrollment: EnrollmentView | null }
  | { ok: true; placed: true }
  | { ok: true; editable: EditableWorkspace[] }
  | { ok: true; owners: OwnedWorkspace[] }
  | { ok: true; assigned: Assigned }
  | { ok: true; workspaces: ReturnType<HostWorkspaceAdmin["list"]> }
  | { ok: true; retired: boolean }
  | { ok: true; removal: WorkspaceRemovalOutcome }
  | { ok: true; invitation: unknown }
  | { ok: true; offer: RelayOffer | null }
  | { ok: true; adding: AddingNow }
  | { ok: true; paired: { controllerId: string; grantEpoch: number } }
  | { ok: false; reason: HostAdminRefusal; message?: string };

export type HostAdminRefusal =
  | "unknown-controller" | "invalid-request" | "failed" | "updating"
  | "unknown-pairing" | "not-confirmed" | "expired" | "final" | "invalid-grant" | "outdated-controller"
  | "unknown-repository" | "repository-refused" | "preparation-refused" | "not-available" | "pairing-refused" | "enrollment-refused"
  | Exclude<DesktopStanding, "ready">;

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const TOKEN = /^[0-9a-f]{64}$/;
const NONCE = /^[0-9a-f]{32}$/;
const envelope = {
  type: z.literal("admin"),
  id: z.string().min(1).max(64),
  /** Sent as is on macOS and Linux, where only this user can open the socket. */
  token: z.string().regex(TOKEN).optional(),
  /** Prove the token without sending it, and ask for a proof in the reply: required on Windows. */
  nonce: z.string().regex(NONCE).optional(),
  mac: z.string().regex(TOKEN).optional(),
  profileRoot: z.string().min(1).max(4096),
};
const desktop = z.strictObject({ account: z.string().min(1).max(256), controllerId: uuid }).optional();
const expectedGrant = z.strictObject({ hostId: uuid, profileId: uuid, epoch: z.int().positive() }).optional();
const AdminRequestSchema = z.discriminatedUnion("op", [
  z.object({ ...envelope, op: z.literal("status") }).strict(),
  z.object({ ...envelope, op: z.literal("stop-if-idle"), bootId: uuid, byItself: z.literal(true).optional() }).strict(),
  z.object({ ...envelope, op: z.literal("stop") }).strict(),
  z.object({ ...envelope, desktop, op: z.literal("grants.list") }).strict(),
  z.strictObject({ ...envelope, op: z.literal("devices.projects"), controllerId: uuid, choice: PersonalProjectChoiceSchema.optional() }),
  z.object({ ...envelope, op: z.literal("grants.revoke"), controllerId: uuid }).strict(),
  z.strictObject({ ...envelope, op: z.literal("grants.watch"), hostId: uuid, profileId: uuid }),
  z.strictObject({ ...envelope, desktop, op: z.literal("grants.ask"), controllerId: uuid, epoch: z.int().positive(), consent: z.enum(["full-terminal", "untracked-files"]) }),
  z.strictObject({ ...envelope, op: z.literal("grants.answer"), questionId: uuid, decision: z.enum(["allow", "deny", "terminal"]) }),
  z.strictObject({ ...envelope, desktop, op: z.literal("grants.untracked-files"), controllerId: uuid, allowed: z.boolean(), expect: expectedGrant }),
  z.strictObject({ ...envelope, desktop, op: z.literal("grants.full-terminal"), controllerId: uuid, allowed: z.boolean(), expect: expectedGrant }),
  z.object({ ...envelope, op: z.literal("pairing.pending") }).strict(),
  z.object({
    ...envelope, op: z.literal("pairing.approve"), pairingId: uuid,
    repositories: z.record(z.string().min(1).max(256), z.array(RemoteCapabilitySchema).min(1).max(7)),
    preparation: RemotePreparationSchema.optional(),
    ownWorkspaces: z.literal(true).optional(),
    expiresAt: z.number().int().positive().safe().optional(),
  }).strict(),
  z.object({ ...envelope, op: z.literal("pairing.refuse"), pairingId: uuid }).strict(),
  z.object({ ...envelope, op: z.literal("desktop.standing"), account: z.string().min(1).max(256) }).strict(),
  z.object({
    ...envelope, op: z.literal("desktop.attach"), pairingId: uuid, controllerKey: RemoteDeviceKeySchema, account: z.string().min(1).max(256),
  }).strict(),
  z.object({ ...envelope, op: z.literal("repositories.list") }).strict(),
  z.object({ ...envelope, op: z.literal("repositories.approve"), github: RemoteGithubProjectSchema.optional(), repositoryId: z.string().min(1).max(256), root: z.string().min(1).max(4096) }).strict(),
  z.object({ ...envelope, op: z.literal("repositories.github"), repositoryId: z.string().min(1).max(256), project: RemoteGithubProjectSchema }).strict(),
  z.object({ ...envelope, op: z.literal("repositories.retire"), repositoryId: z.string().min(1).max(256) }).strict(),
  z.strictObject({ ...envelope, op: z.literal("clone-key"), file: z.string().min(1).max(4096).nullable().optional() }),
  z.object({ ...envelope, op: z.literal("preparation.show") }).strict(),
  z.object({ ...envelope, op: z.literal("preparation.folder"), folder: z.string().min(1).max(4096).nullable() }).strict(),
  z.object({ ...envelope, op: z.literal("preparation.allow"), controllerId: uuid, preparation: RemotePreparationSchema }).strict(),
  z.object({ ...envelope, op: z.literal("preparation.withdraw"), controllerId: uuid }).strict(),
  z.object({ ...envelope, op: z.literal("enrollment.show") }).strict(),
  z.object({ ...envelope, op: z.literal("enrollment.place"), repositoryId: z.string().min(1).max(256), projectId: uuid.nullable() }).strict(),
  z.object({ ...envelope, op: z.literal("enrollment.editable"), accountId: uuid }).strict(),
  z.object({ ...envelope, op: z.literal("enrollment.owners") }).strict(),
  z.object({ ...envelope, op: z.literal("enrollment.assign"), workspaceId: uuid, accountId: uuid }).strict(),
  z.object({ ...envelope, op: z.literal("workspaces.list") }).strict(),
  z.object({ ...envelope, op: z.literal("workspaces.retire"), workspaceId: uuid, generation: z.int().positive() }).strict(),
  z.object({
    ...envelope, op: z.literal("workspaces.remove"), workspaceId: uuid, generation: z.int().positive(),
    deleteBranch: z.boolean(), discardChanges: z.boolean(),
  }).strict(),
  z.object({ ...envelope, op: z.literal("relay.invite"), mode: z.enum(["pair", "reentry"]).optional() }).strict(),
  z.object({ ...envelope, op: z.literal("relay.listen") }).strict(),
  z.object({ ...envelope, op: z.literal("relay.review"), invitationId: encoded(16).optional() }).strict(),
  z.object({
    ...envelope, op: z.literal("relay.approve"), organizationMachine: uuid.optional(), pairingId: uuid, code: z.string().min(6).max(7),
    repositories: z.record(z.string().min(1).max(256), z.array(RemoteCapabilitySchema).min(1).max(7)),
    preparation: RemotePreparationSchema.optional(),
    ownWorkspaces: z.literal(true).optional(),
    expiresAt: z.number().int().positive().safe().optional(),
  }).strict(),
  z.object({ ...envelope, op: z.literal("relay.refuse"), invitationId: encoded(16) }).strict(),
]);
type AdminRequest = z.infer<typeof AdminRequestSchema>;

/** One admin request, as the CLI sends it: the envelope is added by {@link callHostAdmin}. */
export type HostAdminOp = AdminRequest extends infer R ? R extends unknown ? Omit<R, "type" | "id" | "token" | "nonce" | "mac" | "profileRoot"> : never : never;

const ADMIN_DIR = "admin";
const ADMIN_SOCKET = "admin.sock";
const ADMIN_TOKEN = "token";
const ADMIN_ENDPOINT = "endpoint";
const LABEL = "admin socket";
const IDLE_MS = 10_000;
const PIPE = /^\\\\\.\\pipe\\zeros-host-[0-9a-f]{32}$/;
const WindowsEndpoint = z.strictObject({ pipe: z.string().regex(PIPE), token: z.string().regex(TOKEN) });

// The request MAC covers JSON.stringify of the frame in its exact key order: the client signs the object it sends
// minus `mac`, and the host signs the frame as it arrived minus `mac`. Reordering keys on either side breaks it.
const requestMac = (token: string, body: string) =>
  createHmac("sha256", token).update("zeros.host-admin.v1/request\0" + body).digest("hex");
const replyProof = (token: string, nonce: string, id: string, result: string) =>
  createHmac("sha256", token).update(["zeros.host-admin.v1/reply", nonce, id, result].join("\0")).digest("hex");
const sameHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** How long the CLI waits for a removal: the host deletes the checkout before it answers. */
export const HOST_ADMIN_REMOVAL_TIMEOUT_MS = 10 * 60_000;

export class HostAdminChannelError extends Error {
  readonly code = "HOST_ADMIN_CHANNEL";
}

/** Where a profile's admin channel lives; the same for the host and the CLI. */
export function hostAdminPaths(runtimeDir: string): { dir: string; socketPath: string; tokenFile: string; endpointFile: string } {
  const dir = path.join(runtimeDir, ADMIN_DIR);
  return { dir, socketPath: path.join(dir, ADMIN_SOCKET), tokenFile: path.join(dir, ADMIN_TOKEN), endpointFile: path.join(dir, ADMIN_ENDPOINT) };
}

/** Published by rename after an fsync, so a reader sees no token or a whole one. */
function writeToken(file: string, token: string): void {
  const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeSync(fd, token);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** The admin folder, inside the profile's private runtime folder, and a pipe name for this run. */
function windowsPipe(dir: string): ControllerSocketLocation {
  if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir);
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new HostAdminChannelError("The host's admin folder is a link or not a folder.");
  return { dir, socketPath: `\\\\.\\pipe\\zeros-host-${randomBytes(16).toString("hex")}`, dirIdentity: { dev: stat.dev, ino: stat.ino } };
}

/**
 * The host administrator's channel to a running host: status and grants for
 * `zeros host` commands run from another process. On macOS and Linux it is a
 * second private Unix socket, separate from the controller socket, in an
 * owner-only directory of the profile's runtime folder. Every request carries
 * this run's token, which only the owner can read; a token from an earlier
 * run, a wrong token or a malformed frame closes the connection. No controller
 * frame reaches it.
 *
 * Windows has no such socket, so the channel is a named pipe with a random
 * name for each run, published with the token only in the profile's private
 * folder. Node creates the first instance exclusively, so no one else can own
 * that name while the host runs. The pipe's default access list still lets
 * other accounts open it read-only: they can send nothing, receive nothing and
 * are closed by the idle timeout. Requests there prove the token instead of
 * sending it, and each reply proves it back, so the CLI never trusts a pipe
 * someone else created after the host stopped.
 * Every request also names the profile it is meant for, and a request for
 * any other profile closes the connection, so a redirected path can never
 * make this host answer or revoke on another profile's behalf.
 */
export class HostAdminChannel {
  private server: Server | null = null;
  private location: ControllerSocketLocation | null = null;
  private token: Buffer | null = null;
  private readonly sockets = new Set<Socket>();
  /** Requests still being answered: stopping waits for them, so a removal finishes before the profile closes. */
  private readonly answering = new Set<Promise<void>>();

  constructor(private readonly deps: {
    /** `byItself`: nobody asked for this update, so it also waits for a device that is being added. */
    prepareUpdate?: (byItself: boolean) => boolean;
    /** Whether agents left something running that such an update waits for too. */
    leftRunning?: () => Promise<boolean>;
    /** The app exposes invitation actions only. Null means access has ended. */
    macProjects?: () => readonly string[] | null;
    profileRoot: string; runtimeDir: string;
    /** Null while Zeros is being updated: only status and stop are answered. */
    admin: HostAdmin | null; status: () => HostStatus; requestStop?: () => void; idleMs?: number;
  }) {}

  private get admin(): HostAdmin {
    if (!this.deps.admin) throw new HostUpdatingError();
    return this.deps.admin;
  }

  private get idleMs() {
    return this.deps.idleMs ?? IDLE_MS;
  }

  get socketPath(): string | null {
    return this.location?.socketPath ?? null;
  }

  async start(): Promise<void> {
    if (this.server || this.deps.macProjects?.() === null) return;
    const windows = process.platform === "win32";
    const { dir, tokenFile, endpointFile } = hostAdminPaths(this.deps.runtimeDir);
    const location = windows ? windowsPipe(dir) : preparePrivateSocket(this.deps.runtimeDir, ADMIN_DIR, ADMIN_SOCKET, LABEL);
    const token = randomBytes(32).toString("hex");
    if (!windows) writeToken(tokenFile, token);
    const server = createServer({ allowHalfOpen: false }, socket => this.accept(socket));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(location.socketPath, () => {
          server.off("error", reject);
          resolve();
        });
      });
      if (windows) {
        writeToken(endpointFile, JSON.stringify({ pipe: location.socketPath, token }));
        assertWindowsStorage(this.deps.profileRoot, [dir, endpointFile]);
      } else assertPrivateSocket(location, LABEL);
    } catch (error) {
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(windows ? endpointFile : tokenFile, { force: true });
      throw error;
    }
    this.server = server;
    this.location = location;
    this.token = Buffer.from(token, "utf8");
  }

  async stop(): Promise<void> {
    const server = this.server;
    const location = this.location;
    this.server = null;
    this.location = null;
    this.token = null;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    while (this.answering.size) await Promise.allSettled([...this.answering]);
    if (location) {
      const { tokenFile, endpointFile } = hostAdminPaths(this.deps.runtimeDir);
      if (process.platform === "win32") rmSync(endpointFile, { force: true });
      else {
        removePrivateSocket(location.socketPath);
        rmSync(tokenFile, { force: true });
      }
    }
  }

  private desktop?: Socket;
  private question?: { id: string; end(choice: ConsentDecision): void };

  private ask(owner: Socket, request: Extract<AdminRequest, { op: "grants.ask" }>): Promise<HostAdminResult> {
    const desktop = this.desktop;
    if (!desktop) return Promise.resolve({ ok: true, decision: "terminal" });
    const device = this.admin.listControllers().find(row => row.controllerId === request.controllerId &&
      row.epoch === request.epoch && !row.revokedAt && (row.expiresAt === undefined || row.expiresAt > Date.now()));
    if (!device?.deviceName || this.question) return Promise.resolve({ ok: true, decision: "deny" });
    const id = randomUUID();
    return new Promise(resolve => {
      const end = (decision: ConsentDecision) => {
        if (this.question?.id !== id) return;
        this.question = undefined;
        clearTimeout(timer);
        owner.off("close", cancel);
        if (!desktop.destroyed) desktop.write(encodeRemoteFrame({ type: "dismiss", id }));
        resolve({ ok: true, decision });
      };
      const cancel = () => end("deny");
      const timer = setTimeout(cancel, 90_000);
      owner.once("close", cancel);
      this.question = { id, end };
      desktop.write(encodeRemoteFrame({ type: "question", id, consent: request.consent, device: device.deviceName }));
    });
  }

  private accept(socket: Socket): void {
    if (!this.server) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(this.idleMs, () => socket.destroy());
    const decoder = new RemoteFrameDecoder();
    // One request at a time per connection, answered in order. A removal runs for as long as deleting
    // the checkout takes, so the idle timeout is off while one is answered.
    let answering = Promise.resolve();
    socket.on("data", (chunk: Buffer) => {
      let frames: unknown[];
      try {
        frames = decoder.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        const parsed = AdminRequestSchema.safeParse(frame);
        const token = parsed.success ? this.authentic(frame as Record<string, unknown>, parsed.data) : null;
        if (!parsed.success || !token || parsed.data.profileRoot !== this.deps.profileRoot) {
          socket.destroy();
          return;
        }
        const request = parsed.data;
        const answer = answering = answering.then(async () => {
          if (socket.destroyed) return;
          socket.setTimeout(0);
          const result = await this.handle(request, socket);
          if (socket.destroyed) {
            if (result.ok && "stopping" in result && request.op === "stop-if-idle") this.deps.requestStop?.();
            return;
          }
          const proof = request.nonce === undefined ? {} : { proof: replyProof(token, request.nonce, request.id, JSON.stringify(result)) };
          const reply = encodeRemoteFrame({ type: "result", id: request.id, result, ...proof });
          if (result.ok && "stopping" in result) {
            // Flush acknowledgement before the admin channel closes all clients.
            socket.end(reply, this.deps.requestStop);
            return;
          }
          socket.write(reply);
          if (socket !== this.desktop) socket.setTimeout(this.idleMs);
        }).catch(() => {
          // An answer that cannot be sent ends only this connection; the chain stays settled.
          socket.destroy();
        });
        this.answering.add(answer);
        void answer.finally(() => this.answering.delete(answer));
      }
    });
  }

  /** This run's token when the request proves or carries it, otherwise null. */
  private authentic(frame: Record<string, unknown>, request: AdminRequest): string | null {
    const expected = this.token?.toString("utf8");
    if (!expected) return null;
    if (request.token === undefined) {
      if (request.nonce === undefined || request.mac === undefined) return null;
      const { mac: _, ...signed } = frame;
      return sameHex(requestMac(expected, JSON.stringify(signed)), request.mac) ? expected : null;
    }
    // A pipe on Windows can be opened by whoever finds its name: the token never travels there.
    if (request.nonce !== undefined || request.mac !== undefined || process.platform === "win32") return null;
    return sameHex(request.token, expected) ? expected : null;
  }

  private async handle(request: AdminRequest, socket: Socket): Promise<HostAdminResult> {
    try {
      if (!this.deps.admin && !["status", "stop", "stop-if-idle"].includes(request.op)) return { ok: false, reason: "updating", message: HOST_UPDATING };
      const mac = this.deps.macProjects?.();
      if (this.deps.macProjects && (!mac || !["relay.invite", "relay.review", "relay.approve", "relay.refuse"].includes(request.op)))
        return { ok: false, reason: "not-available" };
      if ("desktop" in request && request.desktop &&
          !this.admin.desktop?.owns?.(request.desktop.account, request.desktop.controllerId))
        return { ok: false, reason: "not-available" };
      switch (request.op) {
        case "stop":
          return this.deps.requestStop ? { ok: true, stopping: true } : { ok: false, reason: "invalid-request" };
        case "stop-if-idle":
          // Nobody would start this host again for an updater that gave up meanwhile.
          if (request.byItself && (await this.deps.leftRunning?.() || socket.destroyed)) return { ok: false, reason: "not-available" };
          // The idle check and admission fence run synchronously on this boot.
          // A replacement host cannot consume another boot's stop request.
          return this.deps.requestStop && this.answering.size === 1 && this.deps.status().bootId === request.bootId &&
            this.deps.prepareUpdate?.(request.byItself === true) === true ? { ok: true, stopping: true } : { ok: false, reason: "not-available" };
        case "status":
          return { ok: true, status: this.deps.status() };
        case "devices.projects":
          if (!this.admin.personalProjects) return { ok: false, reason: "not-available" };
          try {
            return { ok: true, projects: this.admin.personalProjects(request.controllerId, request.choice) };
          } catch (error) {
            return { ok: false, reason: "invalid-grant", message: (error as Error).message };
          }
        case "grants.list": {
          const enrollment = request.desktop && this.admin.enrollment?.show();
          return { ok: true, grants: this.admin.listControllers(),
            ...(request.desktop && { enrolled: !!enrollment, personal: enrollment?.kind === "personal" }) };
        }
        case "grants.revoke": {
          const grant = this.admin.revokeController(request.controllerId);
          return grant ? { ok: true, grant } : { ok: false, reason: "unknown-controller" };
        }
        case "grants.watch": {
          const { hostId, profileId } = this.deps.status();
          if (this.desktop || request.hostId !== hostId || request.profileId !== profileId) return { ok: false, reason: "not-available" };
          this.desktop = socket;
          socket.once("close", () => {
            this.desktop = undefined;
            this.question?.end("deny");
          });
          return { ok: true, listening: true };
        }
        case "grants.ask":
          return this.ask(socket, request);
        case "grants.answer":
          if (socket !== this.desktop || this.question?.id !== request.questionId) return { ok: false, reason: "not-available" };
          this.question.end(request.decision);
          return { ok: true, listening: true };
        case "grants.untracked-files":
        case "grants.full-terminal":
          try {
            const expected = request.expect;
            if (expected && !this.admin.listControllers().some(row => row.controllerId === request.controllerId &&
              row.hostId === expected.hostId && row.profileId === expected.profileId && row.epoch === expected.epoch))
              return { ok: false, reason: "unknown-controller", message: "The device changed. Try again." };
            if (request.op === "grants.untracked-files") {
              this.admin.setUntrackedFiles(request.controllerId, request.allowed);
              return { ok: true, untrackedFiles: request.allowed };
            }
            this.admin.setFullTerminal(request.controllerId, request.allowed);
          } catch (error) {
            if (!(error instanceof HostControllerError)) throw error;
            return { ok: false, reason: "unknown-controller", message: error.message };
          }
          return { ok: true, fullTerminal: request.allowed };
        case "pairing.pending":
          return { ok: true, pairings: this.admin.pendingPairings() };
        case "pairing.approve": {
          const approval = this.admin.approvePairing(request.pairingId, {
            repositories: request.repositories, ...(request.preparation && { preparation: request.preparation }),
            ...(request.ownWorkspaces && { ownWorkspaces: true }),
            ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
          });
          if (approval.ok) return { ok: true, approved: { controllerId: approval.controllerId, grant: approval.grant } };
          return { ok: false, reason: approval.reason === "unknown" ? "unknown-pairing" : approval.reason, ...(approval.message ? { message: approval.message } : {}) };
        }
        case "desktop.standing": {
          const standing = this.admin.desktop?.standing(request.account);
          return standing ? { ok: true, standing } : { ok: false, reason: "not-available" };
        }
        case "desktop.attach": {
          const { pairingId, controllerKey, account } = request;
          const attached = this.admin.desktop?.attach({ pairingId, controllerKey, account });
          if (!attached) return { ok: false, reason: "not-available" };
          if (attached.ok) return { ok: true, approved: { controllerId: attached.controllerId, grant: attached.grant } };
          return { ok: false, reason: attached.reason === "unknown" ? "unknown-pairing" : attached.reason, ...(attached.message ? { message: attached.message } : {}) };
        }
        case "pairing.refuse":
          return this.admin.refusePairing(request.pairingId) ? { ok: true, refused: true } : { ok: false, reason: "unknown-pairing" };
        case "repositories.list":
          return { ok: true, repositories: this.admin.listRepositories() };
        case "repositories.github":
        case "repositories.approve":
          try {
            if (request.op === "repositories.github") this.admin.confirmGithub(request.repositoryId, request.project);
            else this.admin.approveRepository(request.repositoryId, request.root, request.github);
          } catch (error) {
            return { ok: false, reason: "repository-refused", message: (error as Error).message };
          }
          return { ok: true, repository: this.admin.listRepositories().find(row => row.repositoryId === request.repositoryId)!,
            ...(request.op === "repositories.approve" && !request.github && { suggestion: this.admin.suggestedGithub(request.repositoryId) }) };
        case "repositories.retire":
          if (!this.admin.retireRepository(request.repositoryId)) return { ok: false, reason: "unknown-repository" };
          return { ok: true, repository: this.admin.listRepositories().find(row => row.repositoryId === request.repositoryId)! };
        case "clone-key":
          if (!this.admin.cloneKey) return { ok: false, reason: "not-available" };
          try { return { ok: true, cloneKeySet: this.admin.cloneKey(request.file) }; }
          catch (error) { return { ok: false, reason: "preparation-refused", message: (error as Error).message }; }
        case "preparation.show":
          return { ok: true, preparation: this.admin.preparationFolder() };
        case "preparation.folder":
        case "preparation.allow":
          try {
            return request.op === "preparation.folder"
              ? { ok: true, preparation: this.admin.setPreparationFolder(request.folder) }
              : { ok: true, grant: this.admin.allowPreparation(request.controllerId, request.preparation) };
          } catch (error) {
            return { ok: false, reason: "preparation-refused", message: (error as Error).message };
          }
        case "preparation.withdraw": {
          let grant: RemoteGrant | undefined;
          try { grant = this.admin.withdrawPreparation(request.controllerId); }
          catch (error) { return { ok: false, reason: "preparation-refused", message: (error as Error).message }; }
          return grant ? { ok: true, grant } : { ok: false, reason: "unknown-controller" };
        }
        case "enrollment.show":
          return this.admin.enrollment ? { ok: true, enrollment: this.admin.enrollment.show() } : { ok: false, reason: "not-available" };
        case "enrollment.place":
        case "enrollment.owners":
        case "enrollment.assign":
        case "enrollment.editable": {
          const { enrollment } = this.admin;
          if (!enrollment) return { ok: false, reason: "not-available" };
          try {
            if (request.op === "enrollment.editable") return { ok: true, editable: enrollment.editable(request.accountId) };
            if (request.op === "enrollment.owners") return { ok: true, owners: enrollment.owners() };
            if (request.op === "enrollment.assign") return { ok: true, assigned: enrollment.assign(request.workspaceId, request.accountId) };
            enrollment.place(request.repositoryId, request.projectId);
            return { ok: true, placed: true };
          } catch (error) {
            if (!(error instanceof EnrollmentError)) throw error;
            return { ok: false, reason: "enrollment-refused", message: error.message };
          }
        }
        case "workspaces.list":
          return this.admin.workspaces ? { ok: true, workspaces: this.admin.workspaces.list() } : { ok: false, reason: "not-available" };
        case "workspaces.retire":
          return this.admin.workspaces
            ? { ok: true, retired: this.admin.workspaces.retire(request.workspaceId, request.generation) }
            : { ok: false, reason: "not-available" };
        case "workspaces.remove": {
          const { workspaceId, generation, deleteBranch, discardChanges } = request;
          return this.admin.workspaces
            ? { ok: true, removal: await this.admin.workspaces.remove(workspaceId, generation, { deleteBranch, discardChanges }) }
            : { ok: false, reason: "not-available" };
        }
        case "relay.invite": {
          const relay = this.admin.relay;
          if (!relay || (mac && request.mode === "reentry")) return { ok: false, reason: "not-available" };
          const invitation = await relay.invite(request.mode ?? "pair");
          if (mac && (!this.server || !this.deps.macProjects?.())) return { ok: false, reason: "not-available" };
          return { ok: true, invitation };
        }
        case "relay.listen": {
          const adding = mac ? null : this.admin.relay?.listen?.();
          return adding ? { ok: true, adding } : { ok: false, reason: "not-available" };
        }
        case "relay.review":
          if (request.invitationId && !this.admin.relay?.inviting(request.invitationId)) return { ok: false, reason: "not-available" };
          return this.admin.relay ? { ok: true, offer: this.admin.relay.review() ?? null } : { ok: false, reason: "not-available" };
        case "relay.approve": {
          if (!this.admin.relay) return { ok: false, reason: "not-available" };
          const { pairingId, code, repositories, preparation, expiresAt, ownWorkspaces, organizationMachine } = request;
          const paired = this.admin.relay.approve(pairingId, code, mac ? {
            repositories: Object.fromEntries(mac.map(repository => [repository, ["read", "run-agent"]])),
          } : {
            ...(organizationMachine && { organizationMachine }),
            repositories, ...(preparation && { preparation }), ...(expiresAt === undefined ? {} : { expiresAt }), ...(ownWorkspaces && { ownWorkspaces }),
          });
          if (paired === "outdated-controller") return { ok: false, reason: paired };
          if (paired === "not-confirmed") return { ok: false, reason: "not-confirmed" };
          return paired === "refused" ? { ok: false, reason: "pairing-refused" } : { ok: true, paired };
        }
        case "relay.refuse":
          if (!this.admin.relay) return { ok: false, reason: "not-available" };
          this.admin.relay.refuse(request.invitationId);
          return { ok: true, refused: true };
      }
    } catch {
      return { ok: false, reason: "failed" };
    }
  }
}

/** The running host is unreachable: not started, stopped, or its channel was never opened. */
export class HostNotRunningError extends Error {
  readonly code = "HOST_NOT_RUNNING";
}

const ownedByUs = (stat: Stats) => !process.getuid || stat.uid === process.getuid();

/** Reads the token without following a link, and only from a private regular file with one name. */
function readPrivateToken(tokenFile: string): string {
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO planted in place of the token would otherwise block the
    // open before fstat can refuse it.
    fd = openSync(tokenFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new HostNotRunningError("The host is not running.");
    if (code === "ELOOP") throw new HostAdminChannelError("The host's admin token is a link.");
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !ownedByUs(stat) || (stat.mode & 0o077) !== 0)
      throw new HostAdminChannelError("The host's admin token is not a private file of this user.");
    const buffer = Buffer.alloc(65);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function readUnixEndpoint(layout: ReturnType<typeof hostProfileLayout>) {
  const { dir, socketPath, tokenFile } = hostAdminPaths(layout.runtimeDir);
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat) throw new HostNotRunningError("The host is not running.");
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || (dirStat.mode & 0o077) !== 0 || !ownedByUs(dirStat))
    throw new HostAdminChannelError("The host's admin directory is not private to this user.");
  const token = readPrivateToken(tokenFile);
  if (!TOKEN.test(token)) throw new HostAdminChannelError("The host's admin token is unreadable.");
  const socketStat = lstatSync(socketPath, { throwIfNoEntry: false });
  if (!socketStat) throw new HostNotRunningError("The host is not running.");
  if (!socketStat.isSocket() || socketStat.nlink !== 1 || !ownedByUs(socketStat) || (socketStat.mode & 0o077) !== 0)
    throw new HostAdminChannelError("The host's admin socket is not a private socket of this user.");
  return { token, socketPath };
}

/** The pipe and token, only from a regular file whose access list admits this user alone. */
function readWindowsEndpoint(layout: ReturnType<typeof hostProfileLayout>) {
  const { dir, endpointFile } = hostAdminPaths(layout.runtimeDir);
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  const fileStat = dirStat && lstatSync(endpointFile, { throwIfNoEntry: false });
  if (!dirStat || !fileStat) throw new HostNotRunningError("The host is not running.");
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.nlink !== 1)
    throw new HostAdminChannelError("The host's admin channel is not a private file of this user.");
  try { assertWindowsStorage(layout.root, [dir, endpointFile]); }
  catch { throw new HostAdminChannelError("The host's admin channel is not private to this user."); }
  let endpoint;
  try { endpoint = WindowsEndpoint.safeParse(JSON.parse(readFileSync(endpointFile, "utf8"))); }
  catch { endpoint = null; }
  if (!endpoint?.success) throw new HostAdminChannelError("The host's admin channel is unreadable.");
  return { token: endpoint.data.token, socketPath: endpoint.data.pipe };
}

/**
 * One request to the running host of a profile, from another process of the
 * same user. The profile's paths are checked the way the host checks them
 * before it opens anything, so a linked runtime/ (or anything else redirected)
 * is refused before a socket is touched; the token is read fresh each time,
 * so a channel from an earlier run is never trusted; and the request names
 * the profile, which the host must match.
 */
export async function callHostAdmin(
  profileRoot: string,
  request: HostAdminOp,
  timeoutMs = 5_000,
  /** Prove the token even where the socket is private (tests of the Windows exchange). */
  options: { prove?: boolean } = {},
): Promise<HostAdminResult> {
  const layout = hostProfileLayout(profileRoot);
  assertHostProfilePathsSafe(layout);
  const windows = process.platform === "win32";
  const { token, socketPath } = windows ? readWindowsEndpoint(layout) : readUnixEndpoint(layout);
  const nonce = windows || options.prove ? randomBytes(16).toString("hex") : undefined;
  const frame = () => {
    if (nonce === undefined) return { type: "admin", id: "1", token, profileRoot: layout.root, ...request };
    const signed = { type: "admin", id: "1", nonce, profileRoot: layout.root, ...request };
    return { ...signed, mac: requestMac(token, JSON.stringify(signed)) };
  };
  return await new Promise<HostAdminResult>((resolve, reject) => {
    const socket = createConnection(socketPath);
    const decoder = new RemoteFrameDecoder();
    let settled = false;
    const finish = (error: Error | null, result?: HostAdminResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(result!);
    };
    const timer = setTimeout(() => finish(new HostAdminChannelError("The host did not answer.")), timeoutMs);
    socket.on("error", (error: NodeJS.ErrnoException) =>
      finish(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? new HostNotRunningError("The host is not running.") : error));
    socket.on("close", () => finish(new HostAdminChannelError("The host closed the admin connection.")));
    socket.on("connect", () => socket.write(encodeRemoteFrame(frame())));
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of decoder.push(chunk)) {
          const value = frame as { type?: unknown; id?: unknown; result?: HostAdminResult; proof?: unknown };
          if (value.type !== "result" || value.id !== "1" || !value.result) continue;
          if (nonce !== undefined && (typeof value.proof !== "string" || !sameHex(value.proof, replyProof(token, nonce, "1", JSON.stringify(value.result)))))
            finish(new HostAdminChannelError("Something other than this profile's host answered."));
          else if ("status" in value.result && value.result.status.profileRoot !== layout.root)
            finish(new HostAdminChannelError("A host for another profile answered."));
          else if (!value.result.ok && value.result.reason === "updating") finish(new HostUpdatingError());
          else finish(null, value.result);
        }
      } catch (error) {
        finish(error as Error);
      }
    });
  });
}

const question = z.strictObject({ type: z.literal("question"), id: uuid, consent: z.enum(["untracked-files", "full-terminal"]), device: RemoteDeviceNameSchema });
export type DeviceQuestion = z.infer<typeof question>;
export type ConsentDecision = "allow" | "deny" | "terminal";

// The host's private admin socket is separate from both controller transports. A reply only answers
// the command waiting on that host. The app can't pick a device or issue a grant through this channel.
export async function watchDeviceConsent(
  root: string, identity: { profileId: string; hostId: string }, signal: AbortSignal,
  ask: (question: DeviceQuestion, signal: AbortSignal) => Promise<ConsentDecision>,
): Promise<void> {
  const layout = hostProfileLayout(root);
  assertHostProfilePathsSafe(layout);
  const { token, socketPath } = readUnixEndpoint(layout);
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(socketPath);
    const decoder = new RemoteFrameDecoder();
    let active: AbortController | undefined;
    const stop = () => { active?.abort(); socket.destroy(); };
    signal.addEventListener("abort", stop, { once: true });
    socket.on("error", stop);
    socket.on("close", () => {
      active?.abort();
      signal.removeEventListener("abort", stop);
      reject(new HostAdminChannelError("Consent channel closed."));
    });
    const send = (request: HostAdminOp) => socket.write(encodeRemoteFrame({ type: "admin", id: "owner", token, profileRoot: root, ...request }));
    socket.setTimeout(5000, stop);
    socket.once("connect", () => send({ op: "grants.watch", hostId: identity.hostId, profileId: identity.profileId }));
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of decoder.push(chunk) as Array<{ type: string; result?: HostAdminResult }>) {
          if (frame.type === "result") {
            if (!frame.result?.ok) return stop();
            socket.setTimeout(0);
            resolve();
          } else if (frame.type === "dismiss") {
            active?.abort();
            active = undefined;
          } else {
            const query = question.parse(frame);
            const held = active = new AbortController();
            void ask(query, held.signal).catch(() => "deny" as const).then(decision => {
              if (!held.signal.aborted) send({ op: "grants.answer", questionId: query.id, decision });
            });
          }
        }
      } catch { stop(); }
    });
  });
}
