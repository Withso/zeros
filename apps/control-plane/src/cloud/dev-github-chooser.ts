import { z } from "zod";
import { HttpError } from "../authz.js";
import type { Config } from "../config.js";
import { boundedJson } from "../dev-connections/http.js";
import { PREVIEW_API_ORIGIN } from "../development-environment.js";
import type { CloudGithubRepositoryPage, CloudGithubConnectionStatus } from "./github-connection-contract.js";
import type { CloudGithubConnectionScope, CloudGithubConnectionStore } from "./github-connections-store.js";

const generation = z.string().regex(/^[a-f0-9]{64}$/);
const status = z.object({
  generation,
  available: z.boolean(),
  login: z.string().regex(/^zeros-dev-tester-[12]$/).nullable(),
});
const listing = z.object({
  generation,
  repositories: z.array(z.object({
    id: z.number().int().positive(),
    full_name: z.string().regex(/^zeros-dev-tester-[12]\/zd-fixture-[A-Za-z0-9._-]{1,89}$/),
    default_branch: z.string().min(1).max(255),
    private: z.boolean(),
  })).max(1000),
});
const pageSize = 100;
const unavailable = () => new HttpError(503, "github_not_configured", "Dev fixture GitHub is unavailable.");
const changed = () => new HttpError(409, "github_authorization_changed", "Your cloud GitHub connection changed. Refresh before continuing.");
const notConnected = { configured: false, health: "not-connected" } as const;

export function createDevGithubChooser(
  config: Pick<Config, "development" | "previewRouterProof">,
  store: Pick<CloudGithubConnectionStore, "fingerprint">,
  fetcher: typeof fetch = fetch,
) {
  const identity = config.development;
  const proof = config.previewRouterProof;
  // The gateway assigns the broker only to on-demand previews. Numbered slots keep their existing GitHub path.
  if (!identity || !("kind" in identity) || identity.kind !== "preview" ||
      !/^zd-[a-z0-9]{8}$/.test(identity.slot) || !/^[a-f0-9]{12}$/.test(identity.lease) ||
      !proof || !generation.safeParse(proof).success) return;
  const base = `${PREVIEW_API_ORIGIN}/p/${identity.slot}/${identity.lease}/v1/github/fixture/`;

  async function admit(scope: CloudGithubConnectionScope) {
    await store.fingerprint(scope);
  }

  async function request(scope: CloudGithubConnectionScope, authorization: string | undefined,
    path: "status" | "repositories" | "cancel" | "disconnect", expected?: string) {
    await admit(scope);
    if (!authorization || !/^Bearer [A-Za-z0-9_.-]{12,8192}$/.test(authorization))
      throw new HttpError(401, "unauthorized", "Sign in to GitHub from this Dev preview.");
    const url = new URL(path, base);
    url.searchParams.set("organization_id", scope.organizationId.toLowerCase());
    if (expected) url.searchParams.set("expected", expected);
    let response: Response;
    try {
      response = await fetcher(url, {
        method: expected ? "POST" : "GET",
        headers: { authorization, "X-Zeros-Fixture-Lease-Proof": proof!, "Cache-Control": "no-store" },
        redirect: "error",
        signal: AbortSignal.timeout(45_000),
      });
    } catch {
      throw unavailable();
    }
    if (response.status !== (expected ? 204 : 200)) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 409) throw changed();
      if ([401, 403, 404, 410].includes(response.status))
        throw new HttpError(403, "github_access_denied", "Dev fixture GitHub is unavailable for this account or preview.");
      throw unavailable();
    }
    let value: unknown;
    if (!expected) {
      try { value = await boundedJson(response, 512 * 1024); }
      catch { throw unavailable(); }
    }
    await admit(scope);
    return value;
  }

  return {
    admit,
    async status(scope: CloudGithubConnectionScope, authorization?: string): Promise<CloudGithubConnectionStatus> {
      const parsed = status.safeParse(await request(scope, authorization, "status"));
      if (!parsed.success) throw unavailable();
      const { generation, available, login } = parsed.data;
      return {
        generation, appAvailable: available, fixtureOnly: true,
        selectedMethod: login ? "github-app" : null, installUrl: null,
        methods: { "github-app": login ? { configured: true, health: "connected", login } : notConnected, pat: notConnected },
      };
    },
    async repositories(scope: CloudGithubConnectionScope, page: number, authorization?: string): Promise<CloudGithubRepositoryPage> {
      const parsed = listing.safeParse(await request(scope, authorization, "repositories"));
      if (!parsed.success) throw unavailable();
      const { generation, repositories } = parsed.data;
      const end = page * pageSize;
      return {
        generation, complete: true, nextPage: end < repositories.length ? page + 1 : null,
        repositories: repositories.slice(end - pageSize, end).map(repository => {
          const [owner, name] = repository.full_name.split("/") as [string, string];
          return { id: String(repository.id), owner, name, defaultBranch: repository.default_branch,
            private: repository.private, canPush: false };
        }),
      };
    },
    async mutate(scope: CloudGithubConnectionScope, action: "cancel" | "disconnect", expected: string, authorization?: string) {
      await request(scope, authorization, action, expected);
    },
  };
}

export type DevGithubChooser = NonNullable<ReturnType<typeof createDevGithubChooser>>;
