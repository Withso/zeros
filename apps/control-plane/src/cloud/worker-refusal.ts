import { HttpError } from "../authz.js";

/** Only two matching replies on a normal project boot can end a start early. */
export const lastingWorkerRefusals: ReadonlySet<string> = new Set([
  "cloud_source_review_required", "cloud_repository_setup_review_required", "cloud_environment_not_found",
  "workspace_creator_required", "member_access_revoked", "mcp_repository_identity_required", "mcp_limit",
]);

const runtimeRequired = new Set([
  "cloud_environment_runtime_required", "cloud_repository_setup_runtime_required", "cloud_repositories_runtime_required",
  "worker_runtime_mismatch", "worker_update_required",
]);

const passing = new Set([
  "cloud_environment_unreadable", "worker_runtime_unavailable", "configuration_changing", "github_authorization_changed",
  "actor_changed", "actor_busy", "agent_credentials_unavailable", "bot_model_unavailable", "project_changed", "pro_required",
  "bot_delivery_unavailable", "bot_turn_inactive", "not_found", "worker_unauthorized",
  "github_connection_required", "github_authorization_required", "github_authorization_expired", "github_cloud_access_denied",
  "github_sso_required", "github_repository_unavailable", "github_repository_invalid", "github_repository_changed",
  "github_rate_limited", "github_unavailable", "github_verification_busy", "github_verification_expired", "github_verification_failed",
  "github_refresh_pending", "github_refresh_uncertain", "github_authorization_failed", "github_bad_response", "github_oauth_failed",
]);

export const workerRefusalCodes = [...lastingWorkerRefusals, ...runtimeRequired, ...passing, "worker_configuration_failed"];

/** No error messages or unrecognized codes cross into the workspace document. */
export function workerRefusal(error: unknown, previousRuntime: boolean) {
  const code = error instanceof HttpError ? error.code : "";
  const known = lastingWorkerRefusals.has(code) || runtimeRequired.has(code) || passing.has(code);
  return { code: known ? code : "worker_configuration_failed", updateRuntime: previousRuntime && runtimeRequired.has(code) };
}
