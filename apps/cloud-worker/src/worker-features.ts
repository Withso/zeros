import { DEVICE_COMMANDS_FEATURE } from "@zeros/protocol/local-commands";
import { PLAN_USAGE_FEATURE, AGENT_HANDOVERS_WORKER_FEATURE, CHECKOUT_FAILURE_CAUSE_FEATURE, CHECKOUT_UPSTREAM_FEATURE, DEV_FIXTURE_GIT_FEATURE, REPOSITORY_RUN_ACTIONS_FEATURE, REVIEW_EFFORT_FEATURE } from "@zeros/protocol/cloud-v2-relay";
import { ENVIRONMENT_RELOAD_FEATURE, GITHUB_TOKEN_HOLD_FEATURE, GITHUB_TOKEN_LONG_HOLD_FEATURE, HISTORY_CADENCE_FEATURE, HISTORY_GZIP_FEATURE, SHARED_TURN_FOLLOW_UPS_FEATURE } from "@zeros/protocol/cloud-v2-relay";
import { CHECKOUT_SOURCE_FEATURE, REPOSITORY_NAMES_FEATURE, SETUP_NEWER_CODE_FEATURE, WORKSPACE_REPOSITORIES_FEATURE, ACTING_USER_FEATURE, BOOT_TIMINGS_FEATURE, CLOUD_RECOVERY_QUIESCE_FEATURE, HISTORY_DIGEST_DELETIONS_FEATURE, HISTORY_DIGEST_FEATURE, CREATOR_AGENT_LOGINS_FEATURE, CREATOR_AGENT_MODELS_FEATURE, CREATOR_COMMIT_IDENTITY_FEATURE, MESSAGE_AUTHORITY_FEATURE, PUSH_SIGNALS_FEATURE, HISTORY_BATCH_FEATURE, BEGIN_LEASE_FEATURE, TURN_EVENTS_FEATURE, LIVE_WAITING_FEATURE, WORKSPACE_SUBMODULES_FEATURE, MCP_KEEP_RUNNING_FEATURE, MCP_OFF_HERE_FEATURE, MCP_TOOL_PERMISSIONS_WORKER_FEATURE, MCP_MEMBER_TOOL_RULES_WORKER_FEATURE, MCP_ALWAYS_ALLOW_WORKER_FEATURE, MCP_TOOL_ACCOUNT_WORKER_FEATURE } from "@zeros/protocol/cloud-v2-relay";
import { CLOUD_ANSWER_RECEIPTS_FEATURE, CLOUD_PLAN_REVIEW_FEATURE, CLOUD_PROMPT_ACTIVITY_FEATURE, CLOUD_PROMPT_BEGIN_ACK_FEATURE, CLOUD_PROMPT_SENDER_NAME_FEATURE, CLOUD_PROMPT_SPEED_FEATURE } from "@zeros/protocol/cloud-v2-prompts";
import { DIRECT_TERMINALS_FEATURE } from "@zeros/protocol/cloud-v2-terminal";
import { DIRECT_GITHUB_FEATURE, DIRECT_READS_FEATURE } from "@zeros/protocol/cloud-v2-reads";
import { DIRECT_GRANT_LIFE_FEATURE, SYNC_REPOSITORIES_FEATURE } from "@zeros/protocol/workspace-sync";
import { FILE_LINK_FEATURE, FILE_LINK_FOLDERS_FEATURE } from "@zeros/protocol/cloud-v2-file-links";
import { WORKSPACE_COMMANDS_FEATURE } from "@zeros/protocol/workspace-commands";

/** Advertised on hello and on the relay's inbound dial. The control plane gates
 * each configuration on the list it saw, so the two must be identical. */
export const CLOUD_WORKER_FEATURES = ["quiet-report-v1", "small-backup-v2", "cut-revision-v1", "attachment-resume-v1", "file-sizes-v1", "interaction-result-v1", "merge-preview-v1", "setup-rerun-v1", "mcp-form-fields-v1", "context-compact-v1", "repository-behavior-v1", "prompt-outbox-v1", "mcp-v1", "workspace-setup-v1", "checkout-v2", "agent-interactions-v1", CLOUD_PLAN_REVIEW_FEATURE, CLOUD_ANSWER_RECEIPTS_FEATURE, "github-pr-v1",
  "git-identity-v1", "github-user-token-v1", "code-review-v1", "history-replace-v1", "workspace-environment-v1", "repository-setup-v1",
  "runtime-update-v1", "worker-push-v1", "workspace-api-v1", "session-name-v1", "chat-edit-v1", "local-commands-v1", "setup-status-v1", "notify-user-v1", "sync-v1", "local-commands-reason-v1",
  /** Team sharing slice B: runs each turn, terminal, client mutation and setup as its leased person, after a clean-boot attestation. */
  ACTING_USER_FEATURE,
  /** Team sharing 3A: an activated workspace's direct sync socket carries and renews its person's client handle. */
  "sync-context-v1",
  /** Creator pays: parses an activated config's agentLogins (the current Creator's agents; presentation only). */
  CREATOR_AGENT_LOGINS_FEATURE,
  /** Activated: serves agentModels (the current Creator's model ids) as every member's picker list. */
  CREATOR_AGENT_MODELS_FEATURE,
  /** Activated: commits are authored as the current Creator; open contexts follow a Creator change. */
  CREATOR_COMMIT_IDENTITY_FEATURE,
  /** R1: long-polls 60 s, reports on change + 5 min, pulses every 5 min and checks runtime updates on a hint, once accepted. */
  PUSH_SIGNALS_FEATURE,
  /** Fences, flushes and seals over the outbound path for a fresh-checkpoint replacement; holds a replacement's turns until its setup succeeds. */
  CLOUD_RECOVERY_QUIESCE_FEATURE,
  /** A reconnect reads each chat's stored digest once and re-sends only changed chats (with config.historyDigest). */
  HISTORY_DIGEST_FEATURE,
  HISTORY_DIGEST_DELETIONS_FEATURE,
  /** Reports listening, hello sent and acknowledged, and the first accepted relay as timing marks (with config.bootTimings). */
  BOOT_TIMINGS_FEATURE,
  /** R2: pulls authority freshness every 10 s instead of renewing each context (with config.messageAuthority). */
  MESSAGE_AUTHORITY_FEATURE,
  /** R3: every ready chat's history frames in one request and one transaction (with config.historyBatch). */
  HISTORY_BATCH_FEATURE,
  /** A new turn's lease arrives in its begin reply (no config: the reply field is the offer). */
  BEGIN_LEASE_FEATURE,
  /** Outcomes and retirements ride in history batches, one transaction with the rows (with config.turnEvents). */
  TURN_EVENTS_FEATURE,
  /** A workspace of several repositories: a checkout, services and setup per repository, and a repository on each token request. */
  WORKSPACE_REPOSITORIES_FEATURE,
  /** Fetches config.workspace.submodules into a new checkout, and asks for a submodule's (read-only) token by name. */
  WORKSPACE_SUBMODULES_FEATURE,
  /** Runs a build's setup once more in a new workspace whose code is newer than that build's builtCommit. */
  SETUP_NEWER_CODE_FEATURE,
  /** Answers for a repository renamed on GitHub by the names config.workspace.repositoryNames gives its number. */
  REPOSITORY_NAMES_FEATURE,
  /** Creates a missing workspace branch named by config.workspace.sourceExisting from origin/<branch>, tracking it. */
  CHECKOUT_SOURCE_FEATURE, ENVIRONMENT_RELOAD_FEATURE, SHARED_TURN_FOLLOW_UPS_FEATURE, CLOUD_PROMPT_ACTIVITY_FEATURE, CLOUD_PROMPT_SPEED_FEATURE, DEV_FIXTURE_GIT_FEATURE,
  /** Activity reports name the chats whose running turn waits for a person, once per change (with config.liveWaiting). */
  LIVE_WAITING_FEATURE,
  PLAN_USAGE_FEATURE,
  /** D87: keeps the servers config.mcpKeepRunning names for turns already running, and drops every other left-out server at once. */
  MCP_KEEP_RUNNING_FEATURE,
  /** U6: lists the servers config.mcpOffHere names as off for this repository in the repository inventory. */
  MCP_OFF_HERE_FEATURE,
  /** B16: enforces each server's tool_permissions, asking the chat before a tool set to Ask runs. */
  MCP_TOOL_PERMISSIONS_WORKER_FEATURE,
  /** U9: applies each server's member_tool_permissions beside its tool_permissions, the stricter mode winning. */
  MCP_MEMBER_TOOL_RULES_WORKER_FEATURE,
  /** Offers Always allow on an Ask card for the servers a turn lease lists in `mcpEditable`, saved as the turn's person. */
  MCP_ALWAYS_ALLOW_WORKER_FEATURE,
  /** Names each server's account (config or lease `account`) on the chat's Ask card. */
  MCP_TOOL_ACCOUNT_WORKER_FEATURE,
  /** A failed checkout names its Git step and a closed reason on checkout-failed (with config.checkoutFailureCause). */
  CHECKOUT_FAILURE_CAUSE_FEATURE,
  /** Checkout reports carry the branch's upstream head (with config.checkoutUpstream). */
  CHECKOUT_UPSTREAM_FEATURE,
  /** Accepts a Mac's terminal grant on its own path, for `PTY_*` frames only (inert until the control plane mints one). */
  DIRECT_TERMINALS_FEATURE,
  /** Accepts a Mac's read grant on its own path, for read-list requests only (inert until the control plane mints one). */
  DIRECT_READS_FEATURE,
  /** Keeps a terminal or read socket for its grant's `life` claim, at most 300 s (inert until the control plane mints one). */
  DIRECT_GRANT_LIFE_FEATURE,
  /** Answers github.prRead on a read socket with the workspace owner's token (with config.directGithub). */
  DIRECT_GITHUB_FEATURE,
  /** Holds a GitHub grant until five minutes before its expiresAt; drops it on a login revision change or a failure report. */
  GITHUB_TOKEN_HOLD_FEATURE,
  /** A running turn's server copy follows config.historyCadence; without it, today's timings. */
  HISTORY_CADENCE_FEATURE,
  /** Sends history batches gzipped while config.historyGzip is offered; plain JSON again after a 400, 413 or 415. */
  HISTORY_GZIP_FEATURE,
  /** Begins a saved delivery without an ack while the pull reply offers beginAcks; acks first after a plain 409. */
  CLOUD_PROMPT_BEGIN_ACK_FEATURE,
  /** Drops a held GitHub grant as soon as an activity reply or a pushed configuration names a new login revision. */
  GITHUB_TOKEN_LONG_HOLD_FEATURE,
  /** Activated: tells the agent who sent each message, from the delivery's senderName (never shown in the bubble). */
  CLOUD_PROMPT_SENDER_NAME_FEATURE,
  /** Parses behavior.review_effort and review_fast and runs a review with them. */
  REVIEW_EFFORT_FEATURE,
  /** Layers config.workspace.behavior.run_actions (the person's repository run actions) under the checkout's own. */
  REPOSITORY_RUN_ACTIONS_FEATURE, "bot-parent-v1", "bot-projects-v1", "bot-claude-56-v1",
  /** Claude Bot turns read setup tokens and run the Stop hook for a missing reply. */
  "bot-claude-reply-v1",
  /** A workspace of several repositories syncs each into its own subfolder: a sync grant names one by its `repo` claim. */
  SYNC_REPOSITORIES_FEATURE,
  /** Serves `link-open` clients: a server-side file link's digest and content reads and guarded writes, never activity. */
  FILE_LINK_FEATURE,
  /** Lists a link's folders, and takes more files and names. */
  FILE_LINK_FOLDERS_FEATURE,
  /** Offers RunLocalCommand's device and ListCommandTargets (with config.deviceCommands). */
  DEVICE_COMMANDS_FEATURE,
  /** Offers RunLocalCommand's workspace (with config.workspaceCommands) and runs a command approved for this workspace. */
  WORKSPACE_COMMANDS_FEATURE,
  /** Offers the person's own computers in the workspace tools (with config.agentHandovers, or the turn lease's). */
  AGENT_HANDOVERS_WORKER_FEATURE, "drive-v1"].join(",");
