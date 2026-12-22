import { isIP } from "node:net";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { HttpError } from "../authz.js";
import { countAgainstLimit, rateLimit } from "../ratelimit.js";
import { boundedJson } from "../zeros-dev-auth-workos.js";
import { RemoteSignedTextSchema } from "./directory-contract.js";
import {
  RemoteMachineDeviceRemovalSchema, RemoteMachineDeviceSchema, RemoteMachineEnrollSchema, RemoteMachinePersonSchema, RemoteMachineProjectSchema, RemoteMachineSettingsSchema,
} from "./machine-contract.js";
import type { RemoteMachines } from "./machines.js";

const ROOT = "/v1/remote-hosts/machines";
export const DIRECTORY_PATH = "/v1/remote-hosts/directory";
const uuid = z.uuid();
const id = (c: Context, name: string) => {
  const value = uuid.safeParse(c.req.param(name));
  if (!value.success) throw new HttpError(404, "not_found", "Not found");
  return value.data.toLowerCase();
};
const refused = (error: Error, c: Context) => error instanceof HttpError
  ? c.json({ error: { code: error.code, message: error.message } }, error.status) : c.json({ error: { code: "unavailable", message: "Try again" } }, 503);

async function body<T>(c: Context, schema: z.ZodType<T>, max: number): Promise<T> {
  let value: unknown;
  try {
    value = await boundedJson(c.req.raw, max, AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)]));
  } catch {
    throw new HttpError(400, "invalid_request", "That request can't be read");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, "invalid_request", parsed.error.issues[0]?.message ?? "Invalid request");
  return parsed.data;
}

/** A host asks with its own key and no person's sign-in, so this is mounted before authentication. */
export function createRemoteDirectoryRoute(machines: Pick<RemoteMachines, "directory">): Hono {
  const app = new Hono();
  app.onError(refused);
  // Hosts of one office share an address, so it counts only what proved no host. A host that did has its own limit.
  const address = (c: Context) => {
    const value = c.req.header("X-Real-IP")?.trim() ?? "";
    return isIP(value) ? value : "unknown";
  };
  app.use(DIRECTORY_PATH, rateLimit("remote-directory-unproven", 240, 60_000, address, { checkOnly: true }));
  app.post(DIRECTORY_PATH, async c => {
    c.header("Cache-Control", "no-store");
    let proven = false;
    try {
      return c.json(await machines.directory(await body(c, RemoteSignedTextSchema, 4096), c.req.raw.signal, machineId => {
        proven = true;
        countAgainstLimit("remote-directory", machineId, 120, 60_000);
      }));
    } catch (error) {
      if (!proven && error instanceof HttpError) countAgainstLimit("remote-directory-unproven", address(c), 240, 60_000);
      throw error;
    }
  });
  return app;
}

/** Signed-in people: enrolling a host, saying who may use it, and proving a device. */
export function createRemoteMachineRoutes(machines: Omit<RemoteMachines, "directory">): Hono {
  const app = new Hono();
  app.onError(refused);
  for (const path of [ROOT, `${ROOT}/*`]) app.use(path, async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  const change = rateLimit("remote-machine-change", 60, 60_000), read = rateLimit("remote-machine-read", 120, 60_000);
  const me = (c: Context) => c.get("user").id;
  // An app that doesn't ask for its projects reads this strictly.
  app.get(ROOT, read, async c => c.json({ machines: await machines.list(me(c), c.req.query("projects") === "1") }));
  app.post(ROOT, change, async c => c.json(await machines.enroll(me(c), await body(c, RemoteMachineEnrollSchema, 4096)), 201));
  app.get(`${ROOT}/:machine`, read, async c => c.json(await machines.detail(me(c), id(c, "machine"))));
  app.patch(`${ROOT}/:machine`, change, async c => {
    await machines.settings(me(c), id(c, "machine"), await body(c, RemoteMachineSettingsSchema, 4096));
    return c.body(null, 204);
  });
  app.delete(`${ROOT}/:machine`, change, async c => {
    await machines.release(me(c), id(c, "machine"));
    return c.body(null, 204);
  });
  app.post(`${ROOT}/:machine/projects`, change, async c =>
    c.json(await machines.addProject(me(c), id(c, "machine"), await body(c, RemoteMachineProjectSchema, 4096)), 201));
  app.put(`${ROOT}/:machine/people/:person`, change, async c => {
    await machines.setPerson(me(c), id(c, "machine"), id(c, "person"), await body(c, RemoteMachinePersonSchema, 128 * 1024));
    return c.body(null, 204);
  });
  app.delete(`${ROOT}/:machine/people/:person`, change, async c => {
    await machines.removePerson(me(c), id(c, "machine"), id(c, "person"));
    return c.body(null, 204);
  });
  app.post(`${ROOT}/:machine/devices`, change, async c => {
    await machines.addDevice(me(c), id(c, "machine"), await body(c, RemoteMachineDeviceSchema, 4096));
    return c.body(null, 204);
  });
  // In the body: request logs keep paths.
  app.post(`${ROOT}/:machine/devices/remove`, change, async c => {
    const { deviceKey } = await body(c, RemoteMachineDeviceRemovalSchema, 4096);
    await machines.removeDevice(me(c), id(c, "machine"), deviceKey);
    return c.body(null, 204);
  });
  return app;
}
