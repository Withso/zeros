import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { HttpError } from "../authz.js";
import { GithubTemporaryError } from "../github-availability.js";
import { rateLimit } from "../ratelimit.js";
import { githubName } from "./github-http.js";
import type { CloudGithubConnections } from "./github-connections.js";
import type { DevGithubChooser } from "./dev-github-chooser.js";
import {
  CloudGithubConnectionMutationSchema as request,
  CloudGithubConnectionStatusSchema,
  CloudGithubOauthStartedSchema,
  CloudGithubRepositoryPageSchema,
  CloudGithubSourceBranchesSchema,
  CloudGithubSourcePullRequestsSchema,
} from "./github-connection-contract.js";
import { GithubIssueListSchema, GithubIssueNumberSchema, GithubIssueSchema, GithubIssueSearchSchema } from "./github-issues.js";

const query = z.object({ organizationId: z.string().uuid() });
const SOURCES = "/v1/cloud-v2/organizations/:organizationId/github/repositories/:owner/:name";
const sourceParams = z.object({ organizationId: z.string().uuid(), owner: githubName, name: githubName });
/** The closed codes a source list answers with. Anything else GitHub or the credential path reports is unavailable. */
const SOURCE_CODES = new Set(["not_found", "github_connection_required", "github_authorization_expired",
  "github_authorization_changed", "github_sso_required", "github_repository_unavailable", "github_issues_unavailable", "github_issue_unavailable"]);
const HIDDEN_REPOSITORY = new Set(["github_cloud_access_denied", "github_repository_invalid", "github_repository_changed"]);

export function sourceFailure(error: unknown): Response {
  if (!(error instanceof HttpError)) throw error;
  const reply = (status: number, code: string, message: string, headers: Record<string, string> = {}) =>
    Response.json({ error: { code, message } }, { status, headers: { "cache-control": "no-store", ...headers } });
  if (error instanceof GithubTemporaryError && error.code === "github_rate_limited")
    return reply(429, error.code, error.message, { "retry-after": String(Math.ceil(error.retryAfterMs / 1000)) });
  if (HIDDEN_REPOSITORY.has(error.code))
    return reply(404, "github_repository_unavailable", "This repository is unavailable to your selected GitHub connection.");
  if (error.status < 500 && SOURCE_CODES.has(error.code)) return reply(error.status, error.code, error.message);
  return reply(503, "github_unavailable", "GitHub could not be reached. Try again.");
}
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
  if (!fixture) {
    app.get(`${SOURCES}/branches`, rateLimit("cloud-github-sources", 120, 60_000), async (c) => {
      c.header("Cache-Control", "no-store");
      const parsed = sourceParams.safeParse(c.req.param());
      if (!parsed.success) throw new HttpError(422, "invalid_input", "Invalid repository.");
      const { organizationId, owner, name } = parsed.data;
      try {
        return c.json(CloudGithubSourceBranchesSchema.parse(
          await service.sources({ organizationId, userId: c.get("user").id }, `${owner}/${name}`, "branches")));
      } catch (error) { return sourceFailure(error); }
    });
    app.get(`${SOURCES}/pulls`, rateLimit("cloud-github-sources", 120, 60_000), async (c) => {
      c.header("Cache-Control", "no-store");
      const parsed = sourceParams.safeParse(c.req.param()), state = c.req.query("state");
      if (!parsed.success || (state !== undefined && state !== "open")) throw new HttpError(422, "invalid_input", "Invalid repository.");
      const { organizationId, owner, name } = parsed.data;
      try {
        return c.json(CloudGithubSourcePullRequestsSchema.parse(
          await service.sources({ organizationId, userId: c.get("user").id }, `${owner}/${name}`, "pulls")));
      } catch (error) { return sourceFailure(error); }
    });
    app.get(`${SOURCES}/issues`, rateLimit("cloud-github-sources", 120, 60_000), async (c) => {
      c.header("Cache-Control", "no-store");
      const parsed = sourceParams.extend({ search: GithubIssueSearchSchema.optional() }).safeParse({ ...c.req.param(), search: c.req.query("search") });
      if (!parsed.success) throw new HttpError(422, "invalid_input", "Invalid repository.");
      const { organizationId, owner, name, search } = parsed.data;
      try {
        return c.json(GithubIssueListSchema.parse(
          await service.issues({ organizationId, userId: c.get("user").id }, `${owner}/${name}`, { search })));
      } catch (error) { return sourceFailure(error); }
    });
    app.get(`${SOURCES}/issues/:number`, rateLimit("cloud-github-sources", 120, 60_000), async (c) => {
      c.header("Cache-Control", "no-store");
      const parsed = sourceParams.extend({ number: z.string().regex(/^[0-9]{1,10}$/).transform(Number).pipe(GithubIssueNumberSchema) }).safeParse(c.req.param());
      if (!parsed.success) throw new HttpError(422, "invalid_input", "Invalid issue.");
      const { organizationId, owner, name, number } = parsed.data;
      try {
        return c.json(GithubIssueSchema.parse(
          await service.issues({ organizationId, userId: c.get("user").id }, `${owner}/${name}`, { number })));
      } catch (error) { return sourceFailure(error); }
    });
  }
  return app;
}
