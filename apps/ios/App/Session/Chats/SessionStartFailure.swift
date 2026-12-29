import Foundation
import ZerosCore

/// Why the last start of a workspace failed and what helps, in the sentences of the Mac (`cloud-v2.ts`).
enum SessionStartFailure {
    /// Nil while it starts or runs, and where the server doesn't say why.
    static func words(_ row: CloudWorkspaceDocument?) -> String? {
        guard let row, let code = row.errorCode else { return nil }
        switch row.state {
        case .known(.failed): break
        // An ordinary stop keeps an older code, and trouble with the connection from while it ran is no failed start.
        case .known(.stopped) where code != "live_connection_unavailable": break
        default: return nil
        }
        var words = String(localized: sentence(row, code))
        // With the sleep rules the button wakes the workspace, and so does the sentence beside it.
        if row.wakesOnUseUntil != nil {
            words = words.replacingOccurrences(of: "Start it", with: "Wake it").replacingOccurrences(of: "start it", with: "wake it")
        }
        // The button beside it stands for that.
        return words.replacingOccurrences(of: " (Start|Wake) it to try again\\.$", with: "", options: .regularExpression)
    }

    private static func sentence(_ row: CloudWorkspaceDocument, _ code: String) -> LocalizedStringResource {
        let canStart = row.state == .known(.stopped) || row.recoverable == true || retried.contains(code)
        guard canStart, !retried.contains(code) else { return errors[code] ?? "This cloud workspace is unavailable." }
        guard creatorIsGone.contains(code) else {
            return kept[code] ?? "This workspace couldn’t start right now. The work is kept. Start it to try again."
        }
        // Without shared work the server names no right to run it.
        return row.canExecute != nil && row.privateOwnerUserId == nil
            ? "This workspace’s Creator no longer has cloud access. The work is kept. An admin can reassign it, then start it again."
            : "This workspace’s Creator no longer has cloud access. The work is kept. Start it when they have access again."
    }

    static let creatorIsGone: Set = ["workspace_creator_required", "member_access_revoked"]

    /// After these the last saved state is kept, and a start restores it once more. Their own words say so.
    private static let retried: Set = [
        "checkpoint_restore_failed", "checkpoint_download_failed", "checkpoint_prerequisites_missing", "checkpoint_repository_missing",
        "execution_first_boot_failed",
    ]

    /// Where the workspace can start again.
    static let kept: [String: LocalizedStringResource] = [
        "worker_boot_timeout":
            "The workspace computer did not start in time. The work is kept. Start it to try again.",
        "cloud_source_checkout_failed":
            "The checkout couldn’t be prepared and your files were kept. Start it to try again.",
        "cloud_source_review_required":
            "Zeros can’t confirm that this is still the same GitHub repository. The work is kept. Start it to try again.",
        "mcp_repository_identity_required":
            "Zeros can’t confirm that this is still the same GitHub repository. The work is kept. Start it to try again.",
        "cloud_repository_setup_review_required":
            "Zeros can’t tell which setup script belongs to this workspace. The work is kept. Start it to try again.",
        "cloud_environment_not_found":
            "This workspace’s saved environment is missing. The work is kept. Start it to try again.",
        "mcp_limit":
            "More than 128 MCP servers are set up. The work is kept. Remove some in Customize → MCP, then start it again.",
    ]

    static let errors: [String: LocalizedStringResource] = [
        "cloud_computer_build_required":
            "Build the Cloud Computer first.",
        "cloud_computer_preparation_failed":
            "The Cloud Computer could not be prepared, so this workspace was not created. Zeros tries again; create the workspace again later.",
        "cloud_create_stopped":
            "Stopped while the Cloud Computer was being prepared, so this workspace was never created. Create a new one when you need it.",
        "cloud_create_archived":
            "Archived while the Cloud Computer was being prepared, so this workspace was never created.",
        "cloud_creator_access_lost":
            "Its creator no longer has cloud access, so this workspace was never created.",
        "cloud_computer_changed":
            "The Cloud Computer was just rebuilt. Create the workspace again.",
        "cloud_source_access_denied":
            "Your GitHub connection can no longer read this repository. Check repository access in Settings → GitHub, then create a new workspace.",
        "repository_branch_not_found":
            "The base branch no longer exists on GitHub. Choose another branch and create a new workspace.",
        "repository_not_installed":
            "This repository was removed from the Cloud Computer. Add it again, then create a new workspace.",
        "cloud_source_review_required":
            "This repository’s identity changed on GitHub. Create a new workspace from it.",
        "github_connection_required":
            "Connect GitHub in Settings → GitHub, then create a new workspace.",
        "github_authorization_expired":
            "Your GitHub connection expired. Reconnect it in Settings → GitHub, then create a new workspace.",
        "pro_required":
            "Creating a cloud workspace requires Pro.",
        "cloud_source_checkout_failed":
            "The repository or base branch could not be checked out. Existing files were retained. Check repository access and the base branch before creating a new workspace.",
        "cloud_environment_path_conflict":
            "An environment file conflicts with an existing file or directory. Choose a different destination in Settings → Environment, then create a new workspace.",
        "cloud_environment_path_untracked_required":
            "Environment file destinations must be untracked. Choose an untracked path in Settings → Environment, then create a new workspace.",
        "cloud_environment_path_ignored_required":
            "Environment file destinations must be ignored by Git. Update the repository’s ignore rules or choose an ignored path, then create a new workspace.",
        "cloud_environment_seed_uncertain":
            "The saved environment could not be prepared safely. Existing files were retained. Check your environment defaults, then create a new workspace.",
        "cloud_environment_pin_changed":
            "This workspace’s saved environment could not be verified. Check your environment defaults, then create a new workspace.",
        "cloud_environment_runtime_required":
            "This workspace needs a newer cloud runtime to prepare its environment. Update the runtime, then create a new workspace.",
        "cloud_create_refused":
            "The workspace computer could not be created. Delete this workspace and create a new one.",
        "worker_boot_timeout":
            "The workspace computer did not start in time. Delete it and create a new one.",
        "sandbox_missing":
            "This workspace’s computer no longer exists. Delete it and create a new one.",
        "checkpoint_restore_failed":
            "This workspace could not be restored from its last checkpoint. Start it to try again.",
        "checkpoint_download_failed":
            "This workspace’s last checkpoint could not be downloaded. Start it to try again.",
        "checkpoint_prerequisites_missing":
            "This workspace’s last checkpoint needs commits that GitHub could not provide. Start it to try again.",
        "checkpoint_repository_missing":
            "This workspace’s repository could not be cloned for its restore. Start it to try again.",
        "checkpoint_corrupt":
            "This workspace’s last checkpoint is damaged and cannot be restored.",
        "execution_first_boot_failed":
            "This cloud workspace couldn’t start cleanly. Start it again; if it happens again, ask an organization owner.",
    ]
}
