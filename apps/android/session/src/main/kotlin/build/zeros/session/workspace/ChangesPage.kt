package build.zeros.session.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.movableContentOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import build.zeros.core.Workspace
import build.zeros.core.changes.ChangedFile
import build.zeros.core.changes.ChangedFiles
import build.zeros.core.changes.ChangesState
import build.zeros.core.changes.Comparison
import build.zeros.core.changes.PullRequestRefusal
import build.zeros.core.changes.Wakefulness
import build.zeros.core.changes.checkout
import build.zeros.design.ZerosBack
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuRole
import build.zeros.design.ZerosPill
import build.zeros.design.ZerosRefresh
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

public interface ChangesActions {
    public fun compare(comparison: Comparison)

    public fun openFile(file: ChangedFile)

    public fun closeFile()

    /** Reads everything on the screen again. */
    public suspend fun refresh()

    /** Wakes the workspace. */
    public fun start()

    /** Lets the agent do it. */
    public fun createPullRequest()

    public fun copy(text: String)

    public fun openLink(url: String)
}

/** What the changes are of. */
public data class ChangesPlace(
    /** The repository's name, without its owner. */
    val name: String,
    val branch: String,
    /** The pull request on GitHub, or the repository while there is none. */
    val link: String,
) {
    public companion object {
        public fun of(
            workspace: Workspace,
            state: ChangesState,
        ): ChangesPlace {
            val checkout = state.checkout ?: workspace.checkout
            return ChangesPlace(
                name = checkout.repository.substringAfterLast('/'),
                branch = checkout.branch,
                link = state.pullRequestUrl ?: "https://github.com/${checkout.repository}",
            )
        }
    }
}

/** All changed files and, over them, the one that is open. */
@Composable
public fun ChangesPages(
    state: ChangesState,
    place: ChangesPlace,
    textSize: FileTextSize,
    actions: ChangesActions,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    fromReview: Boolean = false,
) {
    var showsMenu by remember { mutableStateOf(false) }
    val lists = Comparison.entries.associateWith { key(it) { rememberLazyListState() } }
    val reading = rememberChangesReading(actions::refresh)
    // While its page fades away, the file that was left stays on it.
    var file by remember { mutableStateOf(state.file) }
    if (state.file != null) file = state.file

    Box(modifier.fillMaxSize().background(ZerosColors.bg3)) {
        // Nothing behind an open menu can be reached, by a screen reader neither.
        Box(if (showsMenu) Modifier.clearAndSetSemantics {} else Modifier) {
            ZerosBack(
                current = if (state.file == null) ChangesPageName.List else ChangesPageName.File,
                behind = ChangesPageName.List.takeIf { state.file != null },
                onBack = actions::closeFile,
                isEnabled = !showsMenu,
            ) { page ->
                val open = file
                if (page == ChangesPageName.List || open == null) {
                    ChangesPage(
                        state = state,
                        place = place,
                        fromReview = fromReview,
                        list = lists.getValue(state.comparison),
                        reading = reading,
                        actions = actions,
                        onMenu = { showsMenu = true },
                        onBack = onBack,
                    )
                } else {
                    FilePage(
                        file = open,
                        wakefulness = state.wakefulness,
                        textSize = textSize,
                        reading = reading,
                        onFile = actions::openFile,
                        onStart = actions::start,
                        onBack = actions::closeFile,
                    )
                }
            }
        }
        ZerosMenu(
            page = Unit.takeIf { showsMenu },
            name = { stringResource(R.string.session_more) },
            onPage = { showsMenu = it != null },
            hasChecks = { fromReview },
        ) {
            if (fromReview) {
                for (choice in state.comparisons.filterNot { it == Comparison.ThisTurn }) {
                    ZerosMenuItem(stringResource(choice.label), {
                        showsMenu = false
                        actions.compare(choice)
                    }, role = ZerosMenuRole.Choice(!state.showingNewWork && state.comparison == choice))
                }
            }
            ChangesMenu(state.canRefresh, place, reading, actions) { showsMenu = false }
        }
    }
}

private enum class ChangesPageName { List, File }

/** What a turn changed never changes again, and a workspace that sleeps has nothing new. */
private val ChangesState.canRefresh: Boolean
    get() = wakefulness == Wakefulness.Awake && comparison != Comparison.ThisTurn

@Composable
private fun ChangesMenu(
    canRefresh: Boolean,
    place: ChangesPlace,
    reading: ChangesReading,
    actions: ChangesActions,
    onClose: () -> Unit,
) {
    if (canRefresh) {
        ZerosMenuItem(
            text = stringResource(R.string.workspace_refresh),
            onClick = {
                onClose()
                reading.start(ChangesReading.Place.List)
            },
            icon = R.drawable.ic_workspace_changes_refresh,
        )
    }
    if (place.branch.isNotBlank()) {
        ZerosMenuItem(
            text = stringResource(R.string.workspace_changes_copy_branch),
            onClick = {
                onClose()
                actions.copy(place.branch)
            },
            icon = R.drawable.ic_workspace_copy,
        )
    }
    ZerosMenuItem(
        text = stringResource(R.string.workspace_open_on_github),
        onClick = {
            onClose()
            actions.openLink(place.link)
        },
        icon = R.drawable.ic_workspace_browser,
    )
}

@Composable
private fun ChangesPage(
    state: ChangesState,
    place: ChangesPlace,
    list: LazyListState,
    fromReview: Boolean,
    reading: ChangesReading,
    actions: ChangesActions,
    onMenu: () -> Unit,
    onBack: () -> Unit,
) {
    val files = state.files?.takeIf { it.files.isNotEmpty() }
    Column(Modifier.fillMaxSize()) {
        StatusTitle(
            title = stringResource(R.string.above_changes),
            onBack = onBack,
            note =
                files?.let {
                    val count = pluralStringResource(R.plurals.workspace_changes_files, it.files.size, it.files.size)
                    noteWith(count, changedLines(it.additions, it.deletions))
                },
            content = {
                ZerosIconButton(R.drawable.ic_workspace_more, stringResource(R.string.session_more), onMenu)
            },
        )
        if (!fromReview) {
            Comparisons(state.comparisons, state.comparison, actions::compare)
        } else if (state.showingNewWork) {
            StatusNote(stringResource(R.string.status_changes_after_merge))
        } else if (state.comparison != Comparison.WholeBranch) {
            StatusNote(stringResource(state.comparison.label))
        }
        Box(Modifier.weight(1f)) {
            if (state.files == null) {
                NothingYet(state, reading, actions::start)
            } else {
                // Sleep removes pull-to-refresh while the same list stays under the reader's finger.
                val rows = remember { movableContentOf<@Composable () -> Unit> { it() } }
                val isOld = state.canRefresh && state.failure != null && reading.place == null
                val content = @Composable { Files(files, place, list, actions, state.opensFiles, hasPill = isOld) }
                if (state.canRefresh) {
                    ZerosRefresh(
                        isRefreshing = reading.place == ChangesReading.Place.List,
                        onRefresh = { reading.start(ChangesReading.Place.List) },
                        label = stringResource(R.string.workspace_refreshing),
                        modifier = Modifier.fillMaxSize(),
                    ) {
                        if (isOld) {
                            Box(Modifier.fillMaxWidth(), Alignment.Center) {
                                ZerosPill(stringResource(R.string.workspace_not_up_to_date)) {
                                    reading.start(ChangesReading.Place.List)
                                }
                            }
                        }
                        rows(content)
                    }
                } else {
                    rows(content)
                }
            }
        }
        if (!fromReview && (state.offersPullRequest || state.isAskingForPullRequest || state.refusal != null)) {
            PullRequestAction(state, actions::createPullRequest)
        }
    }
}

/** "5 files · +149 −105" */
internal fun noteWith(
    text: String,
    changed: AnnotatedString,
): AnnotatedString =
    buildAnnotatedString {
        append(text)
        if (text.isNotEmpty() && changed.isNotEmpty()) append(" · ")
        append(changed)
    }

/** Why there is no list. */
@Composable
private fun NothingYet(
    state: ChangesState,
    reading: ChangesReading,
    onStart: () -> Unit,
) {
    val isTryingAgain = reading.place == ChangesReading.Place.Button
    if (state.wakefulness != Wakefulness.Awake) {
        WorkspaceAsleep(state.wakefulness, R.string.workspace_changes_failed, onStart, above = ComparisonsHeight)
    } else if (state.failure != null || isTryingAgain) {
        PageQuiet(
            text = stringResource(R.string.workspace_changes_failed),
            action = stringResource(R.string.chat_try_again),
            busy = isTryingAgain,
            above = ComparisonsHeight,
        ) { reading.start(ChangesReading.Place.Button) }
    } else {
        PageLoader(stringResource(R.string.workspace_changes_loading))
    }
}

@Composable
private fun Files(
    /** Null if nothing changed. */
    files: ChangedFiles?,
    place: ChangesPlace,
    list: LazyListState,
    actions: ChangesActions,
    opensFiles: Boolean,
    hasPill: Boolean,
) {
    LazyColumn(Modifier.fillMaxSize(), list, PaddingValues(bottom = if (files == null) 0.dp else 16.dp)) {
        if (files == null) {
            // It doesn't scroll, but as a list it can be pulled down.
            item {
                PageQuiet(
                    text = stringResource(R.string.workspace_changes_none),
                    modifier = Modifier.fillParentMaxSize(),
                    above = if (hasPill) ComparisonsHeight + 48.dp else ComparisonsHeight,
                )
            }
        }
        for (folder in files?.folders.orEmpty()) {
            // No file is called like this.
            item("${folder.files.first().path}/", "folder") { ChangedFolderRow(folder.path.ifEmpty { place.name }) }
            items(folder.files, { it.path }, { "file" }) { file ->
                ChangedFileRow(file, if (opensFiles) ({ actions.openFile(file) }) else null)
            }
        }
    }
}

/** The button that lets the agent write and open the pull request, with the reason above it when that can't be. */
@Composable
internal fun PullRequestAction(
    state: ChangesState,
    onClick: () -> Unit,
) {
    Column(
        // The button takes 4 more above and below than it shows.
        Modifier.fillMaxWidth().padding(start = 16.dp, top = 4.dp, end = 16.dp, bottom = 6.dp),
        Arrangement.spacedBy(4.dp),
    ) {
        state.refusal?.let { refusal ->
            Text(
                refusal.words,
                Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
                ZerosColors.fg2,
                textAlign = TextAlign.Center,
                style = ZerosType.small,
            )
        }
        val isAsking = state.isAskingForPullRequest
        if (!state.offersPullRequest && !isAsking) return@Column
        val busy = stringResource(R.string.workspace_changes_creating_pr)
        WorkspaceButton(
            text = stringResource(R.string.workspace_changes_create_pr),
            onClick = onClick,
            modifier = Modifier.fillMaxWidth().semantics { if (isAsking) stateDescription = busy },
            busy = isAsking,
        )
    }
}

internal val PullRequestRefusal.words: String
    @Composable
    get() =
        when (this) {
            PullRequestRefusal.NotConnected -> {
                stringResource(R.string.workspace_changes_pr_not_connected)
            }

            PullRequestRefusal.ConnectionRefused -> {
                stringResource(R.string.workspace_changes_pr_connection_refused)
            }

            PullRequestRefusal.RepositoryOutOfReach -> {
                stringResource(R.string.workspace_changes_pr_out_of_reach)
            }

            PullRequestRefusal.NotAllowed -> {
                stringResource(R.string.workspace_changes_pr_not_allowed)
            }

            PullRequestRefusal.OrganizationSignIn -> {
                stringResource(R.string.workspace_changes_pr_sign_in)
            }

            PullRequestRefusal.ConnectionSuspended -> {
                stringResource(R.string.workspace_changes_pr_suspended)
            }

            PullRequestRefusal.Refused -> {
                stringResource(R.string.workspace_changes_pr_refused)
            }

            PullRequestRefusal.NotVerified -> {
                stringResource(R.string.workspace_changes_pr_not_verified)
            }

            PullRequestRefusal.DestinationNotVerified -> {
                stringResource(R.string.workspace_changes_pr_destination)
            }

            is PullRequestRefusal.FirstCommitMissing -> {
                stringResource(
                    R.string.workspace_changes_pr_first_commit,
                    branch?.withShortWords() ?: stringResource(R.string.workspace_changes_pr_default_branch),
                )
            }
        }

/** Of the row above the list, so a quiet line stands where it does on other pages. */
private val ComparisonsHeight = 42.dp
