import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { HttpError } from "../../authz.js";
import { rateLimit } from "../../ratelimit.js";
import { localBody, localDeviceHeaders, localRouteError, localUuid } from "../local-commands/routes.js";
import { DIRECT_GRANT_LIFE_HEADER, DIRECT_GRANT_LIFE_HEADER_VALUE, SyncGrantRequestSchema, type SyncRepository } from "./contract.js";
import type { CloudWorkspaceSync, DirectGrantKind } from "./store.js";
import type { CloudLocalDevices } from "../local-commands/devices.js";

export function createCloudWorkspaceSyncRoutes(sync: CloudWorkspaceSync, mirrors?: CloudLocalDevices): Hono {
  const app = new Hono();
  app.onError(localRouteError);
  if (mirrors) {
    const path = "/v1/cloud-v2/workspaces/:id/sync/device";
    const limit = bodyLimit({ maxSize: 1024, onError: c => c.json({ error: { code: "payload_too_large" } }, 413) });
    app.use(path + "*", async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
    app.post(path, rateLimit("cli-mirror-start", 20, 60_000), limit, async c => {
      const input = await localBody(c, z.strictObject({ requestId: z.string().uuid(), platform: z.enum(["darwin", "linux", "win32"]),
        takeover: z.strictObject({ registrationId: z.string().uuid(), instanceId: z.string().uuid() }).optional(), relink: z.literal(true).optional() })
        .refine(value => !value.relink || value.takeover));
      return c.json(await mirrors.enrollMirror(c.get("user"), localUuid(c.req.param("id")!).toLowerCase(), input));
    });
    app.post(path + "/disconnect", rateLimit("cli-mirror-stop", 40, 60_000), limit, async c => {
      const input = await localBody(c, z.strictObject({ requestId: z.string().uuid().optional() }));
      await mirrors.endMirror(c.get("user"), localUuid(c.req.param("id")!).toLowerCase(), input.requestId);
      return c.body(null, 204);
    });
  }
  const grantRoute = (kind: DirectGrantKind, bucket: string) => {
    const path = `/v1/cloud-v2/workspaces/:id/${kind}/grant`;
    app.use(path, async (c, next) => {
      c.header("Cache-Control", "no-store");
      await next();
      // After the error handler, so rate-limit refusals are counted too.
      if (kind === "read") sync.countReadGrant(c.res.status === 200 ? null : c.error instanceof HttpError ? c.error.code : String(c.res.status));
    });
    // sync-repositories-v1: with its flag on, a sync grant request may name one repository; otherwise it is empty. Each
    // repository of a mirror renews its own socket, so it has its own device limit.
    const requests = new WeakMap<Request, SyncRepository | undefined>();
    app.post(path, rateLimit(`cloud-${bucket}-grant-user`, 120, 60_000),
      bodyLimit({ maxSize: 4096, onError: c => c.json({ error: { code: "payload_too_large", message: "Request is too large" } }, 413) }),
      async (c, next) => {
        const { repository } = await localBody(c, kind === "sync" && sync.repositories ? SyncGrantRequestSchema : z.object({}).strict(), true);
        requests.set(c.req.raw, repository);
        await next();
      },
      rateLimit(`cloud-${bucket}-grant-device`, 12, 60_000, c => {
        const repository = requests.get(c.req.raw);
        return `${c.get("user").id}:${localUuid(c.req.param("id")!).toLowerCase()}:${localDeviceHeaders(c)!.deviceId.toLowerCase()}${repository ? `:${repository.position}` : ""}`;
      }),
      async c => {
        // direct-grant-life-v1: only a Mac that asks gets a `life` grant and the reply's deadlineAt.
        const life = kind !== "sync" && c.req.header(DIRECT_GRANT_LIFE_HEADER) === DIRECT_GRANT_LIFE_HEADER_VALUE;
        return c.json(await sync.grant(localUuid(c.req.param("id")!), c.get("user"), localDeviceHeaders(c)!, kind, life, requests.get(c.req.raw)));
      });
  };
  grantRoute("sync", "sync");
  // CLOUD_V2_SYNC_REPOSITORIES_ENABLED off: no such route at all.
  if (sync.repositories) {
    const path = "/v1/cloud-v2/workspaces/:id/sync/repositories";
    app.use(path, async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
    app.get(path, rateLimit("cloud-sync-repositories-user", 120, 60_000),
      rateLimit("cloud-sync-repositories-device", 12, 60_000, c => `${c.get("user").id}:${localUuid(c.req.param("id")!).toLowerCase()}:${localDeviceHeaders(c)!.deviceId.toLowerCase()}`),
      async c => c.json(await sync.listRepositories(localUuid(c.req.param("id")!), c.get("user"), localDeviceHeaders(c)!)));
  }
  // CLOUD_V2_DIRECT_TERMINALS_ENABLED / CLOUD_V2_DIRECT_READS_ENABLED off: no such route at all.
  if (sync.terminals) grantRoute("terminal", "terminal");
  if (sync.design) grantRoute("design", "design");
  if (sync.reads) grantRoute("read", "read");
  return app;
}
