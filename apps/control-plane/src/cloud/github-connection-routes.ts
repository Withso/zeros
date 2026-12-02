import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { HttpError } from "../authz.js";
import { rateLimit } from "../ratelimit.js";
import type { CloudGithubConnections } from "./github-connections.js";
import type { DevGithubChooser } from "./dev-github-chooser.js";
import {
  CloudGithubConnectionMutationSchema as request,
  CloudGithubConnectionStatusSchema,
  CloudGithubOauthStartedSchema,
  CloudGithubRepositoryPageSchema,
} from "./github-connection-contract.js";

const query = z.object({ organizationId: z.string().uuid() });
export function createCloudGithubConnectionRoutes(
  service: CloudGithubConnections,
  fixture?: DevGithubChooser,
): Hono {
  const app = new Hono();
  app.use("/v1/cloud-v2/github/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    await next();
  });
  app.get(
    "/v1/cloud-v2/github/connection",
    rateLimit("cloud-github-read", 60, 60_000),
    async (c) => {
      const parsed = query.safeParse(c.req.query());
      if (!parsed.success)
        throw new HttpError(422, "invalid_input", "Choose an organization.");
      return c.json(
        CloudGithubConnectionStatusSchema.parse(
          fixture
            ? await fixture.status({ ...parsed.data, userId: c.get("user").id }, c.req.header("Authorization"))
            : await service.status({ ...parsed.data, userId: c.get("user").id }),
        ),
      );
    },
  );
  app.post(
    "/v1/cloud-v2/github/connection",
    bodyLimit({ maxSize: 8192 }),
    rateLimit("cloud-github-connect", 20, 60_000),
    async (c) => {
      const parsed = request.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success)
        throw new HttpError(
          422,
          "invalid_input",
          "Invalid GitHub connection request.",
        );
      const input = parsed.data,
        scope = {
          organizationId: input.organizationId,
          userId: c.get("user").id,
        };
      if (fixture) {
        if (input.action === "oauth") {
          await fixture.admit(scope);
          // The lease router uses the admitted request to begin OAuth itself.
          return c.json({ fixtureBroker: true });
        }
        if (input.action !== "cancel" && !(input.action === "disconnect" && input.method === "github-app"))
          throw new HttpError(422, "github_fixture_only", "Use the assigned Dev fixture GitHub App.");
        const authorization = c.req.header("Authorization");
        await fixture.mutate(scope, input.action, input.expected, authorization);
        return c.json(CloudGithubConnectionStatusSchema.parse(await fixture.status(scope, authorization)));
      }
      switch (input.action) {
        case "oauth":
          return c.json(
            CloudGithubOauthStartedSchema.parse(
              await service.begin(scope, input.expected, input.install === true),
            ),
          );
        case "cancel":
          await service.store.cancelOauth(scope, input.expected);
          break;
        case "pat":
          await service.connectPat(scope, input.expected, input.token);
          break;
        case "select":
          await service.select(scope, input.expected, input.method);
          break;
        case "disconnect":
          await service.store.disconnect(scope, input.expected, input.method);
          break;
        case "deselect":
          await service.store.deselect(scope, input.expected);
          break;
      }
      return c.json(
        CloudGithubConnectionStatusSchema.parse(await service.status(scope)),
      );
    },
  );
  // Conductor's model: the Mac reads its own PR status from GitHub with the person's own GitHub App token, which this
  // route issues and renews (Conductor's POST /github/token). The renderer never calls it; Electron main does.
  app.post(
    "/v1/cloud-v2/github/token",
    bodyLimit({ maxSize: 1024 }),
    rateLimit("cloud-github-token", 60, 60_000),
    async (c) => {
      const parsed = query
        .extend({ rejectedTokenHash: z.string().regex(/^[a-f0-9]{64}$/).optional() })
        .strict()
        .safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) throw new HttpError(422, "invalid_input", "Invalid GitHub token request.");
      // A Dev fixture's assigned App stays on the server path.
      if (fixture) throw new HttpError(409, "github_method_unsupported", "This connection reads pull requests through Zeros.");
      const scope = { organizationId: parsed.data.organizationId, userId: c.get("user").id };
      return c.json(await service.desktopToken(scope, parsed.data.rejectedTokenHash));
    },
  );
  app.get(
    "/v1/cloud-v2/github/repositories",
    rateLimit("cloud-github-repositories", 60, 60_000),
    async (c) => {
      const parsed = query
        .extend({ page: z.coerce.number().int().min(1).max(100).default(1) })
        .safeParse(c.req.query());
      if (!parsed.success)
        throw new HttpError(422, "invalid_input", "Invalid repository page.");
      const scope = { organizationId: parsed.data.organizationId, userId: c.get("user").id };
      const page = parsed.data.page;
      return c.json(CloudGithubRepositoryPageSchema.parse(fixture
        ? await fixture.repositories(scope, page, c.req.header("Authorization"))
        : await service.repositories(scope, page)));
    },
  );
  return app;
}
