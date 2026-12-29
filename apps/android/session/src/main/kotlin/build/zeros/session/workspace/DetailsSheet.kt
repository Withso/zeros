package build.zeros.session.workspace

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import build.zeros.composer.above.LocalWorkspaceSleep
import build.zeros.core.home.PullRequestState
import build.zeros.core.rooms.Details
import build.zeros.core.rooms.DetailsChange
import build.zeros.core.rooms.DetailsProgress
import build.zeros.core.rooms.DetailsRepository
import build.zeros.core.rooms.DetailsState
import build.zeros.core.rooms.SetupRun
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosSmallSheet
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import kotlinx.coroutines.launch
import java.time.Clock

/** What a tap in the details of a workspace does. Before the ones that lead somewhere, the sheet closes. */
public class DetailsActions(
    /** The name of a branch. */
    public val onCopyBranch: (String) -> Unit,
    /** The page of the pull request of this repository. */
    public val onPullRequest: (DetailsRepository) -> Unit,
    /** The output of the setup. */
    public val onSetup: (String?) -> Unit,
    /** Null for a workspace that has no link. */
    public val onCopyLink: (() -> Unit)?,
    /** True once the server did it, as `DetailsChanges.make` answers. */
    public val onChange: suspend (DetailsChange) -> Boolean,
)

/** Where the session's workspace is and how it is, with what can be done to all of it. */
@Composable
public fun DetailsSheet(
    /** Null while the sheet is closed. */
    details: Details?,
    /** The name of the person who made it, if it is known and someone else. */
    maker: String?,
    /** An agent is at work in one of its sessions, so archiving asks first. */
    isWorking: Boolean,
    progress: DetailsProgress,
    actions: DetailsActions,
    onClose: () -> Unit,
    clock: Clock = Clock.systemDefaultZone(),
) {
    ZerosSmallSheet(details, { it.name.withShortWords() }, onClose) { shown ->
        val scope = rememberCoroutineScope()
        var isAsking by remember { mutableStateOf(false) }
        val change: (DetailsChange) -> Unit = { change ->
            scope.launch {
                val isDone = actions.onChange(change)
                // A workspace that starts shows here how it is getting on.
                if (isDone && change != DetailsChange.Start) onClose()
            }
        }
        Column(Modifier.padding(top = 3.dp).weight(1f, fill = false).verticalScroll(rememberScrollState())) {
            Repositories(shown.repositories, actions.onCopyBranch) {
                onClose()
                actions.onPullRequest(it)
            }
            StateRow(shown, progress) { change(DetailsChange.Start) }
            MakerRow(shown, maker, clock)
            for (run in shown.setups) {
                val open = {
                    onClose()
                    actions.onSetup(run.repository)
                }
                SetupRow(run, clock, open.takeIf { shown.rights.mayWrite })
            }
            val archive =
                when {
                    shown.rights.mayUnarchive -> DetailsChange.Unarchive
                    shown.rights.mayArchive -> DetailsChange.Archive
                    else -> null
                }
            if (actions.onCopyLink != null || archive != null) {
                HorizontalDivider(Modifier.padding(horizontal = 16.dp, vertical = 6.dp), 1.dp, ZerosColors.border2)
            }
            if (actions.onCopyLink != null) {
                Entry(
                    R.drawable.ic_workspace_link,
                    stringResource(R.string.workspace_details_copy_link),
                    onClick = actions.onCopyLink,
                )
            }
            if (archive != null) {
                ChangeRow(archive, progress) {
                    if (archive == DetailsChange.Archive && isWorking) isAsking = true else change(archive)
                }
            }
            Spacer(Modifier.height(4.dp))
        }
        if (isAsking) {
            WorkspaceDialog(
                title = stringResource(R.string.workspace_details_archive_question),
                confirm = stringResource(R.string.workspace_details_archive_anyway),
                onConfirm = {
                    isAsking = false
                    change(DetailsChange.Archive)
                },
                onCancel = { isAsking = false },
            ) {
                Text(
                    stringResource(R.string.workspace_details_archive_ends, shown.name).withShortWords(),
                    color = ZerosColors.fg2,
                    style = ZerosType.text,
                )
            }
        }
    }
}

/** Each repository with its own branch and pull request below it. What nobody reported yet is left out. */
@Composable
private fun Repositories(
    repositories: List<DetailsRepository>,
    onCopyBranch: (String) -> Unit,
    onPullRequest: (DetailsRepository) -> Unit,
) {
    val names = repositories.map { it.repository.withoutOwner }
    repositories.forEachIndexed { index, repository ->
        // Two owners can have a repository of the same name.
        val name = names[index].takeIf { one -> names.count { it == one } == 1 } ?: repository.repository
        Entry(R.drawable.ic_workspace_repository, name, stringResource(R.string.workspace_details_repository))
        repository.branch?.let { branch ->
            WorkspaceRow(
                branch.withShortWords(),
                Read,
                note = stringResource(R.string.workspace_details_branch),
                endPadding = 2.dp,
                start = { EntryIcon(R.drawable.ic_workspace_branch) },
            ) {
                ZerosIconButton(
                    R.drawable.ic_workspace_copy,
                    stringResource(R.string.workspace_details_copy_branch),
                    { onCopyBranch(branch) },
                    size = 17.dp,
                    color = ZerosColors.fg2,
                )
            }
        }
        repository.pullRequest?.let { pullRequest ->
            val state = stringResource(pullRequest.state.word)
            Entry(
                R.drawable.ic_workspace_pull_request,
                stringResource(R.string.workspace_details_pr_name, pullRequest.number, state),
                stringResource(R.string.workspace_pull),
                onClick = { onPullRequest(repository) },
            ) { Opens() }
        }
    }
}

@Composable
private fun StateRow(
    details: Details,
    progress: DetailsProgress,
    onStart: () -> Unit,
) {
    val kind = stringResource(R.string.workspace_details_cloud)
    val state = details.state
    // A state that this version doesn't know is left out, and the rest of the row still holds.
    Entry(
        R.drawable.ic_workspace_cloud,
        if (state == null) kind else stringResource(state.word),
        kind.takeIf { state != null },
    )
    val failure = details.failure ?: return
    val hasRules = LocalWorkspaceSleep.current?.hasRules == true
    val sentence = stringResource(failure.sentence)
    Column(Modifier.padding(start = 48.dp, end = 16.dp, bottom = 8.dp)) {
        Text(if (hasRules) sentence.withWake() else sentence, color = ZerosColors.fg2, style = ZerosType.small)
        if (details.rights.mayStart) {
            ZerosSmallButton(
                stringResource(if (hasRules) R.string.workspace_wake else R.string.workspace_start),
                onStart,
                Modifier.padding(top = 4.dp),
                isEnabled = progress.running == null,
                busy = progress.running == DetailsChange.Start,
            )
        }
    }
    ChangeFailure(DetailsChange.Start, progress)
}

@Composable
private fun MakerRow(
    details: Details,
    maker: String?,
    clock: Clock,
) {
    val name =
        if (details.isMine) {
            stringResource(
                R.string.workspace_details_you,
            )
        } else {
            maker?.takeUnless(String::isBlank)
        }
    val made = details.madeAt?.let { stringResource(R.string.workspace_details_made, longDay(it, clock)) }
    // Someone who isn't in the organization any more has no name, but the day still counts.
    val text = name ?: made ?: return
    Entry(R.drawable.ic_workspace_person, text, made.takeIf { name != null })
}

@Composable
private fun SetupRow(
    run: SetupRun,
    clock: Clock,
    onClick: (() -> Unit)?,
) {
    val label = stringResource(run.state.entry)
    val note = setupNote(run, clock)
    WorkspaceRow(
        label,
        Read.setupAction(run, label),
        note = note.takeIf { run.repositoryName == null },
        onClick = onClick,
        start = { EntryIcon(R.drawable.ic_workspace_terminal) },
        caption =
            if (run.repositoryName == null) {
                null
            } else {
                { SetupCaption(run, note, ZerosColors.fg3, ZerosType.small) }
            },
    ) { if (onClick != null) Opens() }
}

/** "48s, today at 9:02", as far as it is known. */
@Composable
private fun setupNote(
    run: SetupRun,
    clock: Clock,
): String? {
    if (run.state == SetupRun.State.Running) return run.startedAt?.let { counting(it, clock) }
    val how = run.why() ?: run.took?.takeIf { run.state == SetupRun.State.Succeeded }?.inWords()
    val at = run.finishedAt ?: return how
    if (!isToday(at, clock)) {
        val day = longDay(at, clock)
        return how?.let { stringResource(R.string.workspace_details_and, it, day) } ?: day
    }
    val time = timeOfDay(at, clock)
    return how?.let { stringResource(R.string.workspace_setup_ended_today, it, time) }
        ?: stringResource(R.string.workspace_setup_ended_only_today, time)
}

@Composable
private fun ChangeRow(
    change: DetailsChange,
    progress: DetailsProgress,
    onClick: () -> Unit,
) {
    val isArchive = change == DetailsChange.Archive
    val words = if (isArchive) R.string.workspace_details_archive else R.string.workspace_unarchive
    Entry(
        R.drawable.ic_workspace_archive,
        stringResource(words),
        onClick = onClick.takeIf { progress.running == null },
    ) {
        if (progress.running == change) {
            val loading = stringResource(R.string.chat_busy)
            ZerosLoader(Modifier.semantics { contentDescription = loading }, 18.dp)
        }
    }
    ChangeFailure(change, progress)
}

@Composable
private fun ChangeFailure(
    change: DetailsChange,
    progress: DetailsProgress,
) {
    if (progress.failed != change) return
    Text(
        stringResource(changeFailure(change, progress.problem)),
        Modifier
            .padding(start = 48.dp, end = 16.dp, bottom = 8.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
        ZerosColors.redText,
        style = ZerosType.small,
    )
}

@Composable
private fun Entry(
    @DrawableRes icon: Int,
    text: String,
    note: String? = null,
    onClick: (() -> Unit)? = null,
    content: @Composable () -> Unit = {},
) {
    WorkspaceRow(text.withShortWords(), Read, note, onClick = onClick, start = { EntryIcon(icon) }) { content() }
}

@Composable
private fun EntryIcon(
    @DrawableRes icon: Int,
) {
    Icon(painterResource(icon), null, Modifier.size(18.dp), ZerosColors.fg2)
}

/** A screen reader reads both lines of a row as one, also where a tap does nothing. */
private val Read = Modifier.semantics(mergeDescendants = true) {}

@get:StringRes
private val PullRequestState.word: Int
    get() =
        when (this) {
            PullRequestState.Open -> R.string.chat_text_open_picture
            PullRequestState.Draft -> R.string.workspace_pull_draft
            PullRequestState.Merged -> R.string.workspace_pull_merged
            PullRequestState.Closed -> R.string.workspace_pull_closed
        }
