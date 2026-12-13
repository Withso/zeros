import type Database from "better-sqlite3";
import { setChatWorkspaceResolver } from "../db/chats";
import { getWorkspaceByPath } from "../git/state";
import { RemoteHostTransport } from "../transport/remote-host";
import { HostAdapter, type HostAgentEvent, type HostEnginePort } from "./adapter";
import { createHostAdmin, type HostAdmin } from "./admin";
import { HostWorkspaceBindings } from "./bindings";
import { controllerAuthority, HostControllers } from "./controllers";
import { FixtureFileKeyStore, hostDeviceSigner, type HostKeyStore } from "./device-key-store";
import { HostPairings } from "./pairing";
import { RealHostEnginePort } from "./engine-port";
import { ensureHostIdentity, type HostIdentity } from "./host-db";
import { HostReceiptLedger } from "./receipt-ledger";
import { recoverHostWorkspaceCreates } from "./recovery";
import { HostRepositories } from "./repositories";
import { openHostProfile, type OpenHostProfile } from "./start";

/**
 * The services a host profile runs, chosen explicitly rather than inherited
 * from desktop startup. Only the controller's private Unix socket listens:
 * no loopback TCP server (LocalTransport), no MCP gateway, and no Cloud or
 * legacy relay admission. Desktop startup does not read this and is unchanged.
 */
export const HOST_SERVICES = Object.freeze({
  controllerSocket: true,
  localTransport: false,
  mcpGateway: false,
  cloudTransport: false,
  legacyRelay: false,
} as const);
export type HostServiceSelection = typeof HOST_SERVICES;

export type HostServeStep =
  | "open-profile"
  | "install-chat-resolver"
  | "recover-lifecycles"
  | "compose-services"
  | "reconcile-reservations"
  | "admit-controllers";

/** What serving needs of an opened profile. */
export interface HostServeProfile {
  bootId: string;
  layout: { root: string; runtimeDir: string };
  hostDb: Database.Database;
  release(): void;
}

/** The services serving starts. Nothing here admits a controller until `transport.start`. */
export interface HostServices {
  adapter: Pick<HostAdapter, "reconcileReservations" | "expirePending">;
  transport: { start(): Promise<void>; stop(): Promise<void> };
}

export interface HostServeSteps<P extends HostServeProfile, S extends HostServices> {
  /** Takes the profile's lock and opens both databases, recovering interrupted receipts. */
  openProfile(): P;
  installChatWorkspaceResolver(profile: P): void;
  /**
   * Finishes or rolls back workspace creates an earlier run left open, and
   * only those proven to be this profile's own; refuses to start when the
   * record of them can't be read.
   */
  recoverWorkspaceLifecycles(profile: P): Promise<unknown>;
  composeServices(profile: P): S;
  /** Undoes installChatWorkspaceResolver. */
  uninstallChatWorkspaceResolver?(profile: P): void;
  /** How often unanswered prompts are checked for expiry. */
  expirySweepMs?: number;
  /** Observes each step as it begins. */
  onStep?(step: HostServeStep): void;
}

export interface RunningHost<P extends HostServeProfile, S extends HostServices> {
  profile: P;
  services: S;
  selection: HostServiceSelection;
  reconciliation: Awaited<ReturnType<HostAdapter["reconcileReservations"]>>;
  /**
   * Stops admitting and closes every controller, waits for every accepted
   * request and expiry pass to settle, then releases the profile. A release
   * that fails (a database that would not close) leaves the profile owned and
   * can be retried by calling stop again.
   */
  stop(): Promise<void>;
}

const DEFAULT_EXPIRY_SWEEP_MS = 15_000;

/**
 * Starts a host profile in the one safe order: own the profile and open both
 * databases, install the host's chat workspace resolver, recover interrupted
 * engine workspace lifecycles, reconcile workspace reservations against what
 * the engine recovered, and only then admit controllers. A failure at any
 * step stops there: the socket never listens, and the profile is released.
 */
export async function serveHost<P extends HostServeProfile, S extends HostServices>(
  steps: HostServeSteps<P, S>,
): Promise<RunningHost<P, S>> {
  const step = (name: HostServeStep) => steps.onStep?.(name);
  step("open-profile");
  const profile = steps.openProfile();
  let resolverInstalled = false;
  let services: S | undefined;
  let transportStarted = false;
  let sweeping: Promise<unknown> | null = null;
  // Admission stops and accepted work drains before anything the work uses
  // (resolver, databases, Git environment, profile lock) is released.
  const unwind = async () => {
    if (transportStarted && services) await services.transport.stop();
    while (sweeping) await sweeping;
    if (resolverInstalled) {
      steps.uninstallChatWorkspaceResolver?.(profile);
      resolverInstalled = false;
    }
    profile.release();
  };
  try {
    step("install-chat-resolver");
    steps.installChatWorkspaceResolver(profile);
    resolverInstalled = true;
    step("recover-lifecycles");
    await steps.recoverWorkspaceLifecycles(profile);
    step("compose-services");
    services = steps.composeServices(profile);
    step("reconcile-reservations");
    const reconciliation = await services.adapter.reconcileReservations();
    step("admit-controllers");
    transportStarted = true;
    await services.transport.start();

    const adapter = services.adapter;
    // One expiry pass at a time, tracked so stop can wait for it.
    const sweep = setInterval(() => {
      if (sweeping) return;
      const pass: Promise<unknown> = adapter.expirePending().catch(() => undefined).finally(() => {
        if (sweeping === pass) sweeping = null;
      });
      sweeping = pass;
    }, steps.expirySweepMs ?? DEFAULT_EXPIRY_SWEEP_MS);
    sweep.unref?.();
    let stopped = false;
    let stopping: Promise<void> | null = null;
    return {
      profile,
      services,
      selection: HOST_SERVICES,
      reconciliation,
      stop() {
        if (stopped) return Promise.resolve();
        // Concurrent callers share one shutdown; a failed one can be retried.
        stopping ??= (async () => {
          clearInterval(sweep);
          await unwind();
          stopped = true;
        })().finally(() => {
          stopping = null;
        });
        return stopping;
      },
    };
  } catch (error) {
    try {
      await unwind();
    } catch {
      // The original failure is the one to report; a release that failed keeps the profile owned.
    }
    throw error;
  }
}

/** A chat belongs to the host workspace registered at its folder, and to nothing else: no Local main checkout mapping. */
export function hostChatWorkspaceResolver(folder: string): string | null {
  return getWorkspaceByPath(folder)?.id ?? null;
}

export interface ComposedHostServices extends HostServices {
  adapter: HostAdapter;
  transport: RemoteHostTransport;
  controllers: HostControllers;
  repositories: HostRepositories;
  admin: HostAdmin;
  port: HostEnginePort;
  /** Present only with device-key admission. */
  pairings: HostPairings | null;
}

/**
 * Device-key admission (the v2 handshake and pairing). Off by default: a host
 * admits gate 1 fixture credentials until it is reviewed. The fixture harness
 * passes it explicitly; `zeros host start` turns it on only with the dev flag
 * ZEROS_HOST_DEVICE_ADMISSION=1, and then only with the fixture key store.
 */
export interface HostDeviceAdmissionOptions {
  store: HostKeyStore;
  nonce?: () => string;
}

/** The dev flag that turns device-key admission on for `zeros host start`, with the fixture key store. */
export const HOST_DEVICE_ADMISSION_FLAG = "ZEROS_HOST_DEVICE_ADMISSION";

export function deviceAdmissionFromEnv(stateRoot: string, env: Record<string, string | undefined> = process.env): HostDeviceAdmissionOptions | undefined {
  return env[HOST_DEVICE_ADMISSION_FLAG] === "1" ? { store: new FixtureFileKeyStore(stateRoot) } : undefined;
}

/** Builds the host's adapter and controller transport over an opened profile's host database. */
export function composeHostServices(
  profile: HostServeProfile & { desktopRoots?: readonly string[] },
  options: {
    hostId: string;
    profileId: string;
    createPort?: (repositories: HostRepositories, emit: (event: HostAgentEvent) => void) => HostEnginePort;
    now?: () => number;
    deviceAdmission?: HostDeviceAdmissionOptions;
  },
): ComposedHostServices {
  const now = options.now ?? Date.now;
  const db = profile.hostDb;
  const repositories = new HostRepositories(db, { profileRoot: profile.layout.root, desktopRoots: profile.desktopRoots ?? [] }, now);
  const controllers = new HostControllers(db, { hostId: options.hostId, profileId: options.profileId }, {
    now, repositoryActive: repositoryId => repositories.isActive(repositoryId),
  });
  // A missing or mismatched device key stops here, before anything listens.
  const signer = options.deviceAdmission ? hostDeviceSigner(db, options.deviceAdmission.store, now) : null;
  const pairings = signer ? new HostPairings({ controllers, hostKey: signer.publicKey, now }) : null;
  const bindings = new HostWorkspaceBindings(db, now);
  const ledger = new HostReceiptLedger(db, profile.bootId);
  const sink: { adapter?: HostAdapter; transport?: RemoteHostTransport } = {};
  const port = (options.createPort ?? ((repos, emit) => new RealHostEnginePort(repos, emit, now)))(
    repositories, event => sink.adapter?.onAgentEvent(event),
  );
  const adapter = sink.adapter = new HostAdapter({
    hostId: options.hostId, profileId: options.profileId, ledger, bindings, port,
    grant: controllerId => controllers.grant(controllerId),
    publish: (scope, event, routing) => sink.transport?.publish(scope, event, routing),
    now,
  });
  const transport = sink.transport = new RemoteHostTransport({
    hostId: options.hostId, profileId: options.profileId, bootId: profile.bootId,
    runtimeDir: profile.layout.runtimeDir,
    authority: controllerAuthority(controllers),
    adapter,
    repositoryApproved: repositoryId => port.repositoryApproved(repositoryId),
    binding: workspaceId => bindings.get(workspaceId),
    now,
    ...(signer && pairings ? {
      admission: {
        kind: "device" as const, signer, pairings,
        ...(options.deviceAdmission?.nonce ? { nonce: options.deviceAdmission.nonce } : {}),
      },
    } : {}),
  });
  return {
    adapter, transport, controllers, repositories, port, pairings,
    admin: createHostAdmin({ controllers, repositories, pairings }),
  };
}

/** An opened profile with the ids controllers address it by. */
export type ServedHostProfile = OpenHostProfile & { identity: HostIdentity };

/**
 * The steps a real host profile serves with; `zeros host start` runs these.
 * The host and profile ids are the profile's own, recorded the first time it
 * serves; ids passed here only seed that first record and must match it after.
 */
export function hostServeSteps(options: {
  root: string; hostId?: string; profileId?: string;
  /** Device-key admission; by default read from the dev flag. */
  deviceAdmission?: (stateRoot: string) => HostDeviceAdmissionOptions | undefined;
}): HostServeSteps<ServedHostProfile, ComposedHostServices> {
  return {
    openProfile: () => {
      const profile = openHostProfile({ root: options.root });
      let identity: HostIdentity;
      try {
        identity = ensureHostIdentity(profile.hostDb, { hostId: options.hostId, profileId: options.profileId });
      } catch (error) {
        profile.release();
        throw error;
      }
      return Object.assign(profile, { identity });
    },
    installChatWorkspaceResolver: () => setChatWorkspaceResolver(hostChatWorkspaceResolver),
    uninstallChatWorkspaceResolver: () => setChatWorkspaceResolver(null),
    // Host recovery, never the desktop lifecycle recovery: only creates proven
    // to be this profile's own are rolled forward or back.
    recoverWorkspaceLifecycles: profile => recoverHostWorkspaceCreates({
      hostId: profile.identity.hostId,
      profileId: profile.identity.profileId,
      reservations: new HostWorkspaceBindings(profile.hostDb),
      repositories: new HostRepositories(profile.hostDb, { profileRoot: profile.layout.root, desktopRoots: profile.desktopRoots }),
    }),
    composeServices: profile => composeHostServices(profile, {
      ...profile.identity,
      deviceAdmission: (options.deviceAdmission ?? deviceAdmissionFromEnv)(profile.layout.stateRoot),
    }),
  };
}
