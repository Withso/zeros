import { getWorkspaceMeta, listWorkspaces, setWorkspaceMeta } from "../git/state";
import { HostArchives } from "./archives";
import { HostAttachments } from "./attachments";
import { HostScripts } from "./scripts";
import { HostPreviews } from "./previews";
import { PreviewShare } from "./preview-share";
import { portSystem } from "./port-listeners";
import { SpaceUnavailable } from "./spaces";
import { HostCredentialTripwire } from "./credential-sources";
import type Database from "better-sqlite3";
import { setChatWorkspaceResolver } from "../db/chats";
import { workspaceNames } from "../db/workspace-names";
import { getWorkspaceByPath } from "../git/state";
import { RemoteHostTransport, type ControllerListener } from "../transport/remote-host";
import { HostAdapter, type HostAgentEvent, type HostDiagnostic, type HostEnginePort } from "./adapter";
import { createHostAdmin, type HostAdmin } from "./admin";
import { HostWorkspaceBindings } from "./bindings";
import { controllerAuthority, HostControllers } from "./controllers";
import { DesktopAttachment } from "./desktop-attachment";
import type { DirectoryClock } from "./directory-age";
import { askDirectoryAt, DirectoryRequests, type AskDirectory, type DirectoryProblem, type DirectoryRequestOptions } from "./directory-requests";
import { HostEnrollments } from "./enrollment";
import { HostAutomationChoices } from "./automation";
import { HostKeptApprovals } from "./kept-approvals";
import { HostPersonModes } from "./person-modes";
import { askHandoversAt, HandoverRequests, type AskHandovers, type HandoverRequestsOptions } from "./handover-requests";
import { HostHandouts } from "./handouts";
import { HostSentWork } from "./sent-work";
import { HostHandovers } from "./handovers";
import { hostSigned } from "./named-room";
import { ServerHandovers } from "./server-handovers";
import { SqlitePromptStore, SqliteTranscriptSenders } from "./prompt-store";
import { askGithubAt, HostGithubAccess } from "./github-access";
import { HostGithub } from "./github-commands";
import { HostGithubStanding, standingDevice } from "./github-standing";
import { HostDirectory } from "./host-directory";
import { HostRewinds } from "./rewinds";
import { HostFixtureEdits, HostTranscript } from "./transcript";
import { FixtureFileKeyStore, hostDeviceSigner, HostDeviceKeyError, hostFixtureKeysAllowedInBuild, isHostFixtureProfile, readHostDeviceKey, type HostKeyStore } from "./device-key-store";
import { HostPairings } from "./pairing";
import { RealHostEnginePort } from "./engine-port";
import { diskFull } from "./file-problem";
import { ensureHostIdentity, type HostIdentity } from "./host-db";
import { openHostGroups } from "./linux-groups";
import { endEarlierCommands } from "./session-marks";
import { HostReceiptLedger } from "./receipt-ledger";
import { recoverHostWorkspaceCreates } from "./recovery";
import { HostRepositories } from "./repositories";
import { SERVICE_EXIT } from "./service-exit";
import { openHostProfile, type OpenHostProfile } from "./start";
import { watchNames } from "./workspace-names";
import { HostWorkspaceAdmin } from "./workspace-removal";
import { removePrivateFile } from "./private-file";
import { HostUpdate } from "./host-update";
import { keepUpdatesOff } from "./update-files";
import { runningInstallation } from "./installation";
import { startUpdater, updaterManages } from "./updater-service";
import { UPDATE_WAIT } from "./update-record";

/** On a workspace in which somebody isolated has run something. */
const ISOLATED_RAN = "isolated-ran";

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
  verify(): void;
  release(): void;
}

/** The services serving starts. Nothing here admits a controller until `transport.start`. */
export interface HostServices {
  port?: HostEnginePort;
  adapter: Pick<HostAdapter, "reconcileReservations" | "expirePending" | "drainEdits"> & Partial<Pick<HostAdapter, "stopQueuedTurns" | "stopScripts" | "recoverPrompts" | "recoverArchives">>;
  transport: { start(): Promise<void>; stop(): Promise<void> };
  update?: Pick<HostUpdate, "stop">;
  /** GitHub for `git` and `gh`. Present only on an enrolled host. */
  github?: Pick<HostGithub, "changed" | "stop"> | null;
  /** Present only on an enrolled host. */
  directoryRequests?: { start(): void; stop(): Promise<void> } | null;
  /** Present only on an enrolled host that takes work agents hand over through Zeros. */
  handoverRequests?: { start(): void; stop(): Promise<void> } | null;
  /** Tells every device that shows a workspace once a name in it moved. */
  names?(): void;
}

export interface HostServeSteps<P extends HostServeProfile, S extends HostServices> {
  /** Takes the profile's lock and opens both databases, recovering interrupted receipts. */
  openProfile(): P;
  installChatWorkspaceResolver(profile: P): void;
  /** Ends what agents left running under a host that was ended hard. Never stops the start. */
  endEarlierCommands?(profile: P): Promise<void>;
  /**
   * Finishes or rolls back workspace creates an earlier run left open, and
   * only those proven to be this profile's own; refuses to start when the
   * record of them can't be read.
   */
  recoverWorkspaceLifecycles(profile: P): Promise<unknown>;
  composeServices(profile: P): S;
  /** Called before the first thing the host does for anybody. */
  beforeWork?(profile: P): void;
  /** Asked once the services exist and before any controller is admitted. A rejection stops the start. */
  mayAdmit?(): Promise<void>;
  /** Undoes installChatWorkspaceResolver. */
  uninstallChatWorkspaceResolver?(profile: P): void;
  /** How often unanswered prompts are checked for expiry. */
  expirySweepMs?: number;
  /** How often the profile is checked to still be the folder this host owns. */
  ownershipCheckMs?: number;
  /** Ends the process once it is not; tests replace it. */
  profileLost?(): void;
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
const DEFAULT_OWNERSHIP_CHECK_MS = 2_000;
const NAMES_LOOK_MS = 1_000;

/** At once, closing nothing: another volume can be at the profile's path, and nothing on it may be written or removed. */
function endWithoutProfile(): void {
  console.error("The host stopped: its profile folder was unmounted, moved or replaced. Nothing at its path was changed. Restore the folder, then start the host again.");
  process.exit(SERVICE_EXIT.failed);
}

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
    services?.update?.stop();
    await services?.handoverRequests?.stop();
    await services?.directoryRequests?.stop();
    services?.adapter.stopQueuedTurns?.();
    if (transportStarted && services) await services.transport.stop();
    await services?.adapter.stopScripts?.();
    await services?.port?.stopTurns?.();
    await services?.github?.stop();
    // A controlled edit runs on after the request that raised it: it settles
    // (and is recorded) before its Git, databases or profile are released.
    if (services) await services.adapter.drainEdits();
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
    await steps.endEarlierCommands?.(profile);
    step("recover-lifecycles");
    await steps.recoverWorkspaceLifecycles(profile);
    step("compose-services");
    services = steps.composeServices(profile);
    step("reconcile-reservations");
    const reconciliation = await services.adapter.reconcileReservations();
    steps.beforeWork?.(profile);
    await services.adapter.recoverArchives?.();
    // Also for one that came back only now.
    await services.port?.keepCheckouts?.();
    // Before any agent starts, so that each has them.
    await services.github?.changed();
    services.adapter.recoverPrompts?.();
    services.directoryRequests?.start();
    services.handoverRequests?.start();
    await steps.mayAdmit?.();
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
    const checkOwnership = () => {
      try { profile.verify(); } catch {
        clearInterval(ownership);
        (steps.profileLost ?? endWithoutProfile)();
      }
    };
    const ownership = setInterval(checkOwnership, steps.ownershipCheckMs ?? DEFAULT_OWNERSHIP_CHECK_MS);
    ownership.unref?.();
    const { names } = services;
    const naming = names && setInterval(() => {
      try { names(); } catch { /* Looked at again when the engine database answers. */ }
    }, NAMES_LOOK_MS);
    naming?.unref?.();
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
          checkOwnership();
          clearInterval(sweep);
          clearInterval(ownership);
          clearInterval(naming);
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
 * Device-key admission (the v2 handshake and pairing). Gate 2 is fixture-only:
 * the only key store is the plaintext fixture file, so device admission runs
 * only on a profile a test harness marked as a fixture, in a source build. The
 * harness passes it explicitly; `zeros host start` resolves it with
 * {@link resolveHostAdmission}.
 */
export interface HostDeviceAdmissionOptions {
  store: HostKeyStore;
  /** The Zeros account a Relay host is enrolled to, when it recorded one. */
  enrolled?: string | null;
  /** Injected by the source harness only. The SSH host never installs it. */
  relay?: (
    controllers: HostControllers, signer: import("@zeros/protocol/remote-pairing").RemoteDeviceSigner,
  ) => ControllerListener;
  nonce?: () => string;
}

/** The dev flag that asks `zeros host start` for device-key admission on a fixture profile that has none yet. */
export const HOST_DEVICE_ADMISSION_FLAG = "ZEROS_HOST_DEVICE_ADMISSION";

/**
 * How a served profile admits controllers.
 *
 * - A profile with an established device identity (a recorded host key or a
 *   paired controller) always uses device admission: dropping the flag never
 *   falls back to fixture credentials, and its key must load and match.
 * - Otherwise the flag asks for device admission on a fixture profile.
 * - Without it, gate 1's fixture credential hello, again only on a fixture profile.
 *
 * Anything else refuses to start: this build and profile have no admission
 * that has been reviewed for use outside the test harness.
 */
export function resolveHostAdmission(
  db: Database.Database,
  stateRoot: string,
  env: Record<string, string | undefined> = process.env,
): HostDeviceAdmissionOptions | undefined {
  const established = readHostDeviceKey(db) !== null ||
    db.prepare("SELECT 1 FROM host_controllers WHERE credential_kind = 'device' LIMIT 1").get() !== undefined;
  if (!hostFixtureKeysAllowedInBuild() || !isHostFixtureProfile(stateRoot))
    throw new HostDeviceKeyError("HOST_DEVICE_KEY_FIXTURE_ONLY", established
      ? "This host profile pairs with device keys, which only disposable fixture profiles can hold in this build. It never falls back to fixture credentials."
      : "Only disposable fixture profiles can serve until device admission is reviewed for real keys.");
  if (established || env[HOST_DEVICE_ADMISSION_FLAG] === "1") return { store: new FixtureFileKeyStore(stateRoot) };
  return undefined;
}

export interface HostDirectoryOptions {
  /** How it asks. By default over HTTPS, the control plane it was enrolled with. */
  ask?: AskDirectory;
  problem?: (reason: DirectoryProblem) => void;
  clock?: DirectoryClock;
  timing?: DirectoryRequestOptions["timing"];
}

/** Work that agents hand to this computer through Zeros. Without these options it asks for none. */
export interface HostHandoverOptions extends Pick<HandoverRequestsOptions, "problem" | "random" | "timing"> {
  /** How it asks. By default over HTTPS, the control plane it was enrolled with. */
  ask?: AskHandovers;
}

/** Builds the host's adapter and controller transport over an opened profile's host database. */
export function composeHostServices(
  profile: HostServeProfile & { desktopRoots?: readonly string[] },
  options: {
    hostId: string;
    profileId: string;
    access?: import("./workspace-access").HostAccessDirectory;
    directory?: HostDirectoryOptions;
    handovers?: HostHandoverOptions;
    createPort?: (repositories: HostRepositories, emit: (event: HostAgentEvent) => void,
      signer: import("@zeros/protocol/remote-pairing").RemoteDeviceSigner | null) => HostEnginePort;
    now?: () => number;
    deviceAdmission?: HostDeviceAdmissionOptions;
    diagnostic?: (entry: HostDiagnostic) => void;
  },
): ComposedHostServices {
  const now = options.now ?? Date.now;
  const db = profile.hostDb;
  const repositories = new HostRepositories(db, { profileRoot: profile.layout.root, desktopRoots: profile.desktopRoots ?? [] }, now);
  const sink: { adapter?: HostAdapter; transport?: RemoteHostTransport } = {};
  let directory: HostDirectory | null = null;
  const controllers = new HostControllers(db, { hostId: options.hostId, profileId: options.profileId }, {
    directory: () => directory,
    now, repositoryActive: repositoryId => repositories.isActive(repositoryId),
    derived: controllerId => attachment?.derived(controllerId),
    retired: repositoryId => repositories.isRetired(repositoryId),
  });
  // A missing or mismatched device key stops here, before anything listens.
  const signer = options.deviceAdmission ? hostDeviceSigner(db, options.deviceAdmission.store, now) : null;
  const pairings = signer ? new HostPairings({ controllers, hostKey: signer.publicKey, now }) : null;
  const attachment = pairings ? new DesktopAttachment({
    root: profile.layout.root, controllers, repositories, pairings, enrolled: options.deviceAdmission?.enrolled ?? null,
    inUse: controllerId => (sink.transport?.connected(controllerId) ?? 0) > 0 || sink.adapter?.hasTurnFor(controllerId) === true,
  }) : null;
  // Each device's sessions hear what it may do now, and its agents in a retired repository end: nobody could approve or stop them.
  repositories.onChange = named => {
    for (const controllerId of controllers.activeControllerIds()) controllers.accessChanged(controllerId);
    // `workspace.access` answers with it, so who has one of its workspaces open asks again.
    if (named) try {
      for (const { repositoryId, workspaceId } of bindings.list(options.hostId, options.profileId)) if (repositoryId === named) transport.workspaceChanged(workspaceId);
    } catch { /* A failed notification cannot undo the owner's choice. */ }
  };
  directory = signer ? HostDirectory.open({ db, identity: { hostId: options.hostId, profileId: options.profileId }, signer, devices: controllers, clock: options.directory?.clock,
    isolatedTerminal: forSpace => port.terminalIsolation?.(forSpace) ?? "none", isolatedRan: native => getWorkspaceMeta(native, ISOLATED_RAN) !== null,
    archived: native => bindings.archived(native) }) : null;
  // Its grants alone would say more than its people may do.
  if (!directory && db.prepare("SELECT 1 FROM host_directory").get()) throw new Error("An enrolled host serves only devices that prove their own key");
  const access = options.access ?? directory ?? undefined;
  const bindings = new HostWorkspaceBindings(db, now, reservation => directory?.reserved(reservation));
  const ledger = new HostReceiptLedger(db, profile.bootId);
  const port = (options.createPort ?? ((repos, emit) => new RealHostEnginePort(repos, emit, now)))(
    repositories, event => sink.adapter?.onAgentEvent(event), signer,
  );
  const detector = access && port instanceof RealHostEnginePort ? port.scriptDetector ?? new HostCredentialTripwire() : undefined;
  detector?.useRuntime?.(profile.layout.runtimeDir);
  const installation = runningInstallation();
  const update = installation ? new HostUpdate({
    installation, idle: () => !!sink.adapter?.idleForUpdate(), own: () => access?.machine?.kind === "personal", quiet: async () => await sink.adapter?.quietForUpdate() ?? false, managed: updaterManages(installation.root, profile.layout.root), start: () => startUpdater(installation.root),
  }) : undefined;
  const spaces = port instanceof RealHostEnginePort ? port.spaces : undefined, scripts = detector && new HostScripts(detector, spaces);
  // Not on Windows yet.
  const previews = scripts && portSystem() ? new HostPreviews(new PreviewShare(profile.layout.root, now)) : undefined;
  if (previews) previews.spaces = spaces ?? null;
  const fromServer = directory && signer && options.handovers ? { directory, signer, options: options.handovers } : null;
  const archives: HostArchives | undefined = port instanceof RealHostEnginePort ? new HostArchives({
    identity: { hostId: options.hostId, profileId: options.profileId }, bindings, checkouts: port.checkouts,
    end: native => adapter.endIn(native), endScripts: () => scripts?.endArchives(),
    inUse: native => adapter.hasTurnIn(native) || port.terminalsIn(native) || spaces?.uses(native) === true,
  }) : undefined;
  let heard = () => false;
  // Not on Windows yet.
  const github = directory && signer && port.useGithub && process.platform !== "win32" ? new HostGithub(new HostGithubStanding({
    db, signer, hostId: options.hostId, profileId: options.profileId, now, ask: askGithubAt(directory.origin, undefined, "github-use"),
    deviceKey: id => controllers.deviceKey(id), device: key => standingDevice(controllers.device(key), directory!), repositories: () => repositories.githubCheckouts(),
  }), { personal: () => directory!.machine?.kind === "personal", use: commands => { port.useGithub!(commands); if (scripts) scripts.github = commands; } }) : null;
  if (github && detector) github.standing.onAccess = (name, token) => detector.setSource?.(name, [token]);
  const adapter: HostAdapter = sink.adapter = new HostAdapter({
    update, archives,
    attachments: port instanceof RealHostEnginePort ? new HostAttachments(db, port.attachments, bindings, now) : undefined,
    hostId: options.hostId, profileId: options.profileId, ledger, bindings, port,
    scripts, previews,
    ...(access ? { access } : {}),
    github: directory && signer ? new HostGithubAccess({
      signer, deviceKey: id => controllers.deviceKey(id), project: id => repositories.github(id), ask: askGithubAt(directory.origin),
    }) : undefined,
    standing: github?.standing,
    grant: controllerId => controllers.grant(controllerId),
    noteMissing: (id, consent) => controllers.noteMissing(id, consent),
    workspaceScope: controllerId => controllers.workspaceScope(controllerId),
    publish: (scope, event, routing) => sink.transport?.publish(scope, event, routing),
    streamView: (scope, workspaceId, chatId, count) => sink.transport?.streamView(scope, workspaceId, chatId, count) ?? "standard",
    showsQuestions: may => sink.transport?.showsQuestions(may) ?? null,
    now, diskFull: () => diskFull(profile.layout.root),
    transcript: new HostTranscript(db, now, new SqliteTranscriptSenders(db)), rewinds: new HostRewinds(db, new SqliteTranscriptSenders(db), now),
    promptStore: new SqlitePromptStore(db), handovers: new HostHandovers(db), automation: new HostAutomationChoices(db), personModes: new HostPersonModes(db), keptApprovals: new HostKeptApprovals(db, now), handouts: new HostHandouts(), sentWork: new HostSentWork(db), fromServer: !!fromServer, heardFromServer: () => heard(),
    fixtureEdits: new HostFixtureEdits(db, now),
    ...(options.diagnostic ? { diagnostic: options.diagnostic } : {}),
  });
  const transport = sink.transport = new RemoteHostTransport({
    hostId: options.hostId, profileId: options.profileId, bootId: profile.bootId,
    runtimeDir: profile.layout.runtimeDir,
    connectionChanged: (id, connected) => port.terminalConnection?.(id, connected),
    authority: controllerAuthority(controllers), directory: directory ?? undefined,
    adapter,
    repositoryApproved: repositoryId => port.repositoryApproved(repositoryId),
    binding: workspaceId => bindings.get(workspaceId),
    now,
    ...(signer && pairings ? {
      admission: {
        kind: "device" as const, signer, pairings,
        relay: options.deviceAdmission?.relay?.(controllers, signer),
        ...(options.deviceAdmission?.nonce ? { nonce: options.deviceAdmission.nonce } : {}),
      },
    } : {}),
  });
  bindings.onChange = (workspaceId, everybody) => {
    adapter.workspaceChanged();
    if (directory) try {
      const binding = bindings.get(workspaceId);
      transport.workspaceChanged(workspaceId, binding && !everybody ? bindings.creator(binding) : undefined);
    } catch { /* A failed notification cannot undo a committed workspace change. */ }
  };
  // An agent ends with the access it ran under: after a change took that, nobody could approve, answer or stop it.
  // Deferred, so every device a new directory changes is told before any of their turns ends.
  controllers.onChange(controllerId => void Promise.resolve().then(() => adapter.endTurnsWithoutAccess(controllerId)).catch(() => undefined));
  // The updater runs without this host, so it finds the answer in the profile.
  const updates = () => {
    try { keepUpdatesOff(profile.layout.root, directory?.updatesItself === false); }
    catch { console.error("This host could not save whether it may update by itself. Check its free space and permissions."); }
  };
  updates();
  controllers.onChange(() => void github?.changed());
  if (directory) directory.onTaken = () => {
    updates();
    void github?.changed();
    // The new list decides already, and refuses what can't be ended here. Everything else about it goes on.
    try { adapter.elsewhereChecked(); }
    catch { console.error("This host could not end what waits here from agents elsewhere. Check its free space and permissions."); }
  };
  if (directory) directory.onRenewed = () => transport.accessRenewed();
  if (directory) directory.onChange = changed => { for (const controllerId of changed) controllers.accessChanged(controllerId); };
  if (spaces && port instanceof RealHostEnginePort) {
    const changed = () => { for (const controllerId of controllers.activeControllerIds()) controllers.accessChanged(controllerId); };
    spaces.onState = changed;
    void spaces.look();
    spaces.beforeOpen = async native => {
      // From here on nothing of this workspace runs outside of a space, and what does so already ends first.
      if (getWorkspaceMeta(native, ISOLATED_RAN) === null) {
        setWorkspaceMeta(native, ISOLATED_RAN, new Date(now()).toISOString());
        changed();
        for (const row of bindings.list(options.hostId, options.profileId)) if (row.nativeWorkspaceId === native) transport.workspaceChanged(row.workspaceId);
      }
      await port.endAgentsIn(native);
      for (let look = 0; scripts?.outsideIn(native) || port.terminalsIn(native, true) || adapter.runsAgentIn(native); look++) {
        if (look === 100) throw new SpaceUnavailable("Something from before still runs in this workspace. Try again in a moment.");
        await new Promise(done => setTimeout(done, 100));
      }
    };
    spaces.forgetAllBut(new Set(listWorkspaces().map(row => row.id)));
  }
  const workspaces = port instanceof RealHostEnginePort ? new HostWorkspaceAdmin({
    bindings, identity: { hostId: options.hostId, profileId: options.profileId }, port,
    inUse: native => adapter.hasTurnIn(native) || port.terminalsIn(native) || archives?.busyIn(native) === true,
    endCommands: native => port.endAgentsIn(native),
  }) : null;
  const enrollment = new HostEnrollments(db, now, directory);
  enrollment.onChanged = () => { directory?.dropLostShares(); for (const controllerId of controllers.activeControllerIds()) controllers.accessChanged(controllerId); };
  const inbox = fromServer && new ServerHandovers(db, { adapter, controllers }, now);
  const handoverRequests = fromServer && inbox && new HandoverRequests(
    inbox,
    fromServer.options.ask ?? askHandoversAt(fromServer.directory.origin), (context, value) => hostSigned(fromServer.signer, context, value),
    { ...fromServer.options, identity: { hostId: options.hostId, profileId: options.profileId }, takes: () => adapter.takesHandovers(), clock: () => options.directory?.clock?.wall() ?? now() },
  );
  if (inbox && handoverRequests) {
    heard = () => handoverRequests.heard;
    adapter.onHandoversEnd = (reason, handoverIds) => {
      // Even when its questions to Zeros can't end, what waits here does.
      try { if (inbox.end(reason, handoverIds)) handoverRequests.askNow(); }
      catch { handoverRequests.broken(); }
    };
    adapter.watchHandovers(handoverId => { if (inbox.refresh(handoverId)) handoverRequests.askNow(); });
    inbox.onChange = () => handoverRequests.askNow();
  }
  if (directory && handoverRequests) {
    // What waited because this host couldn't tell who may do what.
    const renewed = directory.onRenewed;
    directory.onRenewed = () => { renewed(); handoverRequests.askNow(); };
  }
  const names = port instanceof RealHostEnginePort ? watchNames(() => workspaceNames("id"), native => {
    for (const { nativeWorkspaceId, workspaceId } of bindings.list(options.hostId, options.profileId)) if (nativeWorkspaceId === native) transport.workspaceChanged(workspaceId);
  }) : undefined;
  return {
    adapter, transport, controllers, repositories, port, pairings, update, names, github,
    directoryRequests: directory ? new DirectoryRequests(directory, options.directory?.ask ?? askDirectoryAt(directory.origin), { ...options.directory, chat: transport }) : null,
    handoverRequests: handoverRequests || null,
    admin: createHostAdmin({ controllers, repositories, pairings, workspaces, attachment, enrollment }),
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
  expectRoot?: { dev: bigint; ino: bigint };
  root: string; hostId?: string; profileId?: string;
  createPort?: (repositories: HostRepositories, emit: (event: HostAgentEvent) => void,
      signer: import("@zeros/protocol/remote-pairing").RemoteDeviceSigner | null) => HostEnginePort;
  /** Device-key admission; by default resolved from the profile and the dev flag. */
  deviceAdmission?: (stateRoot: string, db: Database.Database) => HostDeviceAdmissionOptions | undefined;
  directory?: HostDirectoryOptions;
  /** For an enrolled host: it asks Zeros for work that agents hand to it, and Zeros' own switch decides whether any comes. */
  handovers?: HostHandoverOptions;
  mayAdmit?: () => Promise<void>;
  /** The host's own log of why operations failed (never sent to controllers). */
  diagnostic?: (entry: HostDiagnostic) => void;
}): HostServeSteps<ServedHostProfile, ComposedHostServices> {
  return {
    // Until here a new version of Zeros can still be undone, with everything it wrote.
    beforeWork: profile => { removePrivateFile(profile.layout.root, UPDATE_WAIT); },
    mayAdmit: options.mayAdmit,
    openProfile: () => {
      const profile = openHostProfile({ root: options.root }, { expectRoot: options.expectRoot });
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
    endEarlierCommands: async profile => {
      await endEarlierCommands(profile.identity.profileId, profile.layout.runtimeDir);
      // For its log. Somebody who starts it by hand can do nothing about it.
      openHostGroups(line => { if (!process.stderr.isTTY) console.error(line); });
    },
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
      createPort: options.createPort,
      deviceAdmission: options.deviceAdmission
        ? options.deviceAdmission(profile.layout.stateRoot, profile.hostDb)
        : resolveHostAdmission(profile.hostDb, profile.layout.stateRoot),
      directory: options.directory,
      ...(options.handovers ? { handovers: options.handovers } : {}),
      ...(options.diagnostic ? { diagnostic: options.diagnostic } : {}),
    }),
  };
}
