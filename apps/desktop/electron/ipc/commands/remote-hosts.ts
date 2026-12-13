import { z } from "zod";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { RemoteDestinationSchema } from "@zeros/protocol/remote-host";
import type { CommandHandler } from "../router";
import { getMainWindow, IPC_EVENT_CHANNEL, type ZerosEventEnvelope } from "../events";
import {
  getSessionUserForMain, getValidAccessTokenForMain, onBeforeMainSignOut, onMainAuthSessionChanged, onMainAuthSessionRetired,
} from "./auth-session";
import { IS_LOCAL_DEVELOPMENT, IS_PACKAGED } from "../../runtime-mode";
import { controlPlaneBaseUrl, resolveWorkOSDesktopAccount } from "../../workos-desktop-account";
import { controlPlaneFetch } from "../../control-plane-fetch";
import { RemoteHostsEntitlements } from "../../remote-hosts/entitlement";
import { HOST_OPERATION_PARAMS, HOST_READ_PARAMS } from "../../../src/engine/host/operation-params";
import { RemoteAnswerResponseSchema, RemoteAnswerSchema } from "../../remote-hosts/controller";
import type { RemoteHostController } from "../../remote-hosts/controller";
import {
  RemoteHostsService, type RemoteHostsAuthorizer, type RemoteHostsCaller, type RemoteHostsEvent, type RemoteHostsIdentity, type RemoteHostsOwner,
} from "../../remote-hosts/service";

/**
 * `remote_hosts_*`: a window's only way to a remote host. Main identifies
 * each command's sender itself (its web contents, the document it has loaded
 * and whether it is the app window's top frame) and the service admits only
 * the owner it entitled. Arguments are checked strictly, against the same
 * operation and read schemas the host admits, before anything else happens.
 * Entitlement comes from the account's `/v1/me` staff role, read once per
 * account session in main. Live device admission is not enabled in any
 * build: the production service has no controller, so an entitled account
 * sees no hosts and reaches none.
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
const tracked = new WeakSet<WebContents>();
let service: RemoteHostsService;

/** Events go to the owner's document and nowhere else: not broadcast, not buffered for a later window. */
function sendToOwner(owner: RemoteHostsOwner, event: RemoteHostsEvent): void {
  const contents = getMainWindow()?.webContents;
  if (!contents || contents.isDestroyed() || contents.id !== owner.contents || (documents.get(owner.contents) ?? 0) !== owner.document) return;
  const envelope: ZerosEventEnvelope = { name: REMOTE_HOSTS_EVENT, payload: event };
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

service = new RemoteHostsService({ controller: () => null, authorizer: entitlements, identity: () => identity(), emit: sendToOwner });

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
  });
  onMainAuthSessionRetired(retired => {
    entitlements.invalidate();
    service.sessionRetired({ account: retired.accountId, session: retired.sessionId });
  });
  onBeforeMainSignOut(async () => {
    entitlements.invalidate();
    service.signingOut();
  });
}

/**
 * The account's authorization changed (`account.authorization_changed`, or a
 * revocation main learned of): the entitlement is read again, and an owner no
 * longer entitled loses the feature.
 */
export async function remoteHostsAuthorizationChanged(): Promise<void> {
  entitlements.invalidate();
  const current = identity();
  if (!current) return;
  await entitlements.ensure(current);
  service.reauthorize();
}

/**
 * The account-free Local development proof: a fixture identity, authorizer
 * and controller stand in for sign-in, entitlement and live admission. Only
 * the unpackaged Local development launch accepts it.
 */
export function installRemoteHostsLocalFixture(fixture: {
  identity: RemoteHostsIdentity;
  authorizer: RemoteHostsAuthorizer;
  controller: (account: string) => RemoteHostController | null;
}): void {
  if (!IS_LOCAL_DEVELOPMENT || IS_PACKAGED) throw new Error("Remote host fixtures run only in the Local development launch.");
  identity = () => fixture.identity;
  service = new RemoteHostsService({
    controller: fixture.controller, authorizer: fixture.authorizer, identity: () => fixture.identity, emit: sendToOwner,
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
  setEntitlements(next: RemoteHostsEntitlements) {
    entitlements = next;
    service = new RemoteHostsService({ controller: () => null, authorizer: next, identity: () => identity(), emit: sendToOwner });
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
  const kind = args.operation === "workspace.create" ? "repository" : "workspace";
  if (args.destination.kind !== kind) context.addIssue({ code: "custom", message: "destination" });
  if (!HOST_OPERATION_PARAMS[args.operation].safeParse(args.params).success) context.addIssue({ code: "custom", message: "params" });
});
const ReadArgs = z.object({
  hostId: uuid, operation: z.enum(readNames), destination: RemoteDestinationSchema.optional(), params: z.record(z.string(), z.unknown()),
}).strict().superRefine((args, context) => {
  const listed = args.operation === "workspace.list";
  if (listed ? args.destination !== undefined : args.destination?.kind !== "workspace") context.addIssue({ code: "custom", message: "destination" });
  if (!HOST_READ_PARAMS[args.operation].safeParse(args.params).success) context.addIssue({ code: "custom", message: "params" });
});
const AnswerArgs = z.object({ hostId: uuid, answer: RemoteAnswerSchema, response: RemoteAnswerResponseSchema }).strict();

function parsed<T>(schema: z.ZodType<T>, args: unknown): T {
  const result = schema.safeParse(args);
  if (!result.success) throw new Error("Invalid remote host request");
  return result.data;
}

export const remoteHostsFeature: CommandHandler = async (args, event) => {
  const { enabled } = parsed(FeatureArgs, args);
  const caller = callerOf(event);
  const current = identity();
  // Turning on may need the account session's one entitlement read; the sender is checked again after it.
  if (enabled && caller.appWindow && current && service.authorizer === entitlements) await entitlements.ensure(current);
  const after = callerOf(event);
  if (after.document !== caller.document || after.appWindow !== caller.appWindow) return { enabled: false, reason: "not-authorized" };
  return service.setEnabled(after, enabled);
};
export const remoteHostsList: CommandHandler = (args, event) => {
  parsed(NoArgs, args);
  return service.hosts(callerOf(event));
};
export const remoteHostsConnect: CommandHandler = (args, event) => {
  const { hostId } = parsed(HostArgs, args);
  return service.connect(callerOf(event), hostId);
};
export const remoteHostsOperate: CommandHandler = (args, event) => {
  const { hostId, operation, destination, params } = parsed(OperateArgs, args);
  return service.operate(callerOf(event), hostId, operation, destination, params);
};
export const remoteHostsRead: CommandHandler = (args, event) => {
  const { hostId, operation, destination, params } = parsed(ReadArgs, args);
  return service.read(callerOf(event), hostId, operation, destination, params);
};
export const remoteHostsAnswer: CommandHandler = (args, event) => {
  const { hostId, answer, response } = parsed(AnswerArgs, args);
  return service.answer(callerOf(event), hostId, answer, response);
};
export const remoteHostsPending: CommandHandler = (args, event) => {
  const { hostId } = parsed(HostArgs, args);
  return service.pending(callerOf(event), hostId);
};
