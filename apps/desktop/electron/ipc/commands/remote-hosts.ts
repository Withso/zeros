import { z } from "zod";
import { RemoteDestinationSchema } from "@zeros/protocol/remote-host";
import type { CommandHandler } from "../router";
import { emitEvent } from "../events";
import { RemoteHostsService } from "../../remote-hosts/service";

/**
 * `remote_hosts_*`: the window's only way to a remote host. Each handler
 * checks its arguments strictly and the service refuses everything while
 * the internal feature is off. Live device admission is not enabled in any
 * build yet, so the production service has no controller: a call with the
 * gate on reports `not-available` rather than reaching a host.
 */
export const REMOTE_HOSTS_EVENT = "remote-hosts";

let service = new RemoteHostsService({ controller: () => null, emit: event => emitEvent(REMOTE_HOSTS_EVENT, event) });

/** Tests swap in a service built over fixtures. */
export function setRemoteHostsServiceForTests(next: RemoteHostsService): void {
  service = next;
}

const uuid = z.uuid();
const FeatureArgs = z.object({ enabled: z.boolean() }).strict();
const HostArgs = z.object({ hostId: uuid }).strict();
const OperateArgs = z.object({
  hostId: uuid, operation: z.string().min(1).max(64), destination: RemoteDestinationSchema, params: z.unknown().optional(),
}).strict();
const ReadArgs = z.object({
  hostId: uuid, operation: z.string().min(1).max(64), destination: RemoteDestinationSchema.optional(),
  params: z.record(z.string(), z.unknown()).optional(),
}).strict();
const AnswerArgs = z.object({ hostId: uuid, answer: z.unknown(), response: z.unknown() }).strict();

function parsed<T>(schema: z.ZodType<T>, args: unknown): T {
  const result = schema.safeParse(args);
  if (!result.success) throw new Error("Invalid remote host request");
  return result.data;
}

export const remoteHostsFeature: CommandHandler = args => service.setEnabled(parsed(FeatureArgs, args).enabled);
export const remoteHostsList: CommandHandler = () => service.hosts();
export const remoteHostsConnect: CommandHandler = args => service.connect(parsed(HostArgs, args).hostId);
export const remoteHostsOperate: CommandHandler = args => {
  const { hostId, operation, destination, params } = parsed(OperateArgs, args);
  return service.operate(hostId, operation, destination, params ?? {});
};
export const remoteHostsRead: CommandHandler = args => {
  const { hostId, operation, destination, params } = parsed(ReadArgs, args);
  return service.read(hostId, operation, destination, params ?? {});
};
export const remoteHostsAnswer: CommandHandler = args => {
  const { hostId, answer, response } = parsed(AnswerArgs, args);
  return service.answer(hostId, answer, response);
};
export const remoteHostsPending: CommandHandler = args => service.pending(parsed(HostArgs, args).hostId);
