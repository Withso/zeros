import { z } from "zod";
import { HttpError } from "../authz.js";
import type { Config } from "../config.js";
import { boundedJson } from "../dev-connections/http.js";
import { PREVIEW_API_ORIGIN } from "../development-environment.js";
import type { CloudGithubRepositoryPage, CloudGithubConnectionStatus } from "./github-connection-contract.js";
import type { CloudGithubConnectionScope, CloudGithubConnectionStore } from "./github-connections-store.js";

const generation = z.string().regex(/^[a-f0-9]{64}$/);
const fixtureRepository = /^zeros-dev-tester-[12]\/zd-fixture-1$/;
const runReceipt = z.object({
  repository: z.string().regex(fixtureRepository), repositoryId: z.number().int().positive(),
  branch: z.string(), baseBranch: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_./-]{0,100}$/),
  capability: generation, expiresAt: z.number().int().positive(),
});
export type DevGithubRunReceipt = z.infer<typeof runReceipt>;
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
const expired = () => new HttpError(409, "github_authorization_expired", "Your cloud GitHub connection expired. Reconnect cloud GitHub to continue.");
const notConnected = { configured: false, health: "not-connected" } as const;
// The Dev router's only refusal with a body. Anything else stays "changed".
const grantExpiredBody = '{"error":"github_grant_expired"}';

async function isGrantExpired(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return false;
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode() === grantExpiredBody;
      text += decoder.decode(chunk.value, { stream: true });
      if (text.length > grantExpiredBody.length) return false;
    }
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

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
  const runBranch = new RegExp(`^${identity.slot}-[a-f0-9]{32}$`);

  async function admit(scope: CloudGithubConnectionScope) {
    await store.fingerprint(scope);
  }

  async function request(scope: CloudGithubConnectionScope, authorization: string | undefined,
    path: "status" | "repositories" | "cancel" | "disconnect" | "prepare" | "run", expected?: string, repositoryId?: number) {
    await admit(scope);
    if (path !== "run" && (!authorization || !/^Bearer [A-Za-z0-9_.-]{12,8192}$/.test(authorization)))
      throw new HttpError(401, "unauthorized", "Sign in to GitHub from this Dev preview.");
    const url = new URL(path, base);
    url.searchParams.set("organization_id", scope.organizationId.toLowerCase());
    if (expected) url.searchParams.set("expected", expected);
    if (repositoryId !== undefined) url.searchParams.set("repository_id", String(repositoryId));
    let response: Response;
    try {
      response = await fetcher(url, {
        method: expected || path === "prepare" ? "POST" : "GET",
        headers: { ...(authorization && { authorization }), "X-Zeros-Fixture-Lease-Proof": proof!, "Cache-Control": "no-store" },
        redirect: "error",
        signal: AbortSignal.timeout(45_000),
      });
    } catch {
      throw unavailable();
    }
    if (response.status !== (expected ? 204 : 200)) {
      if (response.status === 409) throw await isGrantExpired(response) ? expired() : changed();
      await response.body?.cancel().catch(() => {});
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

  function validateRun(value: unknown, repositoryId: number, repository: string) {
    const parsed = runReceipt.safeParse(value);
    if (!parsed.success || parsed.data.repositoryId !== repositoryId || parsed.data.repository !== repository ||
        !runBranch.test(parsed.data.branch) || parsed.data.branch === parsed.data.baseBranch ||
        parsed.data.expiresAt <= Date.now()) throw unavailable();
    return parsed.data;
  }

  async function assignedId(scope: CloudGithubConnectionScope, repository: string, authorization: string | undefined) {
    if (!fixtureRepository.test(repository)) throw unavailable();
    const parsed = listing.safeParse(await request(scope, authorization, "repositories"));
    if (!parsed.success) throw unavailable();
    const selected = parsed.data.repositories.filter(row => row.full_name === repository && row.private);
    if (selected.length !== 1) throw new HttpError(403, "github_access_denied", "The repository is outside the assigned Dev fixture.");
    return selected[0]!.id;
  }

  return {
    admit,
    isFixtureRepository: (repository: string) => fixtureRepository.test(repository),
    ownsBranch: (branch: string) => runBranch.test(branch),
    gitUrl: new URL("git", base).href,
    /** The assigned private fixture's immutable ID, read without preparing a run. */
    async identity(scope: CloudGithubConnectionScope, repository: string, authorization?: string) {
      return { repository, repositoryId: String(await assignedId(scope, repository, authorization)) };
    },
    async prepare(scope: CloudGithubConnectionScope, repository: string, authorization?: string) {
      const repositoryId = await assignedId(scope, repository, authorization);
      return validateRun(await request(scope, authorization, "prepare", undefined, repositoryId), repositoryId, repository);
    },
    async run(scope: CloudGithubConnectionScope, bound: Pick<DevGithubRunReceipt, "repository"> & Partial<Pick<DevGithubRunReceipt, "branch" | "baseBranch">> & { repositoryId: string }) {
      if (!fixtureRepository.test(bound.repository) || (bound.branch !== undefined && !runBranch.test(bound.branch)) ||
          !/^[1-9][0-9]{0,15}$/.test(bound.repositoryId)) throw unavailable();
      const repositoryId = Number(bound.repositoryId);
      if (!Number.isSafeInteger(repositoryId)) throw unavailable();
      const receipt = validateRun(await request(scope, undefined, "run", undefined, repositoryId), repositoryId, bound.repository);
      if ((bound.branch !== undefined && receipt.branch !== bound.branch) ||
          (bound.baseBranch !== undefined && receipt.baseBranch !== bound.baseBranch)) throw changed();
      return receipt;
    },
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
    async pullRequests(run: DevGithubRunReceipt, action: "pr-list" | "pr-open" | "pr-close", body?: object) {
      let response: Response;
      try {
        response = await fetcher(new URL("git/" + action, base), {
          method: body ? "POST" : "GET", ...(body && { body: JSON.stringify(body) }),
          headers: { Authorization: "Bearer " + run.capability, "Content-Type": "application/json" },
          redirect: "error", signal: AbortSignal.timeout(45_000),
        });
      } catch {
        throw unavailable();
      }
      if (response.status !== (action === "pr-open" ? 201 : 200)) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 409) throw changed();
        if ([401, 403, 404, 410].includes(response.status))
          throw new HttpError(403, "github_access_denied", "Dev fixture GitHub is unavailable for this account or preview.");
        throw unavailable();
      }
      try { return await boundedJson(response, 512 * 1024); }
      catch { throw unavailable(); }
    },
  };
}

export type DevGithubChooser = NonNullable<ReturnType<typeof createDevGithubChooser>>;
