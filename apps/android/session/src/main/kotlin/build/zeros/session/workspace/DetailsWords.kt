package build.zeros.session.workspace

import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.res.stringResource
import build.zeros.composer.above.LocalWorkspaceSleep
import build.zeros.core.rooms.DetailsChange
import build.zeros.core.rooms.DetailsFailure
import build.zeros.core.rooms.DetailsProblem
import build.zeros.core.rooms.DetailsState
import build.zeros.session.R

/** The part of `owner/name` that people know a repository by. */
internal val String.withoutOwner: String get() = substringAfterLast('/')

@get:StringRes
internal val DetailsState.word: Int
    get() =
        when (this) {
            DetailsState.SettingUp -> R.string.workspace_details_state_setting_up
            DetailsState.Awake -> R.string.workspace_details_state_awake
            DetailsState.Starting -> R.string.workspace_details_state_starting
            DetailsState.Asleep -> R.string.session_asleep
            DetailsState.Stopping -> R.string.above_stopping
            DetailsState.Failed -> R.string.workspace_details_state_failed
            DetailsState.Archived -> R.string.workspace_details_state_archived
        }

/** Why a workspace failed and what helps, in the sentences of the Mac. */
@get:StringRes
internal val DetailsFailure.sentence: Int
    get() {
        if (!isRecoverable) return SENTENCES[code] ?: R.string.workspace_details_failed_other
        if (code == "workspace_creator_required" || code == "member_access_revoked") {
            return if (isTeamWorkspace) {
                R.string.workspace_details_failed_again_creator_team
            } else {
                R.string.workspace_details_failed_again_creator
            }
        }
        return RECOVER_SENTENCES[code] ?: R.string.workspace_details_failed_again_other
    }

/** With the sleep rules the button wakes the workspace, and so does the sentence above it. */
internal fun String.withWake(hasRules: Boolean): String =
    if (hasRules) replace("Start it", "Wake it").replace("start it", "wake it") else this

/** Beside a button that stands for it. */
internal fun String.withoutAgain(): String = replace(Regex(" (Start|Wake) it to try again\\.$"), "")

/** Why the workspace didn't start, for a place with a button that tries again. Null where nobody knows. */
@Composable
internal fun startFailure(): String? {
    val sleep = LocalWorkspaceSleep.current ?: return null
    val failure = sleep.failure.collectAsState().value ?: return null
    return stringResource(failure.sentence).withWake(sleep.hasRules).withoutAgain()
}

private val RECOVER_SENTENCES =
    mapOf(
        "worker_boot_timeout" to R.string.workspace_details_failed_again_worker_boot,
        "cloud_source_checkout_failed" to R.string.workspace_details_failed_again_checkout,
        "cloud_source_review_required" to R.string.workspace_details_failed_again_repository,
        "mcp_repository_identity_required" to R.string.workspace_details_failed_again_repository,
        "cloud_repository_setup_review_required" to R.string.workspace_details_failed_again_setup,
        "cloud_environment_not_found" to R.string.workspace_details_failed_again_environment,
        "mcp_limit" to R.string.workspace_details_failed_again_mcp_limit,
    )

/** Why a tap in the details changed nothing. */
@StringRes
internal fun changeFailure(
    change: DetailsChange,
    problem: DetailsProblem?,
): Int =
    when {
        problem == DetailsProblem.Unreachable -> R.string.workspace_details_change_unreachable
        problem == DetailsProblem.NotAllowed -> R.string.workspace_details_change_not_allowed
        change == DetailsChange.Unarchive -> R.string.workspace_details_change_unarchive
        change == DetailsChange.Start -> R.string.workspace_details_change_start
        problem == DetailsProblem.TooEarly -> R.string.workspace_details_change_archive_later
        else -> R.string.workspace_details_change_archive
    }

private val SENTENCES =
    mapOf(
        "cloud_computer_build_required" to R.string.workspace_details_failed_cloud_computer_build_required,
        "cloud_computer_preparation_failed" to R.string.workspace_details_failed_cloud_computer_preparation_failed,
        "cloud_create_stopped" to R.string.workspace_details_failed_cloud_create_stopped,
        "cloud_create_archived" to R.string.workspace_details_failed_cloud_create_archived,
        "cloud_creator_access_lost" to R.string.workspace_details_failed_cloud_creator_access_lost,
        "cloud_computer_changed" to R.string.workspace_details_failed_cloud_computer_changed,
        "cloud_source_access_denied" to R.string.workspace_details_failed_cloud_source_access_denied,
        "repository_branch_not_found" to R.string.workspace_details_failed_repository_branch_not_found,
        "repository_not_installed" to R.string.workspace_details_failed_repository_not_installed,
        "cloud_source_review_required" to R.string.workspace_details_failed_cloud_source_review_required,
        "github_connection_required" to R.string.workspace_details_failed_github_connection_required,
        "github_authorization_expired" to R.string.workspace_details_failed_github_authorization_expired,
        "pro_required" to R.string.workspace_details_failed_pro_required,
        "cloud_source_checkout_failed" to R.string.workspace_details_failed_cloud_source_checkout_failed,
        "cloud_environment_path_conflict" to R.string.workspace_details_failed_cloud_environment_path_conflict,
        "cloud_environment_path_untracked_required" to
            R.string.workspace_details_failed_cloud_environment_path_untracked_required,
        "cloud_environment_path_ignored_required" to
            R.string.workspace_details_failed_cloud_environment_path_ignored_required,
        "cloud_environment_seed_uncertain" to R.string.workspace_details_failed_cloud_environment_seed_uncertain,
        "cloud_environment_pin_changed" to R.string.workspace_details_failed_cloud_environment_pin_changed,
        "cloud_environment_runtime_required" to R.string.workspace_details_failed_cloud_environment_runtime_required,
        "cloud_create_refused" to R.string.workspace_details_failed_cloud_create_refused,
        "worker_boot_timeout" to R.string.workspace_details_failed_worker_boot_timeout,
        "sandbox_missing" to R.string.workspace_details_failed_sandbox_missing,
        "checkpoint_restore_failed" to R.string.workspace_details_failed_checkpoint_restore_failed,
        "checkpoint_download_failed" to R.string.workspace_details_failed_checkpoint_download_failed,
        "checkpoint_prerequisites_missing" to R.string.workspace_details_failed_checkpoint_prerequisites_missing,
        "checkpoint_repository_missing" to R.string.workspace_details_failed_checkpoint_repository_missing,
        "checkpoint_corrupt" to R.string.workspace_details_failed_checkpoint_corrupt,
        "execution_first_boot_failed" to R.string.workspace_details_failed_execution_first_boot_failed,
    )
