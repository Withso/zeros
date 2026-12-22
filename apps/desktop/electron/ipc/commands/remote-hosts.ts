import { installedDevProfile } from "../../../shared/installed-dev-profile";
import { githubDialog } from "../../remote-hosts/github-dialog";
import { z } from "zod";
import { applicationController } from "../../remote-hosts/application-controller";
import { RelayInvitationSchema } from "@zeros/protocol/relay/pairing";
import { localDevicesAt } from "../../remote-hosts/local-attachment";
import { localProfileRoot } from "../../remote-hosts/local-carrier";
import { watchDeviceConsent } from "../../../src/engine/host/admin-channel";
import { powerMonitor, type IpcMainInvokeEvent, type WebContents } from "electron";
import { RemoteDestinationSchema, remoteOperationDestination } from "@zeros/protocol/remote-host";
import { REMOTE_OPERATION_CATALOG_READ } from "@zeros/protocol/remote-operation-catalog";
import type { CommandHandler } from "../router";
import { getMainWindow, IPC_EVENT_CHANNEL, type ZerosEventEnvelope } from "../events";
import {
  getSessionUserForMain, getValidAccessTokenForMain, onBeforeMainSignOut, onMainAuthSessionChanged, onMainAuthSessionRetired, onMainSignOutFailed,
} from "./auth-session";
import { IS_LOCAL_DEVELOPMENT, IS_PACKAGED } from "../../runtime-mode";
import { controlPlaneBaseUrl, resolveWorkOSDesktopAccount } from "../../workos-desktop-account";
import { controlPlaneFetch } from "../../control-plane-fetch";
import { DeviceRegistrations, machineRequest } from "../../remote-hosts/device-registration";
import { RemoteHostsEntitlements } from "../../remote-hosts/entitlement";
import { HOST_OPERATION_PARAMS, HOST_READ_PARAMS } from "../../../src/engine/host/operation-params";
import { RemoteAnswerResponseSchema, RemoteAnswerSchema } from "../../remote-hosts/controller";
import { SAVED_WORKSPACE_LIMIT, SavedNamesSchema, SavedPageSchema, SavedWorkspaceSchema } from "../../remote-hosts/workspace-storage";
import type { RemoteHostController } from "../../remote-hosts/controller";
import {
  RemoteHostsService, type RemoteHostsAuthorizer, type RemoteHostsCaller, type RemoteHostsEvent, type RemoteHostsIdentity, type RemoteHostsOwner,
} from "../../remote-hosts/service";
import { RemoteNotices, type RemoteNoticeSink } from "../../remote-hosts/notices";
import { SSH_PIN_ALGORITHMS, sshHostKeyValid } from "../../remote-hosts/ssh-carrier";
import {
  readSshIdentity, SSH_HOST_PATTERN, systemSshHostScanner, type SshHostScanner, type SshIdentityResult,
} from "../../remote-hosts/ssh-enrollment";

/**
 * `remote_hosts_*`: a window's only way to a remote host. Main identifies
 * each command's sender itself (its web contents, the document it has loaded
 * and whether it is the app window's top frame) and the service admits only
 * the owner it entitled. Arguments are checked strictly, against the same
 * operation and read schemas the host admits, before anything else happens.
 * Entitlement comes from the account's `/v1/me` staff role, read once per
 * account session in main. Only explicitly configured Dev builds supply a controller.
 */
export const REMOTE_HOSTS_EVENT = "remote-hosts";

/** Main's count of documents each web contents committed; moved on when a main-frame navigation commits, or the contents end. */
const documents = new Map<number, number>();
/**
 * Contents with a main-frame navigation started and not yet committed or
 * stopped. The outgoing document still runs then and can still send: it is
 * never the app window, so it cannot admit itself again for its replacement.
 */
const navigating = new Set<number>();
/** Cross-document main-frame navigations each web contents started, committed or not. */
const navigations = new Map<number, number>();
const tracked = new WeakSet<WebContents>();
let service: RemoteHostsService;

/** Events go to the owner's document and nowhere else: not broadcast, not buffered for a later window. */
function sendToOwner(owner: RemoteHostsOwner, event: RemoteHostsEvent): void {
  sendOwnerEvent(owner, { name: REMOTE_HOSTS_EVENT, payload: event });
}

function sendOwnerEvent(owner: RemoteHostsOwner, envelope: ZerosEventEnvelope): void {
  const contents = getMainWindow()?.webContents;
  if (!contents || contents.isDestroyed() || contents.id !== owner.contents || (documents.get(owner.contents) ?? 0) !== owner.document) return;
  contents.send(IPC_EVENT_CHANNEL, envelope);
}

/** The account and session main holds; null when signed out (and always in the account-free Local development launch). */
function signedInIdentity(): RemoteHostsIdentity | null {
  const user = getSessionUserForMain();
  return user ? { account: user.accountId, session: user.sessionId } : null;
}

/** The `/v1/me` staff role for main's active session, read once per account session. */
async function lookupAccount(): Promise<{ accountId: string; staffRole: string | null }> {
  const token = await getValidAccessTokenForMain();
  if (!token) throw new Error("signed out");
  return resolveWorkOSDesktopAccount(token, controlPlaneFetch);
}

let entitlements = new RemoteHostsEntitlements({ lookup: lookupAccount, api: () => controlPlaneBaseUrl() });
/** How the service learns the signed-in identity; the Local development fixture replaces it. */
let identity: () => RemoteHostsIdentity | null = signedInIdentity;

/** The system's SSH steps: `ssh-keyscan` and the owner's `.pub` file. Only the signed-in service gets them, never a fixture. */
const systemSsh = { scanSshHost: systemSshHostScanner(), readSshIdentity };

/** Lets Zeros know this device for the enrolled computers it is paired with, as the account main holds. */
const registrations = new DeviceRegistrations({
  identity: signedInIdentity, request: machineRequest({ token: getValidAccessTokenForMain, base: controlPlaneBaseUrl, fetch: controlPlaneFetch }),
});

let noticeSink: RemoteNoticeSink | null = null;
/** Where alerts are shown, once the app has a notification center. */
export function showRemoteNotices(sink: RemoteNoticeSink): void { noticeSink = sink; }
const notices = new RemoteNotices({ show: notice => noticeSink?.show(notice), close: prefix => noticeSink?.close(prefix) });

service = new RemoteHostsService({
  consent: process.platform === "darwin" ? {
    devices: localDevicesAt(),
    unlocked: () => !!signedInIdentity() && ["active", "idle"].includes(powerMonitor.getSystemIdleState(1)),
    async watch(host, signal, ask) {
      const profile = localProfileRoot(host.profileId);
      if (profile) await watchDeviceConsent(profile, host, signal, ask);
    },
    present: (owner, payload) => sendOwnerEvent(owner, { name: "machine-permission", payload }),
  } : undefined,
  controller: applicationController, authorizer: entitlements, identity: () => identity(), emit: sendToOwner, registrations, notices, ...systemSsh,
});

let authWired = false;
/**
 * An account or session change ends an admission that is no longer main's;
 * retiring the owner's own session ends it, a parked account's does not; a
 * sign-out ends it before it starts and keeps it off until it finished.
 * Each forgets the entitlement. Registered once, on first use.
 */
function wireAuth(): void {
  if (authWired) return;
  authWired = true;
  onMainAuthSessionChanged(() => {
    entitlements.invalidate();
    service.accountChanged();
    if (ownMac && !sameIdentityOf(signedInIdentity(), ownMac.owner)) void endOwnMac();
  });
  onMainAuthSessionRetired(retired => {
    const identity = { account: retired.accountId, session: retired.sessionId };
    // Only that session's role is forgotten: a parked account retiring leaves the active one's role, and any read of it, alone.
    entitlements.invalidateFor(identity);
    service.sessionRetired(identity);
  });
  let signingOut: RemoteHostsIdentity | null = null;
  onBeforeMainSignOut(async () => {
    signingOut = identity();
    entitlements.invalidate();
    service.signingOut();
    await endOwnMac();
  });
  onMainSignOutFailed(() => {
    // That same session is still held: the block ends, and the next enable reads its role afresh.
    const attempt = signingOut;
    signingOut = null;
    if (attempt) service.signOutFailed(attempt);
  });
}

/** Moved on by every authorization change: only the newest one's read decides. */
let authorizationChanges = 0;
/**
 * Waits before each new read after a read that failed (a network error is
 * not a removed role). Commands stay held throughout; the admission ends only
 * once the role is read and no longer entitles it, or every retry failed.
 */
let authorizationRetryDelaysMs: readonly number[] = [2_000, 10_000, 30_000];
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** This Mac woke, was unlocked or has its network back. */
export function remoteHostsReachable(): void {
  service.reconnect();
}

/**
 * The account's authorization may have changed (`account.authorization_changed`,
 * or the security monitor's reconciliation found the account's revision
 * moved): the entitlement is forgotten. With the feature off nothing more
 * happens; the next turn-on reads it afresh. With it on, the owner's commands
 * and host events stop at once and resume only after the newest read says
 * the same account session is still entitled; otherwise the admission ends.
 */
export async function remoteHostsAuthorizationChanged(): Promise<void> {
  const change = ++authorizationChanges;
  entitlements.invalidate();
  const suspension = service.suspend();
  if (suspension === null) return;
  const current = identity();
  try {
    if (current && service.authorizer === entitlements) {
      await entitlements.ensure(current);
      for (const delay of authorizationRetryDelaysMs) {
        if (entitlements.decided(current) || change !== authorizationChanges || !service.suspendedBy(suspension)) break;
        await wait(delay);
        // A gate-off, an owner change or a newer change ended this wait: nothing more is read for it.
        if (change !== authorizationChanges || !service.suspendedBy(suspension) || !sameIdentityOf(identity(), current)) break;
        await entitlements.ensure(current);
      }
    }
  } finally {
    // A newer change took over the suspension with its own token; this read no longer decides.
    if (change === authorizationChanges) service.resume(suspension);
  }
}

/**
 * The security monitor's signals that the account's authorization may have
 * changed: the event itself, or a reconciliation snapshot whose account
 * revision moved, which recovers an event the stream missed. A snapshot that
 * changed only in organization or workspace data is not one.
 */
function sameIdentityOf(a: RemoteHostsIdentity | null, b: RemoteHostsIdentity): boolean {
  return !!a && a.account === b.account && a.session === b.session;
}

export function remoteHostsAuthorizationSignal(name: string, payload: unknown): boolean {
  if (name !== "auth-security-event" || typeof payload !== "object" || payload === null) return false;
  const { kind, accountRevisionChanged } = payload as { kind?: unknown; accountRevisionChanged?: unknown };
  return kind === "account.authorization_changed" || (kind === "snapshot.changed" && accountRevisionChanged === true);
}

/**
 * The account-free Local development proof: a fixture identity, authorizer
 * and controller stand in for sign-in, entitlement and live admission. Only
 * the unpackaged Local development launch accepts it. Its SSH steps are the
 * fixture's own: the system scanner and the owner's real identity files are
 * never handed to it, and a step the fixture does not provide is refused.
 */
export function installRemoteHostsLocalFixture(fixture: {
  identity: RemoteHostsIdentity;
  authorizer: RemoteHostsAuthorizer;
  controller: (account: string) => RemoteHostController | null;
  scanSshHost?: SshHostScanner;
  readSshIdentity?: (file: string) => SshIdentityResult;
}): void {
  if (!IS_LOCAL_DEVELOPMENT || IS_PACKAGED) throw new Error("Remote host fixtures run only in the Local development launch.");
  identity = () => fixture.identity;
  service = new RemoteHostsService({
    controller: fixture.controller, authorizer: fixture.authorizer, identity: () => fixture.identity, emit: sendToOwner,
    ...(fixture.scanSshHost ? { scanSshHost: fixture.scanSshHost } : {}),
    ...(fixture.readSshIdentity ? { readSshIdentity: fixture.readSshIdentity } : {}),
  });
}

/** Tests swap in a service built over fixtures. */
export function setRemoteHostsServiceForTests(next: RemoteHostsService): void {
  service = next;
}

/** Tests swap the entitlement lookup, and build the production service's event delivery and identity. */
export const remoteHostsForTests = {
  sendToOwner,
  identity: signedInIdentity,
  setAuthorizationRetryDelays(next: readonly number[]) {
    authorizationRetryDelaysMs = next;
  },
  setEntitlements(next: RemoteHostsEntitlements, controller: (account: string) => RemoteHostController | null = () => null) {
    entitlements = next;
    service = new RemoteHostsService({ controller, authorizer: next, identity: () => identity(), emit: sendToOwner, ...systemSsh });
  },
};

function track(contents: WebContents): void {
  if (tracked.has(contents)) return;
  tracked.add(contents);
  const id = contents.id;
  documents.set(id, documents.get(id) ?? 0);
  const ended = () => {
    // Moved on first: a command arriving from the next document is never the old owner.
    documents.set(id, (documents.get(id) ?? 0) + 1);
    service.contentsEnded(id);
  };
  contents.on("did-start-navigation", details => {
    if (!details.isMainFrame || details.isSameDocument) return;
    // Moved on as a cross-document navigation starts, even one that never commits: an enable sent before it needs sending again.
    navigations.set(id, (navigations.get(id) ?? 0) + 1);
    // The admission ends as the navigation starts; the document number moves only when the next one commits.
    navigating.add(id);
    service.contentsEnded(id);
  });
  contents.on("did-navigate", () => {
    navigating.delete(id);
    ended();
  });
  // A navigation that never committed (stopped, failed, a download): the outgoing document stays, and must enable again.
  contents.on("did-stop-loading", () => navigating.delete(id));
  contents.on("render-process-gone", ended);
  contents.once("destroyed", () => {
    ended();
    navigating.delete(id);
    documents.delete(id);
    navigations.delete(id);
  });
}

/** The sender as main sees it. */
function callerOf(event: IpcMainInvokeEvent): RemoteHostsCaller {
  wireAuth();
  const sender = event.sender;
  track(sender);
  const window = getMainWindow();
  const appWindow = !!window && window.webContents === sender && !!event.senderFrame && event.senderFrame === sender.mainFrame &&
    !navigating.has(sender.id);
  return { contents: sender.id, document: documents.get(sender.id) ?? 0, appWindow };
}

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const operationNames = Object.keys(HOST_OPERATION_PARAMS) as [keyof typeof HOST_OPERATION_PARAMS, ...Array<keyof typeof HOST_OPERATION_PARAMS>];
const readNames = Object.keys(HOST_READ_PARAMS) as [keyof typeof HOST_READ_PARAMS, ...Array<keyof typeof HOST_READ_PARAMS>];

const FeatureArgs = z.object({ enabled: z.boolean() }).strict();
const NoArgs = z.union([z.undefined(), z.object({}).strict()]);
const HostArgs = z.object({ hostId: uuid }).strict();
// Parameters are required and checked with the host's own schema: nothing is defaulted, so null never becomes {}.
const OperateArgs = z.object({
  hostId: uuid, operation: z.enum(operationNames), destination: RemoteDestinationSchema, params: z.unknown(),
}).strict().superRefine((args, context) => {
  if (args.destination.kind !== remoteOperationDestination(args.operation)) context.addIssue({ code: "custom", message: "destination" });
  if (!HOST_OPERATION_PARAMS[args.operation].safeParse(args.params).success) context.addIssue({ code: "custom", message: "params" });
});
/** Of the host itself, which answers it outside its table of reads. */
const CatalogArgs = z.strictObject({ hostId: uuid, operation: z.literal(REMOTE_OPERATION_CATALOG_READ), params: z.strictObject({}) });
const ReadArgs = z.object({
  hostId: uuid, operation: z.enum(readNames), destination: RemoteDestinationSchema.optional(), params: z.record(z.string(), z.unknown()),
}).strict().superRefine((args, context) => {
  const listed = args.operation === "workspace.list" || args.operation === "agents.list";
  if (listed ? args.destination !== undefined : args.destination?.kind !== "workspace") context.addIssue({ code: "custom", message: "destination" });
  if (!HOST_READ_PARAMS[args.operation].safeParse(args.params).success) context.addIssue({ code: "custom", message: "params" });
});
const WorkspaceArgs = z.object({ hostId: uuid, workspaceId: uuid }).strict();
const PromptParams = HOST_OPERATION_PARAMS.AGENT_PROMPT.shape;
const PromptsArgs = z.strictObject({ ...WorkspaceArgs.shape, chatId: uuid, action: z.discriminatedUnion("do", [
  z.strictObject({ do: z.literal("list") }),
  z.strictObject({ do: z.literal("save"), operationId: uuid, text: PromptParams.prompt, modeId: PromptParams.modeId, modelId: PromptParams.modelId }),
  z.strictObject({ do: z.enum(["cancel", "retry", "dismiss"]), operationId: uuid }),
]) });
const HistoryArgs = z.discriminatedUnion("do", [
  z.strictObject({ do: z.literal("keep"), on: z.boolean() }),
  z.strictObject({ do: z.literal("clear") }),
  z.strictObject({ do: z.literal("state") }),
  z.strictObject({ do: z.literal("list") }),
  z.strictObject({ do: z.literal("workspaces") }),
  z.strictObject({ do: z.literal("names"), hostId: uuid, workspaces: z.array(SavedWorkspaceSchema).max(SAVED_WORKSPACE_LIMIT) }),
  z.strictObject({ do: z.literal("read"), ...WorkspaceArgs.shape, chatId: uuid }),
  z.strictObject({
    do: z.literal("save"), ...WorkspaceArgs.shape, chatId: uuid,
    accessRevision: z.string().min(1).max(256), bindingGeneration: z.int().positive(), page: SavedPageSchema, names: SavedNamesSchema.optional(),
  }),
]);
const UncertainArgs = z.object({ hostId: uuid, operationId: uuid }).strict();
const AnswerArgs = z.object({ hostId: uuid, answer: RemoteAnswerSchema, response: RemoteAnswerResponseSchema }).strict();

// Add a Mac. Every SSH value reaches OpenSSH as one argument or one config value: nothing that could read as an option or a second value.
const sshHost = z.string().min(1).max(255).regex(SSH_HOST_PATTERN);
const sshPort = z.number().int().min(1).max(65_535);
const sshUser = z.string().min(1).max(64).regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/);
const publicKeyFile = z.string().min(5).max(1024).refine(value => value.startsWith("/") && value.endsWith(".pub") && !/[\0\n\r]/.test(value));
const SshPinArgs = z.object({ algorithm: z.enum(SSH_PIN_ALGORITHMS), key: z.string().max(256) }).strict()
  .refine(pin => sshHostKeyValid(pin.algorithm, pin.key));
const SshPairArgs = z.object({
  ssh: z.object({ user: sshUser, host: sshHost, port: sshPort, identityFile: publicKeyFile }).strict(),
  sshPin: SshPinArgs,
  // Printable text only: it is shown on the host's pairing review.
  controllerName: z.string().trim().min(1).max(64).refine(value => [...value].every(char => char >= " " && char !== "\u007f")),
}).strict();
const PairingArgs = z.object({ pairingId: uuid }).strict();
const PairingAnswerArgs = z.object({ pairingId: uuid, go: z.boolean() }).strict();
const pairingAlias = z.string().regex(/^zeros-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const PairArgs = z.union([
  SshPairArgs,
  z.strictObject({ carrier: z.literal("local"), profileId: uuid, controllerName: SshPairArgs.shape.controllerName }),
  z.strictObject({ carrier: z.literal("local"), discover: z.literal(true), controllerName: SshPairArgs.shape.controllerName }),
  z.strictObject({
    carrier: z.literal("relay"), controllerName: SshPairArgs.shape.controllerName,
    invitation: RelayInvitationSchema, source: z.enum(["copied-text", "qr"]),
    label: z.string().trim().min(1).max(253).refine(value => !/\p{Cc}/u.test(value)),
    pendingAlias: pairingAlias.optional(),
  }),
  z.strictObject({ carrier: z.literal("relay"), controllerName: SshPairArgs.shape.controllerName, resume: pairingAlias }),
]);
const RecoverArgs = z.object({ alias: pairingAlias, controllerId: uuid }).strict();
const AbandonArgs = z.object({ alias: pairingAlias }).strict();
const ScanArgs = z.object({ host: sshHost, port: sshPort }).strict();
const IdentityArgs = z.object({ identityFile: publicKeyFile }).strict();

function parsed<T>(schema: z.ZodType<T>, args: unknown): T {
  const result = schema.safeParse(args);
  if (!result.success) throw new Error("Invalid remote host request");
  return result.data;
}

export const remoteHostsFeature: CommandHandler = async (args, event) => {
  const { enabled } = parsed(FeatureArgs, args);
  const caller = callerOf(event);
  // Numbered on arrival: a gate-off or another request from the app window while this one waits supersedes it.
  const request = service.request(caller);
  if (!enabled) {
    const admitted = service.hosts(caller).enabled;
    const result = service.setEnabled(caller, false, request);
    if (admitted) await endOwnMac();
    return result;
  }
  const current = identity();
  const navigation = navigations.get(caller.contents) ?? 0;
  // Turning on may need the account session's one entitlement read (shared with every caller); the sender is checked again after it.
  if (caller.appWindow && current && service.authorizer === entitlements) await entitlements.ensure(current);
  const after = callerOf(event);
  if (after.document !== caller.document || after.appWindow !== caller.appWindow || (navigations.get(caller.contents) ?? 0) !== navigation) {
    return { enabled: false, reason: "not-authorized" };
  }
  const result = service.setEnabled(after, true, request);
  if (result.enabled && current && macOrigin() && !ownMac) void forMac(current).catch(() => undefined);
  return result;
};
declare const __ZEROS_INTERNAL_RELAY_TARGET__: { account?: { origin: string } } | undefined;
function macOrigin() {
  return installedDevProfile() && typeof __ZEROS_INTERNAL_RELAY_TARGET__ === "object" &&
    service.authorizer === entitlements ? __ZEROS_INTERNAL_RELAY_TARGET__?.account?.origin : undefined;
}

let ownMac: { owner: RemoteHostsIdentity; access: Promise<import("../../remote-hosts/mac-access").DesktopMacAccess> } | undefined;
async function endOwnMac() {
  const closing = ownMac;
  if (!closing) return;
  ownMac = undefined;
  try { await (await closing.access).disable(); } catch { /* The profile may already be closed. */ }
}

function forMac(owner: RemoteHostsIdentity) {
  const origin = macOrigin();
  if (!origin || !sameIdentityOf(signedInIdentity(), owner)) throw new Error("Unavailable");
  if (!ownMac) {
    const current = () => ownMac?.owner === owner && sameIdentityOf(signedInIdentity(), owner) && entitlements.entitled(owner);
    const access = import("../../remote-hosts/mac-desktop").then(module => module.macDesktop({
      owner, current, origin, base: controlPlaneBaseUrl(),
      request: machineRequest({ token: getValidAccessTokenForMain, base: controlPlaneBaseUrl, fetch: controlPlaneFetch }),
    }));
    ownMac = { owner, access };
  }
  return ownMac.access;
}

const macArgs = z.union([
  z.strictObject({ action: z.enum(["read", "enable", "disable", "outcome"]) }),
  z.strictObject({ action: z.literal("select"), selection: z.union([z.literal("all"), z.array(z.uuid()).max(1000)]) }),
]);

export const remoteHostsMacAccess: CommandHandler = (args, event) => {
  const request = parsed(macArgs, args), caller = callerOf(event);
  const owner = signedInIdentity(), window = getMainWindow();
  if (!macOrigin() || !owner || !window) return null;
  const current = () => {
    const view = service.hosts(caller);
    return caller.appWindow && window === getMainWindow() && !window.isDestroyed() && !navigating.has(caller.contents) &&
      documents.get(caller.contents) === caller.document && view.enabled && !view.revalidating &&
      sameIdentityOf(signedInIdentity(), owner) && entitlements.entitled(owner);
  };
  if (!current()) return null;
  return forMac(owner).then(async mac => {
    if (!current()) return null;
    if (request.action === "outcome") {
      const refused = await mac.outcome();
      return current() ? refused : null;
    }
    if (request.action === "enable") {
      const { askForMac } = await import("../../remote-hosts/mac-access");
      await mac.enable(() => askForMac(window, current));
    } else if (request.action === "disable") await mac.disable();
    else if (request.action === "select") await mac.select(request.selection);
    return current() ? mac.view() : null;
  });
};

export const remoteHostsList: CommandHandler = (args, event) => {
  parsed(NoArgs, args);
  return service.hosts(callerOf(event));
};
export const remoteHostsConnect: CommandHandler = (args, event) => {
  const { hostId } = parsed(HostArgs, args);
  return service.connect(callerOf(event), hostId);
};
export const remoteHostsDisconnect: CommandHandler = (args, event) => {
  const { hostId } = parsed(HostArgs, args);
  return service.disconnect(callerOf(event), hostId);
};
function githubQuestion(caller: RemoteHostsCaller) {
  const window = getMainWindow();
  if (!caller.appWindow || !window || window.webContents.id !== caller.contents) return undefined;
  const navigation = navigations.get(caller.contents);
  return githubDialog(window, () => getMainWindow() === window && !window.webContents.isDestroyed() &&
    !navigating.has(caller.contents) && navigations.get(caller.contents) === navigation &&
    documents.get(caller.contents) === caller.document);
}

export const remoteHostsOperate: CommandHandler = (args, event) => {
  const { hostId, operation, destination, params } = parsed(OperateArgs, args);
  const caller = callerOf(event);
  return service.operate(caller, hostId, operation, destination, params,
    operation === "git.push" || operation === "git.fetch" ? githubQuestion(caller) : undefined);
};
export const remoteHostsRead: CommandHandler = (args, event) => {
  const catalog = CatalogArgs.safeParse(args);
  if (catalog.success) return service.read(callerOf(event), catalog.data.hostId, catalog.data.operation, undefined, {});
  const { hostId, operation, destination, params } = parsed(ReadArgs, args);
  return service.read(callerOf(event), hostId, operation, destination, params);
};
export const remoteHostsOpenWorkspace: CommandHandler = (args, event) => {
  const { hostId, workspaceId } = parsed(WorkspaceArgs, args);
  return service.openWorkspace(callerOf(event), hostId, workspaceId);
};
export const remoteHostsPrompts: CommandHandler = (args, event) => {
  const { action, ...chat } = parsed(PromptsArgs, args);
  return service.devicePrompts(callerOf(event), chat, action);
};
export const remoteHostsHistory: CommandHandler = (args, event) => {
  const action = parsed(HistoryArgs, args), caller = callerOf(event);
  if (action.do === "keep") return service.keepHistory(caller, action.on);
  if (action.do === "clear") return service.clearHistory(caller);
  if (action.do === "state") return service.historyState(caller);
  if (action.do === "workspaces") return service.savedWorkspaces(caller);
  if (action.do === "names") return service.saveWorkspaces(caller, action.hostId, action.workspaces);
  if (action.do === "list") return service.savedChats(caller);
  const { do: kind, hostId, workspaceId, chatId } = action, chat = { hostId, workspaceId, chatId };
  return kind === "read" ? service.savedHistory(caller, chat) : service.saveHistory(caller, chat, action, action.page, action.names);
};
export const remoteHostsAnswer: CommandHandler = (args, event) => {
  const { hostId, answer, response } = parsed(AnswerArgs, args);
  return service.answer(callerOf(event), hostId, answer, response);
};
export const remoteHostsPending: CommandHandler = (args, event) => {
  const { hostId } = parsed(HostArgs, args);
  return service.pending(callerOf(event), hostId);
};

export const remoteHostsSshIdentity: CommandHandler = (args, event) => {
  const { identityFile } = parsed(IdentityArgs, args);
  return service.sshIdentity(callerOf(event), identityFile);
};
export const remoteHostsSshScan: CommandHandler = (args, event) => {
  const target = parsed(ScanArgs, args);
  return service.scanSshHost(callerOf(event), target);
};
export const remoteHostsPair: CommandHandler = (args, event) => {
  const request = parsed(PairArgs, args);
  return service.startPairing(callerOf(event), request);
};
const deviceChange = z.strictObject({ key: z.string().regex(/^[a-f0-9]{64}$/), consent: z.enum(["full-terminal", "untracked-files"]), allowed: z.boolean() });
export const remoteHostsLocalDevices: CommandHandler = (args, event) => {
  const request = parsed(z.union([deviceChange, z.strictObject({}).transform(() => undefined)]), args);
  return service.localDevices(callerOf(event), request);
};
export const remoteHostsConsentAnswer: CommandHandler = (args, event) => {
  const { id, allowed } = parsed(z.strictObject({ id: uuid, allowed: z.boolean() }), args);
  return service.answerConsent(callerOf(event), id, allowed);
};
export const remoteHostsPairAnswer: CommandHandler = (args, event) => {
  const { pairingId, go } = parsed(PairingAnswerArgs, args);
  return service.answerPairing(callerOf(event), pairingId, go);
};
export const remoteHostsPairCancel: CommandHandler = (args, event) => {
  const { pairingId } = parsed(PairingArgs, args);
  return service.cancelPairing(callerOf(event), pairingId);
};
export const remoteHostsPairings: CommandHandler = (args, event) => {
  parsed(NoArgs, args);
  return service.pairingState(callerOf(event));
};
export const remoteHostsPairRecover: CommandHandler = (args, event) => {
  const { alias, controllerId } = parsed(RecoverArgs, args);
  return service.recoverPairing(callerOf(event), alias, controllerId);
};
export const remoteHostsPairAbandon: CommandHandler = (args, event) => {
  const { alias } = parsed(AbandonArgs, args);
  return service.abandonPairing(callerOf(event), alias);
};
export const remoteHostsForget: CommandHandler = (args, event) => {
  const { hostId, pairing } = parsed(HostArgs.extend({ pairing: z.string().regex(/^[0-9a-f]{32}$/).optional() }), args);
  return service.forget(callerOf(event), hostId, pairing);
};

export const remoteHostsResync: CommandHandler = (args, event) => {
  const { hostId } = parsed(HostArgs, args);
  return service.resync(callerOf(event), hostId);
};
export const remoteHostsUncertain: CommandHandler = (args, event) => {
  const { hostId } = parsed(HostArgs, args);
  return service.uncertain(callerOf(event), hostId);
};
export const remoteHostsUncertainStatus: CommandHandler = (args, event) => {
  const { hostId, operationId } = parsed(UncertainArgs, args);
  return service.checkStatus(callerOf(event), hostId, operationId);
};
export const remoteHostsUncertainRetry: CommandHandler = (args, event) => {
  const { hostId, operationId } = parsed(UncertainArgs, args);
  const caller = callerOf(event);
  return service.retry(caller, hostId, operationId, githubQuestion(caller));
};
export const remoteHostsUncertainDismiss: CommandHandler = (args, event) => {
  const { hostId, operationId } = parsed(UncertainArgs, args);
  return service.dismiss(callerOf(event), hostId, operationId);
};
