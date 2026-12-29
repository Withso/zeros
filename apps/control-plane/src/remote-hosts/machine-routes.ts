import { isIP } from "node:net";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { HttpError } from "../authz.js";
import { countAgainstLimit, rateLimit } from "../ratelimit.js";
import { boundedJson } from "../zeros-dev-auth-workos.js";
import { RemoteSignedTextSchema, type SignedText } from "./directory-contract.js";
import { AGENT_HANDOVER_SERVER_CONTEXTS, AGENT_HANDOVER_SERVER_LIMITS, AGENT_HANDOVER_SERVER_PATHS, AgentHandoverReportRequestSchema, AgentHandoverRequestSchema } from "./handover-contract.js";
import { REMOTE_ADDING_CONTEXTS, RemoteAddingAnswerSchema, RemoteAddingListenSchema } from "./adding-contract.js";
import type { RemoteMachineAdding } from "./adding.js";
import type { AgentHandoverDelivery } from "./handover-delivery.js";
import {
  RemoteMachineDeviceRemovalSchema, RemoteMachineDeviceSchema, RemoteMachineEnrollSchema, RemoteMachinePersonSchema, RemoteMachineProjectSchema, RemoteMachineReleaseSchema, RemoteMachineSettingsSchema,
} from "./machine-contract.js";
import { REMOTE_MACHINE_LIMITS, type RemoteMachines } from "./machines.js";
import type { RelayIssuer } from "./relay-issuer.js";
import { staffOnly } from "./staff.js";

const ROOT = "/v1/remote-hosts/machines";
export const DIRECTORY_PATH = "/v1/remote-hosts/directory";
export const ROOM_PATH = "/v1/remote-hosts/room";
export const ADDING_PATHS = { listen: "/v1/remote-hosts/adding", answer: "/v1/remote-hosts/adding/answer" };
const uuid = z.uuid();
export const id = (c: Context, name: string) => {
  const value = uuid.safeParse(c.req.param(name));
  if (!value.success) throw new HttpError(404, "not_found", "Not found");
  return value.data.toLowerCase();
};
export const refused = (error: Error, c: Context) => error instanceof HttpError
  ? c.json({ error: { code: error.code, message: error.message } }, error.status) : c.json({ error: { code: "unavailable", message: "Try again" } }, 503);

export async function body<T>(c: Context, schema: z.ZodType<T>, max: number): Promise<T> {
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
export function createRemoteDirectoryRoute(machines: Pick<RemoteMachines, "directory" | "room" | "said" | "chatPace">, handovers?: Pick<AgentHandoverDelivery, "offer" | "report">,
  adding?: Pick<RemoteMachineAdding, "listen" | "answer">): Hono {
  const app = new Hono();
  app.onError(refused);
  // Hosts of one office share an address, so it counts only what proved no host. A host that did has its own limit.
  const address = (c: Context) => {
    const value = c.req.header("X-Real-IP")?.trim() ?? "";
    return isIP(value) ? value : "unknown";
  };
  const signed = (path: string, limit: string, answer: (c: Context, text: SignedText, proven: (machineId: string) => void) => Promise<Response>, max = 4096) => {
    app.use(path, rateLimit("remote-directory-unproven", 240, 60_000, address, { checkOnly: true }));
    app.post(path, async c => {
      c.header("Cache-Control", "no-store");
      let proven = false;
      try {
        return await answer(c, await body(c, RemoteSignedTextSchema, max), machineId => {
          proven = true;
          countAgainstLimit(limit, machineId, 120, 60_000);
        });
      } catch (error) {
        if (!proven && error instanceof HttpError) countAgainstLimit("remote-directory-unproven", address(c), 240, 60_000);
        throw error;
      }
    });
  };
  signed(DIRECTORY_PATH, "remote-directory", async (c, question, proven) => {
    const signal = c.req.raw.signal;
    let id: string | undefined;
    const reply = await machines.directory(question, signal, machine => { proven(machine); id = machine; }, () => c.header("X-Zeros-Report-Room", "1"));
    const view = c.req.header("X-Zeros-Chat-View");
    if (id && !signal.aborted && (view === "0" || view === "1")) {
      // Optional transport advice never changes a signed directory or prevents its delivery.
      const pace = await machines.chatPace(id, view === "1").catch(() => "unavailable");
      if (pace) c.header("X-Zeros-Chat-Pace", pace);
    }
    return c.json(reply);
  });
  signed(ROOM_PATH, "remote-room", async (c, statement, proven) => {
    await machines.room(statement, proven);
    return c.body(null, 204);
  });
  if (adding) {
    signed(ADDING_PATHS.listen, "remote-adding", async (c, question, proven) => {
      const { machine, said } = await machines.said(REMOTE_ADDING_CONTEXTS.listen, question, RemoteAddingListenSchema, undefined, proven);
      return c.json(await adding.listen(machine, said, c.req.raw.signal));
    });
    signed(ADDING_PATHS.answer, "remote-adding-answers", async (c, statement, proven) => {
      const { machine, said } = await machines.said(REMOTE_ADDING_CONTEXTS.answer, statement, RemoteAddingAnswerSchema, undefined, proven);
      await adding.answer(machine, said, statement);
      return c.body(null, 204);
    }, 16 * 1024);
  }
  if (!handovers) return app;
  signed(AGENT_HANDOVER_SERVER_PATHS.request, "remote-handovers", async (c, question, proven) => {
    const { machine, said } = await machines.said(AGENT_HANDOVER_SERVER_CONTEXTS.request, question, AgentHandoverRequestSchema, AGENT_HANDOVER_SERVER_LIMITS.skewMs, proven);
    return c.json(await handovers.offer(machine, said, c.req.raw.signal));
  });
  signed(AGENT_HANDOVER_SERVER_PATHS.report, "remote-handover-reports", async (c, statement, proven) => {
    const { machine, said } = await machines.said(AGENT_HANDOVER_SERVER_CONTEXTS.report, statement, AgentHandoverReportRequestSchema, AGENT_HANDOVER_SERVER_LIMITS.skewMs, proven);
    await handovers.report(machine, said);
    return c.body(null, 204);
  }, AGENT_HANDOVER_SERVER_LIMITS.reportBodyBytes);
  return app;
}

/** Signed-in people: enrolling a host, saying who may use it, and proving a device. `relay`: absent where Zeros gives out no rooms. */
export function createRemoteMachineRoutes(machines: Omit<RemoteMachines, "directory" | "room">, relay?: Pick<RelayIssuer, "owner" | "request">,
  adding?: Pick<RemoteMachineAdding, "listening" | "ask" | "wait" | "cancel">): Hono {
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
  app.get(`${ROOT}/:machine`, read, async c => c.json(await machines.detail(me(c), id(c, "machine"), { updates: c.req.query("updates") === "1", elsewhere: c.req.query("elsewhere") === "1" })));
  app.post(`${ROOT}/usage`, rateLimit("remote-machine-usage", 60, 60_000), async c => {
    const value = await body(c, z.strictObject({
      machineIds: z.array(z.uuid()).min(1).max(REMOTE_MACHINE_LIMITS.organization),
      organizationId: z.uuid().nullable(),
    }), 8192);
    await machines.usage(me(c), value.machineIds, value.organizationId);
    return c.body(null, 204);
  });
  app.patch(`${ROOT}/:machine`, change, async c => {
    await machines.settings(me(c), id(c, "machine"), await body(c, RemoteMachineSettingsSchema, 4096));
    return c.body(null, 204);
  });
  app.delete(`${ROOT}/:machine`, change, async c => {
    await machines.release(me(c), id(c, "machine"));
    return c.body(null, 204);
  });
  app.post(`${ROOT}/:machine/release`, change, async c => {
    const { freed } = await body(c, RemoteMachineReleaseSchema, 1024);
    const room = await machines.releaseOwn(me(c), id(c, "machine"), freed === true);
    return c.json({ removal: room && relay ? relay.request("remove", relay.owner(me(c)), room.roomId, room.slot) : null });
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
    await machines.addDevice(me(c), id(c, "machine"), await body(c, RemoteMachineDeviceSchema, 4096), c.get("user").authentication?.sessionId ?? null);
    return c.body(null, 204);
  });
  if (adding) {
    // In the body: request logs keep paths.
    const Of = z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }), at = `${ROOT}/:machine/adding`;
    app.get(at, read, async c => c.json(await adding.listening(me(c), id(c, "machine"))));
    app.post(at, change, async c => c.json(await adding.ask(me(c), id(c, "machine"), await body(c, RemoteSignedTextSchema, 4096)), 201));
    app.post(`${at}/wait`, read, async c => c.json(await adding.wait(me(c), id(c, "machine"), (await body(c, Of, 1024)).id, c.req.raw.signal)));
    app.post(`${at}/cancel`, change, async c => {
      await adding.cancel(me(c), id(c, "machine"), (await body(c, Of, 1024)).id);
      return c.body(null, 204);
    });
  }
  // In the body: request logs keep paths.
  app.post(`${ROOT}/:machine/devices/remove`, change, async c => {
    const { deviceKey } = await body(c, RemoteMachineDeviceRemovalSchema, 4096);
    await machines.removeDevice(me(c), id(c, "machine"), deviceKey);
    return c.body(null, 204);
  });
  return staffOnly(machines.pool, app, [`DELETE ${ROOT}/:machine`, `POST ${ROOT}/:machine/release`, `POST ${ROOT}/:machine/devices/remove`, ...(adding ? [`POST ${ROOT}/:machine/adding/cancel`] : []), `DELETE ${ROOT}/:machine/people/:person`]);
}
