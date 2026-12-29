import type { Room } from "./index";
import type { Organization } from "./organization";
import { emptyCommand } from "./ticket";

const reply = (status: number) => new Response(null, { status });

export async function empty(
  request: Request,
  env: {
    ROOMS: DurableObjectNamespace<Room>;
    ORGANIZATIONS: DurableObjectNamespace<Organization>;
    TICKET_KEY?: string;
    FILES?: R2Bucket;
  },
) {
  const command = emptyCommand(
    env.TICKET_KEY,
    request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? null,
    Date.now(),
  );
  if (!command) return reply(403);
  const { drive, org, step } = command;
  const room = env.ROOMS.getByName(drive);
  if (step === "close") {
    try {
      return reply((await room.seal(org)) ? 204 : 409);
    } catch {
      // Sealing aborts all outstanding work. Only acknowledge a durable
      // marker read through a new stub, never the disconnect itself.
      return reply((await env.ROOMS.getByName(drive).isClosed(org)) ? 204 : 503);
    }
  }
  if (!(await room.isClosed(org))) return reply(409);
  const bucket = env.FILES;
  if (!bucket) return reply(503);
  if (step === "objects") return reply((await deletePage(bucket, drive)) ? 204 : 202);
  if ((await bucket.list({ prefix: drive + "/", limit: 1 })).objects.length) return reply(409);
  await env.ORGANIZATIONS.getByName(org).empty(drive);
  await room.wipe(drive);
  return reply(204);
}

export async function deletePage(bucket: R2Bucket, drive: string) {
  const page = await bucket.list({ prefix: drive + "/", limit: 500 });
  if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
  return !page.truncated;
}
