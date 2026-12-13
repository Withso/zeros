import { z } from "zod";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { RemoteDestinationSchema } from "@zeros/protocol/remote-host";
import type { CommandHandler } from "../router";
import { getMainWindow, IPC_EVENT_CHANNEL, type ZerosEventEnvelope } from "../events";
import { getSessionUserForMain, onBeforeMainSignOut, onMainAuthSessionChanged, onMainAuthSessionRetired } from "./auth-session";
import { HOST_OPERATION_PARAMS, HOST_READ_PARAMS } from "../../../src/engine/host/operation-params";
import { RemoteAnswerResponseSchema, RemoteAnswerSchema } from "../../remote-hosts/controller";
import {
  denyRemoteHosts, RemoteHostsService, type RemoteHostsCaller, type RemoteHostsEvent, type RemoteHostsOwner,
} from "../../remote-hosts/service";

/**
 * `remote_hosts_*`: a window's only way to a remote host. Main identifies
 * each command's sender itself (its web contents, the document it has loaded
 * and whether it is the app window's top frame) and the service admits only
 * the owner it entitled. Arguments are checked strictly, against the same
 * operation and read schemas the host admits, before anything else happens.
 * Live device admission is not enabled in any build: the production
 * authorizer entitles no account and the service has no controller.
 */
export const REMOTE_HOSTS_EVENT = "remote-hosts";

/** Main's count of documents each web contents loaded; moved on by every main-frame navigation. */
const documents = new Map<number, number>();
const tracked = new WeakSet<WebContents>();
let service: RemoteHostsService;

/** Events go to the owner's document and nowhere else: not broadcast, not buffered for a later window. */
function sendToOwner(owner: RemoteHostsOwner, event: RemoteHostsEvent): void {
  const contents = getMainWindow()?.webContents;
  if (!contents || contents.isDestroyed() || contents.id !== owner.contents || (documents.get(owner.contents) ?? 0) !== owner.document) return;
  const envelope: ZerosEventEnvelope = { name: REMOTE_HOSTS_EVENT, payload: event };
  contents.send(IPC_EVENT_CHANNEL, envelope);
}

function accountKey(): string | null {
  const user = getSessionUserForMain();
  return user ? `${user.accountId}:${user.sessionId}` : null;
}

service = new RemoteHostsService({ controller: () => null, authorizer: denyRemoteHosts, account: accountKey, emit: sendToOwner });

let authWired = false;
/** Account change, session retirement and sign-out end the admission; registered once, on first use. */
function wireAuth(): void {
  if (authWired) return;
  authWired = true;
  onMainAuthSessionChanged(() => service.accountChanged());
  onMainAuthSessionRetired(() => service.accountChanged(true));
  onBeforeMainSignOut(async () => service.accountChanged(true));
}

/** Tests swap in a service built over fixtures. */
export function setRemoteHostsServiceForTests(next: RemoteHostsService): void {
  service = next;
}

/** Tests build the production service's event delivery and account key. */
export const remoteHostsForTests = { sendToOwner, accountKey };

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
    if (details.isMainFrame && !details.isSameDocument) ended();
  });
  contents.on("render-process-gone", ended);
  contents.once("destroyed", () => {
    ended();
    documents.delete(id);
  });
}

/** The sender as main sees it. */
function callerOf(event: IpcMainInvokeEvent): RemoteHostsCaller {
  wireAuth();
  const sender = event.sender;
  track(sender);
  const window = getMainWindow();
  const appWindow = !!window && window.webContents === sender && !!event.senderFrame && event.senderFrame === sender.mainFrame;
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

export const remoteHostsFeature: CommandHandler = (args, event) => {
  const { enabled } = parsed(FeatureArgs, args);
  return service.setEnabled(callerOf(event), enabled);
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
