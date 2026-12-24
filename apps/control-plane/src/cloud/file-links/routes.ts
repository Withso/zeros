import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { HttpError } from "../../authz.js";
import { rateLimit } from "../../ratelimit.js";
import { staffOnly } from "../../remote-hosts/staff.js";
import { localBody, localRouteError } from "../local-commands/routes.js";
import { FILE_LINK_STATUS_FEATURE, FileLinkCreateRequestSchema, FileLinkPathsRequestSchema, type FileLinkStatus, type FileLinkView } from "./contract.js";
import { fileLinkStatus, fileLinkView, type CloudFileLinks, type FileLinkRow } from "./store.js";

const linkId = (value: string | undefined) => {
  if (!z.uuid().safeParse(value).success) throw new HttpError(404, "not_found", "File link not found");
  return value!.toLowerCase();
};

/** What this client's reader takes: a released one refuses a field it doesn't know. */
const shown = (c: Context): (row: FileLinkRow) => FileLinkView | FileLinkStatus => c.req.header("X-Zeros-Client-Features")
  ?.split(",").some(value => value.trim() === FILE_LINK_STATUS_FEATURE) ? fileLinkStatus : fileLinkView;

/** File links (CLOUD_V2_FILE_LINKS): a desktop session's own links. With the flag off there is no
 * such route. */
export function createCloudFileLinkRoutes(links: CloudFileLinks): Hono {
  const app = new Hono(), root = "/v1/cloud-v2/file-links";
  app.onError(localRouteError);
  for (const prefix of [root, `${root}/*`]) app.use(prefix, async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  }, bodyLimit({ maxSize: 512 * 1024, onError: c => c.json({ error: { code: "payload_too_large", message: "Request is too large" } }, 413) }));
  const empty = z.object({}).strict();
  app.post(root, rateLimit("cloud-file-link-create", 10, 600_000), async c =>
    c.json(shown(c)(await links.create(c.get("user"), await localBody(c, FileLinkCreateRequestSchema))), 201));
  app.get(root, rateLimit("cloud-file-link-read", 120, 60_000), async c => c.json({ links: (await links.list(c.get("user"))).map(shown(c)) }));
  app.get(`${root}/:id`, rateLimit("cloud-file-link-read", 120, 60_000), async c => c.json(shown(c)(await links.get(c.get("user"), linkId(c.req.param("id"))))));
  app.post(`${root}/:id/pause`, rateLimit("cloud-file-link-change", 60, 60_000), async c => {
    await localBody(c, empty, true);
    return c.json(shown(c)(await links.pause(c.get("user"), linkId(c.req.param("id")))));
  });
  app.post(`${root}/:id/resume`, rateLimit("cloud-file-link-change", 60, 60_000), async c => {
    await localBody(c, empty, true);
    return c.json(shown(c)(await links.resume(c.get("user"), linkId(c.req.param("id")))));
  });
  app.post(`${root}/:id/paths`, rateLimit("cloud-file-link-change", 60, 60_000), async c =>
    c.json(shown(c)(await links.changePaths(c.get("user"), linkId(c.req.param("id")), await localBody(c, FileLinkPathsRequestSchema)))));
  app.delete(`${root}/:id`, rateLimit("cloud-file-link-change", 60, 60_000), async c => {
    await localBody(c, empty, true);
    await links.remove(c.get("user"), linkId(c.req.param("id")));
    return c.body(null, 204);
  });
  return staffOnly(links.pool, app, [`POST ${root}/:id/pause`, `DELETE ${root}/:id`]);
}
