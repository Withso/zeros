import type pg from "pg";
import type { CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import type { Config } from "../config.js";
import { withSystemTx } from "../db.js";
import { RemoteGithubAccess } from "./github-access.js";

/**
 * GitHub access for enrolled hosts in a Zeros Dev preview. A preview never holds the GitHub App's secret or anyone's
 * GitHub sign-in. It sends the same requests as elsewhere to Zeros Internal, which checks them and adds both: the
 * preview's proof stands in for the secret, and a handle naming the person for their sign-in. Internal answers for one
 * test account and one test repository only.
 */
export function previewGithub(pool: pg.Pool, keys: CloudAgentCredentialKeys, config: NonNullable<Config["previewGithub"]>,
  fetcher: typeof fetch = fetch) {
  const { id, proof, appId, clientId } = config;
  return new RemoteGithubAccess(pool, keys, { appId, clientId, clientSecret: proof,
    apiBaseUrl: "https://internal.zeros.build/dev-github/v1/fixture/remote/" + id }, async userId => {
    const { rows } = await withSystemTx(pool, tx => tx.query<{ subject: string }>(
      "SELECT provider_sub AS subject FROM user_identities WHERE user_id=$1 AND provider='workos' AND status='active'", [userId]));
    // Internal checks the sign-in again on every request, so there is no state here that could change.
    return rows.length === 1 ? { accessToken: `zrg.${proof}.${rows[0]!.subject}`, assertCurrent: async () => {} } : null;
  }, fetcher);
}
