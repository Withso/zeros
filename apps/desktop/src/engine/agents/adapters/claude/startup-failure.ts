import type { SDKStartupFailureReason } from "@anthropic-ai/claude-agent-sdk";
import { CLAUDE_ORGANIZATION_STARTUP_MESSAGES } from "@zeros/protocol/claude-startup-notice";

/** Native startup reasons identify the remedy more precisely than prose which
 * may itself mention sign-in or network troubleshooting. Do not invalidate
 * authentication for policy, workspace, or local-runtime failures. */
const STARTUP_RECOVERY = {
  gateway_signin_required: { category: "auth-required", advice: "Sign in to your configured Claude gateway again, then retry." },
  gateway_access_denied: { category: "protocol-error", advice: "Contact your organization's administrator to enable Claude access, then retry." },
  org_pin_api_key_conflict: { category: "protocol-error", advice: "Remove the conflicting API credential and use the organization sign-in required by your administrator." },
  provider_not_allowed: { category: "protocol-error", advice: "Use an API provider allowed by your administrator, or ask them to update the managed Claude settings, then retry." },
  org_verify_failed: { category: "protocol-error", advice: "Check the connection and your required organization sign-in, then retry." },
  org_pin_mismatch: { category: "protocol-error", advice: "Sign in using an organization allowed by your administrator, then retry." },
  managed_settings_invalid: { category: "protocol-error", advice: "Ask your administrator to correct the managed Claude settings, then retry." },
  remote_settings_required_unavailable: { category: "protocol-error", advice: "Restore access to the required managed settings, then retry." },
  org_config_required_unavailable: { category: "protocol-error", advice: CLAUDE_ORGANIZATION_STARTUP_MESSAGES.org_config_required_unavailable },
  org_config_refused: { category: "auth-required", advice: CLAUDE_ORGANIZATION_STARTUP_MESSAGES.org_config_refused },
  proxy_invalid: { category: "protocol-error", advice: "Correct or remove the invalid proxy configuration, then retry." },
  temp_dir_unusable: { category: "protocol-error", advice: "Restore access to Claude's temporary directory, then retry." },
  cwd_unavailable: { category: "protocol-error", advice: "Restore the workspace directory or open an accessible workspace, then retry." },
  shell_tool_missing: { category: "protocol-error", advice: "Install or enable a shell supported by Claude on this machine, then retry." },
  session_held_by_background: { category: "protocol-error", advice: "Wait for the existing background session to finish, or stop it, before retrying." },
  worktree_resume_refused: { category: "protocol-error", advice: "Check the original worktree and Claude's explanation before resuming this chat." },
  worktree_unverified: { category: "protocol-error", advice: "Restore and verify the original worktree before resuming this chat." },
  cli_version_too_old: { category: "protocol-error", advice: "Update the configured Claude runtime or Zeros to a supported version, then retry." },
  bypass_root: { category: "protocol-error", advice: "Run Claude as a regular user instead of root when using bypass permissions." },
  sandbox_required_unavailable: { category: "protocol-error", advice: "Make Claude's sandbox available on this computer, or ask your administrator to change the sandbox requirement, then retry." },
  initialize_not_first: { category: "protocol-error", advice: "Remove any wrapper script around the configured Claude runtime, then retry." },
  config_file_invalid: { category: "protocol-error", advice: "Repair or restore the Claude configuration file named above, then retry." },
  managed_settings_not_delivered: { category: "protocol-error", advice: "Claude couldn't read the managed settings Zeros sent. Update the configured Claude runtime or remove its wrapper script, then retry." },
  initialize_fields_not_delivered: { category: "protocol-error", advice: "Claude couldn't read the chat settings Zeros sent. Update the configured Claude runtime or remove its wrapper script, then retry." },
  sideload_flags_disabled: { category: "protocol-error", advice: "Your administrator doesn't allow extra plugins, agents or MCP servers for Claude. Remove them, then retry." },
  resume_target_not_found: { category: "protocol-error", advice: "Claude couldn't find this conversation to resume. Start a new chat, or restore access to Claude's saved sessions." },
  consumer_terms_review_in_terminal: { category: "protocol-error", advice: "Run claude in Terminal to review Anthropic's updated Consumer Terms, then retry." },
  consumer_terms_accept_on_web: { category: "protocol-error", advice: "Accept Anthropic's updated Consumer Terms on claude.ai, then retry." },
  // The CLI has already removed the ended organization sign-in. Never log out
  // first: that would also delete the person's own login and MCP sign-ins.
  org_signin_ended: { category: "auth-required", advice: "Your organization's Claude sign-in has ended. Sign in again, then retry." },
} satisfies Record<SDKStartupFailureReason, { category: "auth-required" | "protocol-error"; advice: string }>;

export function claudeStartupRecovery(code: string | undefined) {
  return code && Object.hasOwn(STARTUP_RECOVERY, code) ? STARTUP_RECOVERY[code as SDKStartupFailureReason] : undefined;
}
