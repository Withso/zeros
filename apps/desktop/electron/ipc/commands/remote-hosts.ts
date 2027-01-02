import { installedDevProfile } from "../../../shared/installed-dev-profile";
import { githubDialog } from "../../remote-hosts/github-dialog";
import { z } from "zod";
import { applicationController } from "../../remote-hosts/application-controller";
import { localDevicesAt } from "../../remote-hosts/local-attachment";
import { localProfileRoot } from "../../remote-hosts/local-carrier";
import { accountControllerRoot } from "../../remote-hosts/controller-identity";
import { clearLeftFiles, tidyAllPromptFiles } from "../../remote-hosts/prompt-files";
import { forgetSaved as forgetSavedIn } from "../../remote-hosts/workspace-storage";
import type { TabDownloads } from "../../browser/tab-downloads";
import { PageTabs } from "../../remote-hosts/page-tabs";
import { pageLooks, pageViews } from "../../remote-hosts/page-views";
import { RemotePages } from "../../remote-hosts/remote-pages";
import { watchDeviceConsent } from "../../../src/engine/host/admin-channel";
import { app, net, powerMonitor, type IpcMainInvokeEvent, type WebContents } from "electron";
import type { CommandHandler } from "../router";
import { normalizeBrowserViewBoundsForHost } from "../../browser/surface";
import { macMediaAccess } from "../iframe-frame-asks";
import { emitEvent, getMainWindow, IPC_EVENT_CHANNEL, type ZerosEventEnvelope } from "../events";
import {
  getSessionUserForMain, getValidAccessTokenForMain, listSignedInAccountsForMain, onBeforeMainSignOut, onMainAccountsLeft, onMainAuthSessionChanged, onMainAuthSessionRetired,
  onMainSignOutFailed,
} from "./auth-session";
import { IS_LOCAL_DEVELOPMENT, IS_PACKAGED } from "../../runtime-mode";
import { controlPlaneBaseUrl, resolveWorkOSDesktopAccount } from "../../workos-desktop-account";
import { controlPlaneFetch } from "../../control-plane-fetch";
import { DeviceRegistrations, machineRequest } from "../../remote-hosts/device-registration";
import { OwnComputerAdding } from "../../remote-hosts/adding-client";
import { OwnMachines } from "../../remote-hosts/own-machines";
import { LeavingAccount } from "../../remote-hosts/leaving-account";
import { RemoteHostsEntitlements } from "../../remote-hosts/entitlement";
import {
  AbandonArgs, AnswerArgs, CatalogArgs, ConsentAnswerArgs, FeatureArgs, FilesArgs, ForgetArgs, GithubArgs, HandoutArgs, HistoryArgs, HostArgs, IdentityArgs, LocalDevicesArgs, MacArgs, NoArgs, OperateArgs, PageArgs, PairArgs, PairingAnswerArgs, PairingArgs, PromptsArgs, ReadArgs, RecoverArgs, RemoveMachineArgs, ScanArgs, UncertainArgs, WatchArgs, WorkspaceArgs,
} from "./remote-hosts-args";
import type { RemoteHostController } from "../../remote-hosts/controller";
import {
  RemoteHostsService, type RemoteHostsAuthorizer, type RemoteHostsCaller, type RemoteHostsEvent, type RemoteHostsIdentity, type RemoteHostsOwner,
} from "../../remote-hosts/service";
import { RemoteNotices, type RemoteNoticeSink } from "../../remote-hosts/notices";
import { AgentHandoverControl, handoverAlways } from "../../remote-hosts/agent-handover-control";
import { CloudHandovers } from "../../remote-hosts/cloud-handovers";
import { HandoutCarrier } from "../../remote-hosts/handout-carrier";
import { GithubStandings } from "../../remote-hosts/github-standings";
import { ComputersFollow } from "../../remote-hosts/computers-follow";
import { CloudQuestions } from "../../remote-hosts/cloud-questions";
import { deviceIdFor, deviceNameFor } from "../../local-commands/device-identity";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { attachHandovers } from "../../sidecar";
import { isVersionNewer } from "../../updater";
import { getAppSetting, setAppSetting } from "./app";
import {
  readSshIdentity, systemSshHostScanner, type SshHostScanner, type SshIdentityResult,
} from "../../remote-hosts/ssh-enrollment";

/**
 * `remote_hosts_*`: a window's only way to a remote host. Main identifies
 * each command's sender itself (its web contents, the document it has loaded
 * and whether it is the app window's top frame) and the service admits only
 * the owner it entitled. Arguments are checked strictly, against the same
 * operation and read schemas the host admits, before anything else happens.
 * Whether the account may use computers comes from its `/v1/me`, read once per
 * account session in main. Only a build that controller-build.ts turned on supplies a controller.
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

function sendOwnerEvent(owner: Pick<RemoteHostsOwner, "contents" | "document">, envelope: ZerosEventEnvelope): void {
  const contents = getMainWindow()?.webContents;
  if (!contents || contents.isDestroyed() || contents.id !== owner.contents || (documents.get(owner.contents) ?? 0) !== owner.document) return;
  contents.send(IPC_EVENT_CHANNEL, envelope);
}

/** The account and session main holds; null when signed out (and always in the account-free Local development launch). */
function signedInIdentity(): RemoteHostsIdentity | null {
  const user = getSessionUserForMain();
  return user ? { account: user.accountId, session: user.sessionId } : null;
}

/** What `/v1/me` says for main's active session, read once per account session. */
async function lookupAccount(): Promise<{ accountId: string; remoteMachines: boolean }> {
  const token = await getValidAccessTokenForMain();
  if (!token) throw new Error("signed out");
  return resolveWorkOSDesktopAccount(token, controlPlaneFetch);
}

let entitlements = new RemoteHostsEntitlements({ lookup: lookupAccount, api: () => controlPlaneBaseUrl() });
/** How the service learns the signed-in identity; the Local development fixture replaces it. */
let identity: () => RemoteHostsIdentity | null = signedInIdentity;

/** The system's SSH steps: `ssh-keyscan` and the owner's `.pub` file. Only the signed-in service gets them, never a fixture. */
const systemSsh = { scanSshHost: systemSshHostScanner(), readSshIdentity };

/** Zeros' server, as the account main holds. */
const accountRequest = machineRequest({ token: getValidAccessTokenForMain, base: controlPlaneBaseUrl, fetch: controlPlaneFetch });
/** Lets Zeros know this device for the enrolled computers it is paired with, as the account main holds. */
const registrations = new DeviceRegistrations({
  identity: signedInIdentity, request: accountRequest,
});

const person = () => { const user = signedInIdentity() && getSessionUserForMain(); return user ? { accountId: user.accountId, name: user.name ?? null } : null; };
const handovers = new AgentHandoverControl({
  hosts: { list: () => service.handoverHosts().list(), takes: host => service.handoverHosts().takes(host), carries: host => service.handoverHosts().carries(host), findsModels: host => service.handoverHosts().findsModels(host), pending: host => service.handoverHosts().pending(host),
    operate: (...input) => service.handoverHosts().operate(...input), read: (...input) => service.handoverHosts().read(...input),
    status: (...input) => service.handoverHosts().status(...input) },
  person,
  computerId: accountId => deviceIdFor({ get: getAppSetting, set: setAppSetting }, accountId),
  cloud: new CloudHandovers(accountRequest, on => handovers.results(on)), entitled: () => { const owner = signedInIdentity(); return !!owner && entitlements.entitled(owner); }, any: (any, results) => handoverPipe.any(any, results),
  write: line => handoverPipe.write(line),
});
const handoverPipe = attachHandovers(message => { void handovers.receive(message); });
/** Work that agents on a connected computer hand to another one through this app. */
const handouts = new HandoutCarrier({
  control: handovers, person, hosts: { list: () => service.handoverHosts().list(), read: (...input) => service.handoverHosts().read(...input) },
  offers: host => service.handoverHosts().asks(host), dates: host => service.handoverHosts().dates(host), owners: () => service.handoverHosts().owners(),
  cards: { show: card => service.handoutCards.show(card), goOn: question => service.handoutCards.goOn(question), over: askId => service.handoutCards.over(askId) },
  log: line => console.warn(`[remote-hosts] ${line}`),
});

const cloudQuestions = new CloudQuestions({
  seat: () => service.cloudSeat(), request: accountRequest, sign: (...input) => service.signHandover(...input), changed: () => service.tellHandouts(),
  always: handover => handoverAlways(service.handoverHosts(), handover, "server"),
});
/** The app's stream to Zeros says that something waits for this person, or it opened. */
export function remoteQuestionsHeard(opened: boolean): void {
  cloudQuestions.heard(opened);
  if (opened) goOnLeaving();
}

/** GitHub for programs on the person's own computers. */
const github = new GithubStandings({
  hosts: { connected: () => service.githubHosts().connected(), show: host => service.githubHosts().show(host), allow: (...input) => service.githubHosts().allow(...input),
    agreed: (...input) => service.githubHosts().agreed(...input) },
  request: async (...request) => {
    const owner = signedInIdentity(), reply = await accountRequest(...request);
    if (!owner || !sameIdentityOf(signedInIdentity(), owner)) throw new Error("signed out");
    return reply;
  },
  ask: () => { const window = getMainWindow(); return githubDialog(window, () => getMainWindow() === window); },
});

const follow = new ComputersFollow({
  hosts: { connected: () => service.followHosts().connected(), show: host => service.followHosts().show(host), follow: host => service.followHosts().follow(host) },
  app: () => app.getVersion(), newer: isVersionNewer,
});

let noticeSink: RemoteNoticeSink | null = null;
/** Where alerts are shown, once the app has a notification center. */
export function showRemoteNotices(sink: RemoteNoticeSink): void { noticeSink = sink; }
const notices = new RemoteNotices({ show: notice => noticeSink?.show(notice), close: (prefix, about) => noticeSink?.close(prefix, about) });

let downloads: TabDownloads | null = null;
/** Before a window can open a page. */
export function askForRemoteDownloads(tabs: TabDownloads): void { downloads = tabs; }
/** Pages that run on the person's computers, each in a session of its own. */
const pages = new RemotePages({ ...pageViews, line: (account, hostId) => service.pageLine(account, hostId) });
const tabs = new PageTabs({
  pages, ...pageLooks(getMainWindow), media: macMediaAccess(), downloads: () => downloads,
  closedOff: ({ account }, hostId, workspaceId) => service.closedOff(account, hostId, workspaceId),
  allowed: ({ account }, hostId, workspaceId) => service.mayOpenPages(account, hostId, workspaceId),
  tell: (owner, name, payload) => sendOwnerEvent(owner, { name, payload }),
});
/** At the app's start, before a window: what a page kept and had to go with its computer or its account goes now at the latest. */
export function sweepRemotePages(): void {
  try { pages.sweep(); } catch { console.warn("[remote-pages] What pages of a removed computer kept couldn't be cleared. The next start tries again"); }
}

service = new RemoteHostsService({
  online: () => net.isOnline(),
  pages: { clear: (...what) => { tabs.forget(...what); pages.clear(...what); }, keep: (...what) => pages.keep(...what), leave: signedOut => tabs.leave(signedOut), moved: (...where) => tabs.moved(...where) },
  ownComputers: () => { const owner = signedInIdentity(); return owner && machinesOf(owner).adding; },
  consent: process.platform === "darwin" ? {
    devices: localDevicesAt(),
    unlocked: () => !!signedInIdentity() && ["active", "idle"].includes(powerMonitor.getSystemIdleState(1)),
    async watch(host, signal, ask) {
      const profile = localProfileRoot(host.profileId);
      if (profile) await watchDeviceConsent(profile, host, signal, ask);
    },
    present: (owner, payload) => sendOwnerEvent(owner, { name: "machine-permission", payload }),
  } : undefined,
  deviceName: () => deviceNameFor({ get: getAppSetting, set: setAppSetting }),
  controller: applicationController, authorizer: entitlements, identity: () => identity(), emit: sendToOwner, registrations, notices, handouts, cloudQuestions, github, follow,
  handedOn: { ended: (hostId, workspaceId, chatId) => handoverPipe.ended(remoteScopedId({ hostId, workspaceId }, chatId)), back: hostId => handoverPipe.back(hostId) },
  hostsChanged: any => { void handovers.reaches(any); }, ...systemSsh,
  signedIn: account => listSignedInAccountsForMain().some(entry => entry.accountId === account),
  // Every build: a sign-out also clears what an earlier build with other computers left there.
  forgetSaved: account => {
    if (!app.isReady()) return;
    try { tabs.forget(account); pages.clear(account); } finally { forgetSavedIn(accountControllerRoot(app.getPath("userData"), account), account); }
  },
});

// Not in wireAuth: a Mac that was signed out from elsewhere hears it at its next start, before a window asks for any computer.
onMainAuthSessionRetired(({ accountId }) => service.forgetSavedOf(accountId));

/** Runs over the files of waiting messages, which have no other copy. What can't be removed is left to the next time. */
function overFiles(work: (userData: string) => void): void {
  try { work(app.getPath("userData")); }
  catch { console.warn("[remote-hosts] Files of waiting messages could not be removed"); }
}
// Every build, as above. A sign-in that only ran out keeps its files. The window drops what was picked in Create in the same way.
onMainAccountsLeft(left => {
  overFiles(userData => clearLeftFiles(userData, left));
  emitEvent("message-files-left", left);
});
/** Every account's files that waited for a month: now, then once a day. */
export function tidyMessageFiles(): void {
  overFiles(tidyAllPromptFiles);
  setInterval(() => overFiles(tidyAllPromptFiles), 24 * 60 * 60_000).unref?.();
}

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
    if (ownMac && !sameIdentityOf(signedInIdentity(), ownMac.owner)) void endOwnMac(true);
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
    await endOwnMac(true);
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
  goOnLeaving();
}

export function remoteHostsSleeping(sleeping: boolean): void {
  service.sleeping = sleeping;
}

export function remoteHostsLocked(locked: boolean): void {
  service.locked(locked);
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

function parsed<T>(schema: z.ZodType<T>, args: unknown): T {
  const result = schema.safeParse(args);
  if (!result.success) throw new Error("Invalid remote host request");
  return result.data;
}

export const remoteHostsFeature: CommandHandler = async (args, event) => {
  const { enabled, focus, hidden } = parsed(FeatureArgs, args);
  const caller = callerOf(event);
  // Numbered on arrival: a gate-off or another request from the app window while this one waits supersedes it.
  const request = service.request(caller);
  if (!enabled) {
    const admitted = service.hosts(caller).enabled;
    const result = service.setEnabled(caller, false, request);
    if (admitted) await endOwnMac(false);
    return result;
  }
  const current = identity();
  const navigation = navigations.get(caller.contents) ?? 0;
  // Turning on may need the account session's one entitlement read (shared with every caller); the sender is checked again after it.
  // The window asks because Zeros told it yes, so a no from before is asked again.
  if (caller.appWindow && current && service.authorizer === entitlements) await entitlements.ensure(current, true);
  const after = callerOf(event);
  if (after.document !== caller.document || after.appWindow !== caller.appWindow || (navigations.get(caller.contents) ?? 0) !== navigation) {
    return { enabled: false, reason: "not-authorized" };
  }
  const result = service.setEnabled(after, true, request, focus, hidden);
  if (result.enabled && current && macOrigin() && !ownMac) void forMac(current).catch(() => undefined);
  if (result.enabled && current && service.authorizer === entitlements) {
    machinesOf(current);
    goOnLeaving();
  }
  // A page that asked before now was told nothing.
  if (result.enabled && macOrigin()) emitEvent("mac-access-changed", {});
  return result;
};
declare const __ZEROS_INTERNAL_RELAY_TARGET__: { account?: { origin: string } } | undefined;
function macOrigin() {
  return installedDevProfile() && typeof __ZEROS_INTERNAL_RELAY_TARGET__ === "object" &&
    service.authorizer === entitlements ? __ZEROS_INTERNAL_RELAY_TARGET__?.account?.origin : undefined;
}

type OwnMac = Awaited<ReturnType<typeof import("../../remote-hosts/mac-desktop").macDesktop>>;
let ownMac: { owner: RemoteHostsIdentity; mac: Promise<OwnMac> } | undefined;
/** `kept`: the account's next sign-in here finds remote access as it was. */
async function endOwnMac(kept: boolean) {
  const closing = ownMac;
  if (!closing) return;
  ownMac = undefined;
  try {
    const { access: mac } = await closing.mac;
    await (kept ? mac.suspend() : mac.disable());
  } catch { /* The profile may already be closed. */ }
}

function forMac(owner: RemoteHostsIdentity) {
  const origin = macOrigin();
  if (!origin || !sameIdentityOf(signedInIdentity(), owner)) throw new Error("Unavailable");
  if (!ownMac) {
    const current = () => ownMac?.owner === owner && sameIdentityOf(signedInIdentity(), owner) && entitlements.entitled(owner);
    // This Mac also serves with its window closed. Then nobody else reads the role again after it may have changed.
    const settled = async () => {
      await service.checked();
      if (sameIdentityOf(signedInIdentity(), owner)) await entitlements.ensure(owner);
    };
    const mac = import("../../remote-hosts/mac-desktop").then(module => module.macDesktop({
      owner, current, settled, origin, base: controlPlaneBaseUrl(), changed: () => emitEvent("mac-access-changed", {}), devicesChanged: () => {
        emitEvent("mac-devices-changed", {});
        // The engine may just have come.
        goOnLeaving();
      },
      request: machineRequest({ token: getValidAccessTokenForMain, base: controlPlaneBaseUrl, fetch: controlPlaneFetch }),
    })).then(mac => {
      // The app ended before this Mac was off.
      if (machinesOf(owner).machines.leaving) void mac.access.disable().catch(() => undefined);
      return mac;
    });
    ownMac = { owner, mac };
    // Asked for again: the next time it may be readable.
    mac.catch(() => { if (ownMac?.mac === mac) ownMac = undefined; });
  }
  return ownMac.mac;
}

/** Whoever asks about this Mac's own remote access, and whether they still may. */
function macAsked(event: Parameters<CommandHandler>[1]) {
  const caller = callerOf(event), owner = signedInIdentity(), window = getMainWindow();
  if (!macOrigin() || !owner || !window) return null;
  const current = () => {
    const view = service.hosts(caller);
    return caller.appWindow && window === getMainWindow() && !window.isDestroyed() && !navigating.has(caller.contents) &&
      documents.get(caller.contents) === caller.document && view.enabled && !view.revalidating &&
      sameIdentityOf(signedInIdentity(), owner) && entitlements.entitled(owner);
  };
  // Main can be reading this account's role again just now, also when the person answers the question: that read decides.
  const allowed = async () => {
    await service.checked();
    return current();
  };
  return { owner, window, allowed };
}

export const remoteHostsMacAccess: CommandHandler = async (args, event) => {
  const request = parsed(MacArgs, args), asked = macAsked(event);
  if (!asked || !await asked.allowed()) return null;
  const { owner, window, allowed } = asked;
  const { access: mac, hostId } = await forMac(owner);
  const view = () => ({ ...mac.view(), hostId: hostId() });
  if (!await allowed()) return null;
  if (request.action === "outcome") {
    const refused = await mac.outcome();
    return await allowed() ? refused : null;
  }
  if (request.action === "enable") {
    const { askForMac } = await import("../../remote-hosts/mac-access");
    const { leaving } = machinesOf(owner);
    const refused = await leaving.switchesOn(mac.enable(async () => await askForMac(window) && await allowed() && await leaving.left()));
    if (refused) return await allowed() ? { ...view(), refused } : null;
  } else if (request.action === "read") await mac.tried();
  else if (request.action === "disable") {
    await mac.disable();
    emitEvent("mac-devices-changed", {});
  } else if (request.action === "select") await mac.select(request.selection);
  return await allowed() ? view() : null;
};

/** Ends remote access to this Mac and takes it out of the person's account, for all their devices. It rejects when nothing has changed. */
export const remoteHostsMacLeave: CommandHandler = async (args, event) => {
  parsed(NoArgs, args);
  const asked = macAsked(event);
  if (!asked || !await asked.allowed()) throw new Error("Unavailable");
  try { return await machinesOf(asked.owner).leaving.leave(); }
  finally { tellLeft(); }
};
function tellLeft() {
  emitEvent("mac-access-changed", {});
  emitEvent("mac-devices-changed", {});
}

/** A chance to finish what this Mac's leaving still needs: an engine, or Zeros. */
function goOnLeaving() {
  const owner = signedInIdentity();
  if (!owner || service.authorizer !== entitlements || !entitlements.entitled(owner)) return;
  void machinesOf(owner).leaving.goOn().then(left => { if (left) tellLeft(); });
}

let ownMachines: { owner: RemoteHostsIdentity; machines: OwnMachines; adding: OwnComputerAdding; leaving: LeavingAccount } | undefined;
function machinesOf(owner: RemoteHostsIdentity) {
  if (!ownMachines || !sameIdentityOf(ownMachines.owner, owner)) {
    const send = machineRequest({ token: getValidAccessTokenForMain, base: controlPlaneBaseUrl, fetch: controlPlaneFetch });
    const request: typeof send = async (...given) => {
      const held = () => { if (!sameIdentityOf(signedInIdentity(), owner)) throw new Error("signed out"); };
      held();
      const reply = await send(...given);
      held();
      return reply;
    };
    const machines = new OwnMachines({
      account: owner.account, folder: app.getPath("userData"),
      relay: typeof __ZEROS_INTERNAL_RELAY_TARGET__ === "object" ? __ZEROS_INTERNAL_RELAY_TARGET__?.account?.origin : undefined,
      request,
    });
    ownMachines = { owner, machines, adding: new OwnComputerAdding({ account: owner.account, request }),
      leaving: new LeavingAccount({ machines, mac: () => macOrigin() ? forMac(owner) : null, signedIn: () => sameIdentityOf(signedInIdentity(), owner) }) };
    ownMachines.machines.resume();
  }
  return ownMachines;
}

/** Ends one of the person's own computers for all their devices. */
export const remoteHostsRemoveMachine: CommandHandler = async (args, event) => {
  const { machineId } = parsed(RemoveMachineArgs, args), caller = callerOf(event), owner = signedInIdentity();
  await service.checked();
  const { enabled } = service.hosts(caller);
  if (!caller.appWindow || !enabled || !owner || service.authorizer !== entitlements || !entitlements.entitled(owner)) return false;
  return machinesOf(owner).machines.remove(machineId);
};

/** Null where nothing is known: the person isn't admitted, or Zeros can't be reached. */
export const remoteHostsGithub: CommandHandler = async (args, event) => {
  const request = parsed(GithubArgs, args), caller = callerOf(event);
  if (request.action === "added" || request.action === "shown") return service.githubAdded(caller, request.hostId, request.action === "shown");
  await service.checked();
  if (!caller.appWindow || !service.hosts(caller).enabled) return null;
  return await (request.action === "set" ? github.set(request.on) : github.state()).catch(() => null);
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
export const remoteHostsWatch: CommandHandler = (args, event) => {
  const { hostIds, focus, hidden } = parsed(WatchArgs, args);
  return service.watch(callerOf(event), hostIds, focus, hidden);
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
/** Its answer says whether it was done, and for a picture what it shows. What the page does is told as it happens. */
export const remoteHostsPage: CommandHandler = async (args, event) => {
  const asked = parsed(PageArgs, args), owner = service.pageOwner(callerOf(event)), window = getMainWindow();
  if (!owner || !window) return false;
  if (asked.do === "open") return tabs.open(owner, asked);
  if (asked.do === "permission") return tabs.answer(asked.id, asked.allow, asked.kinds);
  const tab = tabs.get(asked.tab);
  switch (asked.do) {
    case "show": {
      const [width = 0, height = 0] = window.getContentSize(), zoom = event.sender.getZoomFactor(), bounds = normalizeBrowserViewBoundsForHost(asked.bounds, zoom, { width, height });
      if (!bounds) return false;
      return await tab?.show({ bounds, scale: asked.scale * zoom, aside: asked.aside }) ?? false;
    }
    case "hide": case "cover": tab?.hide(asked.do === "cover"); return !!tab;
    case "picture": return await tab?.picture() ?? null;
    case "still": return await tab?.still(asked.than) ?? null;
    case "back": tab?.back(); return !!tab;
    case "forward": tab?.forward(); return !!tab;
    case "reload": case "hard-reload": tab?.reload(asked.do === "hard-reload"); return !!tab;
    case "renew": tab?.renew(); return !!tab;
    case "visit": tab?.visit(); return !!tab;
    case "stop": tab?.stop(); return !!tab;
    case "again": tab?.again(); return !!tab;
    case "stay": case "leave": tab?.goOn(asked.do === "leave"); return !!tab;
    // Nothing keeps a tab whose page is gone.
    case "closing": return await tab?.closing() ?? true;
    case "close": tabs.close(asked.tab); return true;
    case "inspect": return tab?.inspect() ?? false;
    case "inject": tab?.inject(); return !!tab;
    case "say": tab?.say(asked.message); return !!tab;
    case "part": return await tab?.part(asked.rect, asked.fit, asked.still) ?? {};
    case "trust": return tab?.trust() ?? false;
    case "color": return await tab?.color(asked.to === "system" ? null : asked.to) ?? false;
    case "sign-in": return tab?.signIn(asked.origin, asked.username, asked.password) ?? false;
  }
};
export const remoteHostsPrompts: CommandHandler = (args, event) => {
  const { action, ...chat } = parsed(PromptsArgs, args);
  return service.devicePrompts(callerOf(event), chat, action);
};
export const remoteHostsFiles: CommandHandler = (args, event) => {
  const { action, ...place } = parsed(FilesArgs, args);
  return service.deviceFiles(callerOf(event), place, action);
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
  const caller = callerOf(event);
  return service.answer(caller, hostId, answer, response, githubQuestion(caller));
};
export const remoteHostsHandout: CommandHandler = (args, event) => {
  const { askId, yes, always } = parsed(HandoutArgs, args);
  return service.pressHandout(callerOf(event), askId, yes, always);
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
async function appDevices(event: Parameters<CommandHandler>[1], remove?: string) {
  const asked = macAsked(event);
  if (!asked || !await asked.allowed()) throw new Error("Unavailable");
  const devices = await (await forMac(asked.owner)).devices(remove);
  if (!await asked.allowed()) throw new Error("Unavailable");
  return devices;
}
export const remoteHostsLocalDevices: CommandHandler = async (args, event) => {
  const request = parsed(LocalDevicesArgs, args), caller = callerOf(event);
  const removal = request && "remove" in request ? request : undefined, change = request && "consent" in request ? request : undefined;
  const app = appDevices(event, removal?.key);
  const [separate, own] = await Promise.all([service.localDevices(caller, change), removal ? app : app.catch(() => [])]);
  return [...separate, ...own];
};
export const remoteHostsConsentAnswer: CommandHandler = (args, event) => {
  const { id, allowed } = parsed(ConsentAnswerArgs, args);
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
  const { hostId, pairing } = parsed(ForgetArgs, args);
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
