package build.zeros.home

import android.text.format.DateFormat
import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import build.zeros.core.home.AgeUnit
import build.zeros.core.home.AgentStatus
import build.zeros.core.home.GroupKey
import build.zeros.core.home.HomeNotice
import build.zeros.core.home.PullRequestMark
import build.zeros.core.home.PullRequestState
import build.zeros.core.home.Recency
import build.zeros.core.home.RowAge
import build.zeros.core.home.RowState
import build.zeros.core.home.WorkspaceOwner
import build.zeros.design.ZerosColors
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/** The part of `owner/name` that people know a repository by. */
internal val String.repositoryName: String get() = substringAfterLast('/')

/** What the row says itself. Null where it says when the workspace was last active. */
@get:StringRes
internal val RowState.word: Int?
    get() =
        when (this) {
            RowState.MachineFailed -> R.string.home_state_machine_failed
            RowState.SetupFailed -> R.string.home_state_setup_failed
            RowState.NeedsInput -> R.string.home_state_needs_input
            RowState.Working -> R.string.home_state_working
            RowState.Done -> R.string.home_state_done
            RowState.Asleep -> R.string.home_state_asleep
            RowState.Idle, RowState.Archived -> null
        }

internal val RowState.color: Color
    get() =
        when (this) {
            RowState.MachineFailed, RowState.SetupFailed -> ZerosColors.redText
            RowState.NeedsInput -> ZerosColors.orangeText
            RowState.Done -> ZerosColors.violetText
            RowState.Working, RowState.Asleep, RowState.Idle, RowState.Archived -> ZerosColors.fg3
        }

internal val PullRequestState.color: Color
    get() =
        when (this) {
            PullRequestState.Open -> ZerosColors.fg2
            PullRequestState.Draft -> ZerosColors.fg3
            PullRequestState.Merged -> ZerosColors.violetText
            PullRequestState.Closed -> ZerosColors.redText
        }

@Composable
@ReadOnlyComposable
internal fun PullRequestMark.spoken(): String =
    pluralStringResource(
        when (state) {
            PullRequestState.Open -> R.plurals.home_pr_open_count
            PullRequestState.Draft -> R.plurals.home_pr_draft_count
            PullRequestState.Merged -> R.plurals.home_pr_merged_count
            PullRequestState.Closed -> R.plurals.home_pr_closed_count
        },
        count,
        count,
    )

/** "5 hours ago", "Yesterday". */
@Composable
@ReadOnlyComposable
internal fun RowAge.words(): String =
    when (unit) {
        AgeUnit.Now -> stringResource(R.string.home_age_now)
        AgeUnit.Minutes -> pluralStringResource(R.plurals.home_age_minutes, count, count)
        AgeUnit.Hours -> pluralStringResource(R.plurals.home_age_hours, count, count)
        AgeUnit.Days if count == 1 -> stringResource(R.string.home_age_yesterday)
        AgeUnit.Days -> pluralStringResource(R.plurals.home_age_days, count, count)
        AgeUnit.Weeks -> pluralStringResource(R.plurals.home_age_weeks, count, count)
        AgeUnit.Months -> pluralStringResource(R.plurals.home_age_months, count, count)
        AgeUnit.Years if count == 1 -> stringResource(R.string.home_age_last_year)
        AgeUnit.Years -> pluralStringResource(R.plurals.home_age_years, count, count)
    }

/** "5h". A short age has no weeks and no months. */
@Composable
@ReadOnlyComposable
internal fun RowAge.letters(): String =
    when (unit) {
        AgeUnit.Now -> stringResource(R.string.home_age_short_now)
        AgeUnit.Minutes -> stringResource(R.string.home_age_short_minutes, count)
        AgeUnit.Hours -> stringResource(R.string.home_age_short_hours, count)
        AgeUnit.Days, AgeUnit.Weeks, AgeUnit.Months -> stringResource(R.string.home_age_short_days, count)
        AgeUnit.Years -> stringResource(R.string.home_age_short_years, count)
    }

/** "26 December", or as the language of the phone puts it. */
@Composable
@ReadOnlyComposable
internal fun day(
    at: Instant,
    zone: ZoneId,
): String {
    val locale = LocalConfiguration.current.locales[0]
    val pattern = DateFormat.getBestDateTimePattern(locale, "dMMMM")
    return DateTimeFormatter.ofPattern(pattern, locale).format(at.atZone(zone))
}

@get:StringRes
internal val HomeNotice.word: Int
    get() =
        when (this) {
            HomeNotice.Offline -> R.string.home_notice_offline
            HomeNotice.Reconnecting -> R.string.home_notice_reconnecting
            HomeNotice.NotUpToDate -> R.string.home_notice_missed
            HomeNotice.ViewOnly -> R.string.home_notice_view_only
        }

/** The heading of a group. A part is called by its own name. */
@Composable
@ReadOnlyComposable
internal fun GroupKey.title(): String =
    when (this) {
        GroupKey.All -> stringResource(R.string.home_all)
        GroupKey.Archived -> stringResource(R.string.home_archived)
        is GroupKey.Repository -> name.repositoryName
        is GroupKey.Status -> stringResource(status.title)
        is GroupKey.Owner -> stringResource(owner.title)
        is GroupKey.PullRequest -> stringResource(state.title)
        is GroupKey.Updated -> stringResource(recency.title)
        is GroupKey.Part -> part.title()
    }

@get:StringRes
internal val AgentStatus.title: Int
    get() =
        when (this) {
            AgentStatus.NeedsYou -> R.string.home_status_needs_you
            AgentStatus.Working -> R.string.home_state_working
            AgentStatus.Idle -> R.string.home_status_idle
        }

@get:StringRes
internal val WorkspaceOwner.title: Int
    get() =
        when (this) {
            WorkspaceOwner.Mine -> R.string.home_owner_mine
            WorkspaceOwner.Following -> R.string.home_owner_following
        }

@get:StringRes
internal val PullRequestState?.title: Int
    get() =
        when (this) {
            null -> R.string.home_pr_none
            PullRequestState.Open -> R.string.home_pr_open
            PullRequestState.Draft -> R.string.home_pr_draft
            PullRequestState.Merged -> R.string.home_pr_merged
            PullRequestState.Closed -> R.string.home_pr_closed
        }

@get:StringRes
private val Recency.title: Int
    get() =
        when (this) {
            Recency.Today -> R.string.home_updated_today
            Recency.Yesterday -> R.string.home_age_yesterday
            Recency.ThisWeek -> R.string.home_updated_week
            Recency.ThisMonth -> R.string.home_updated_month
            Recency.Older -> R.string.home_updated_older
        }
