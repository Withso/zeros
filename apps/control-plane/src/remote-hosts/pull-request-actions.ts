import { randomBytes } from "node:crypto";
import type pg from "pg";
import { HttpError } from "../authz.js";
import { CloudGithubApi } from "../cloud/github-api.js";
import { coalescedAuthorityCheck } from "../cloud/github-authority-checks.js";
import { withSystemTx, type Tx } from "../db.js";
import type { RemotePullRequestAction } from "./github-contract.js";
import { MAY_CONNECT } from "./staff.js";

/** That this person may publish somewhere on the machine `m`. */
export const PUBLISHES = (m: string, person: string) => `(${m}.owner_user_id=${person} OR EXISTS (
  SELECT 1 FROM remote_machine_projects a
    JOIN cloud_projects c ON c.id=a.project_id AND c.org_id=${m}.org_id AND c.level='organization'
  WHERE a.machine_id=${m}.id AND a.user_id=${person} AND 'push-publish'=ANY(a.capabilities)
)) IS TRUE`;

/** The computer, as long as this person may use it. */
export const usedComputer = async (tx: Tx, userId: string, hostId: string) => (await tx.query<{ id: string; org_id: string | null; publishes: boolean }>(`
  SELECT m.id, m.org_id, ${PUBLISHES("m", "p.user_id")} AS publishes FROM remote_machines m JOIN remote_machine_people p ON p.machine_id=m.id AND p.user_id=$2
    JOIN users u ON u.id=p.user_id AND u.deleted_at IS NULL AND u.auth_status='active' AND ${MAY_CONNECT("u")}
  WHERE m.host_id=$1 AND m.released_at IS NULL AND (m.owner_user_id=$2 OR EXISTS (
    SELECT 1 FROM organizations o JOIN organization_members om ON om.org_id=o.id AND om.user_id=$2
    WHERE o.id=m.org_id AND o.deleted_at IS NULL
  )) LIMIT 1`, [hostId, userId])).rows[0];

interface Github {
  pool: pg.Pool;
  config: { apiBaseUrl: string };
  connection(userId: string, orgId: string | null): Promise<{ accessToken: string; assertCurrent(): Promise<void> } | null>;
  fetcher: typeof fetch;
}

/** Reads or changes the pull request with the person's own GitHub connection, in Cloud's words. The computer takes no part. */
export async function actOnPullRequest({ pool, config, connection, fetcher }: Github, userId: string, { hostId, project, head, ...asked }: RemotePullRequestAction): Promise<unknown> {
  const { prNumber } = asked.params, changes = "headSha" in asked.params ? asked.params : null;
  const used = async () => {
    const computer = await withSystemTx(pool, tx => usedComputer(tx, userId, hostId));
    if (!computer) throw new HttpError(404, "not_found", "Not found");
    if (changes && !computer.publishes) throw new HttpError(403, "not_allowed", "You don't have permission to publish on this computer.");
    return computer;
  };
  const computer = await used(), github = await connection(userId, computer.org_id);
  if (!github) throw new HttpError(409, "github_connection_required", "Connect GitHub in Settings → Integrations to use pull requests.");
  const authority = coalescedAuthorityCheck(async () => {
    await github.assertCurrent();
    if ((await used()).org_id !== computer.org_id) throw new HttpError(404, "not_found", "Not found");
  });
  const unbound = new CloudGithubApi({ apiBaseUrl: config.apiBaseUrl, token: github.accessToken, fetch: fetcher,
    assertCurrent: () => authority.assertCurrent(), exchanged: authority.exchanged });
  const repository = await unbound.repository({ repository: project }), api = unbound.withRepository(repository);
  const target = { repository: repository.repository, repositoryId: repository.repositoryId, branch: head, baseBranch: repository.defaultBranch };
  if (asked.op === "gh.prGet") {
    const pull = await api.get(target, prNumber);
    return { ...pull, canMerge: pull.canMerge && computer.publishes };
  }
  if (asked.op === "gh.prChecks") return api.checks(target, prNumber);

  const { pull } = await api.readPull(target, prNumber);
  if (pull.head.sha !== changes!.headSha || pull.base.sha !== changes!.baseSha)
    throw new HttpError(409, "github_pr_changed", "The pull request changed. Refresh before applying this action.");
  const claim = randomBytes(32);
  await withSystemTx(pool, tx => tx.query(`INSERT INTO remote_github_access (claim,machine_id,user_id,repository_id,result)
    VALUES ($1,$2,$3,$4,'unavailable')`, [claim, computer.id, userId, repository.repositoryId]));
  // What GitHub did stays done, also when this line can't be finished.
  const record = (result: "issued" | "repository-refused") =>
    withSystemTx(pool, tx => tx.query("UPDATE remote_github_access SET result=$2 WHERE claim=$1", [claim, result])).catch(() => undefined);
  const change = () => {
    switch (asked.op) {
      case "gh.prMarkReady": return api.ready(target, prNumber, asked.params.headSha);
      case "gh.prMerge": return api.merge(target, prNumber, asked.params);
      case "gh.prAutoMerge": return api.autoMerge(target, prNumber, asked.params);
    }
  };
  try {
    const result = await change();
    await record("issued");
    return result;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500 && error.status !== 429) await record("repository-refused");
    throw error;
  }
}
