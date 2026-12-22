import { z } from 'zod';

// Apart from remote-authority.ts, which imports remote-agents.ts, because a search result there names a sender.

const uuid = z.uuid().refine(value => value === value.toLowerCase(), 'Use the lowercase form of this id');
const name = z.string().min(1).max(200);

/** `name`: the last one this host knew, also for someone who left. Null: it never knew one. */
export const RemotePersonSchema = z.strictObject({ accountId: uuid, name: name.nullable() });
export type RemotePerson = z.infer<typeof RemotePersonSchema>;

/** Taken by the host from the authenticated session. A request that names one is refused. */
export const RemoteSenderSchema = z.strictObject({
  accountId: uuid.nullable(), controllerId: uuid, operationId: uuid, name: name.nullable(),
});
export type RemoteSender = z.infer<typeof RemoteSenderSchema>;
