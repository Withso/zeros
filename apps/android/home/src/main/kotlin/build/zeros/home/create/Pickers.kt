package build.zeros.home.create

import androidx.activity.compose.BackHandler
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.core.CloudFailure
import build.zeros.core.create.CreateBranch
import build.zeros.core.create.CreateProject
import build.zeros.core.create.CreatePull
import build.zeros.core.create.CreateStart
import build.zeros.core.create.ProjectLevel
import build.zeros.core.create.searchBranches
import build.zeros.core.create.searchPulls
import build.zeros.core.home.OrganizationHome
import build.zeros.core.known
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosFieldBox
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosSheet
import build.zeros.design.ZerosSmallSheet
import build.zeros.design.ZerosTextField
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.home.R
import build.zeros.design.R as DesignR

@Composable
internal fun Pickers(
    editor: SessionEditor,
    home: OrganizationHome,
    sheet: Picker?,
    choose: (CreateProject) -> Unit,
    show: (Picker?) -> Unit,
    close: () -> Unit,
) {
    val draft = editor.draft
    val project = draft.project
    val repos = project?.repositories.orEmpty()
    ZerosSmallSheet(sheet as? Picker.Repositories, { getString(R.string.create_start) }, { show(null) }) {
        androidx.compose.foundation.lazy.LazyColumn(Modifier.padding(16.dp, 3.dp, 16.dp, 10.dp)) {
            items(repos) { repo ->
                Link(repo.repository.substringAfter('/'), draft.startName(repo), repo.repository in draft.starts) {
                    show(Picker.Source(repo))
                }
            }
        }
    }
    val source = sheet as? Picker.Source
    val repo = source?.repo
    val merge = source?.merge == true
    val all = sheet == Picker.Projects
    var pulls by remember(sheet) { mutableStateOf(false) }
    val filter = remember(sheet) { TextFieldState() }
    val query = filter.text.toString()
    var focused by remember(sheet) { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    var retry by remember { mutableIntStateOf(0) }
    var branches by remember(repo) { mutableStateOf<List<CreateBranch>?>(null) }
    var requests by remember(repo) { mutableStateOf<List<CreatePull>?>(null) }
    var failed by remember(repo, pulls) { mutableStateOf(false) }
    val start = repo?.let { draft.starts[it.repository] }
    val target = draft.mergeInto ?: start?.baseBranch ?: repo?.defaultBranch
    val projects = editor.projects
    val list = rememberLazyListState()
    LaunchedEffect(sheet, query, pulls) { list.scrollToItem(0) }
    LaunchedEffect(home, repo, pulls, retry) {
        if (repo == null) return@LaunchedEffect
        failed = false
        try {
            if (pulls) {
                requests = home.createCatalog.pulls(repo.repository)
            } else {
                branches = home.createCatalog.branches(repo.repository)
            }
        } catch (_: CloudFailure) {
            failed = true
        }
    }

    fun back() {
        if (focused) focus.clearFocus()
        when {
            source != null && merge -> show(source.copy(merge = false))
            source != null && repos.size > 1 -> show(Picker.Repositories)
            else -> show(null)
        }
    }
    val failure =
        when {
            all && projects == null && editor.projectsFailed -> R.string.create_projects_failed
            !all && failed && pulls && requests == null -> R.string.create_pulls_failed
            !all && failed && !pulls && branches == null -> R.string.create_branches_failed
            else -> null
        }
    val foot = source != null && !merge && !pulls && !focused && repos.size == 1 && branches != null
    val hasTabs = source != null && !merge && repos.size == 1
    val density = LocalDensity.current
    val window =
        LocalWindowInfo.current.containerSize.height
            .coerceAtLeast(1)
    val searchRoom = with(density) { 280.dp.toPx() } + WindowInsets.ime.getBottom(density)
    ZerosSheet(
        shown = sheet?.takeUnless { it == Picker.Repositories },
        title = {
            getString(
                when {
                    it == Picker.Projects -> R.string.create_projects
                    (it as? Picker.Source)?.merge == true -> R.string.create_merge
                    else -> R.string.create_start
                },
            )
        },
        onClose = ::back,
        list = list,
        opensAt =
            when {
                focused || query.isNotBlank() -> (searchRoom / window).coerceIn(if (all) .675f else .72f, .95f)
                failure != null -> .51f
                all -> .585f
                merge -> .49f
                else -> .63f
            },
        searching = focused,
        side = ROW_SIDE,
        backLabel = if (merge) stringResource(R.string.home_back) else null,
        foot =
            if (foot) {
                { _: Picker ->
                    Box(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
                        Link(stringResource(R.string.create_merge), target, draft.mergeInto != null) {
                            show(checkNotNull(source).copy(merge = true))
                        }
                    }
                }
            } else {
                null
            },
    ) {
        item {
            ZerosFieldBox(Modifier.padding(start = 4.dp, end = 4.dp, bottom = if (hasTabs) 0.dp else 8.dp), 44.dp) {
                Icon(
                    painterResource(DesignR.drawable.ic_search),
                    null,
                    Modifier.padding(start = 17.dp, end = 10.dp).size(17.dp),
                    ZerosColors.fg2,
                )
                ZerosTextField(
                    filter,
                    stringResource(if (all) R.string.create_search_projects else R.string.create_search),
                    Modifier.weight(1f).onFocusChanged { focused = it.isFocused },
                    onImeAction = { focus.clearFocus() },
                )
                if (query.isNotEmpty()) {
                    ZerosIconButton(
                        DesignR.drawable.ic_clear,
                        stringResource(R.string.home_clear),
                        filter::clearText,
                        Modifier.size(48.dp, 44.dp),
                        size = 16.dp,
                        color = ZerosColors.fg2,
                    )
                }
            }
        }
        if (hasTabs) {
            item {
                Row(
                    Modifier
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 4.dp)
                        .selectableGroup(),
                ) {
                    SourceTab(stringResource(R.string.create_branches), !pulls, { pulls = false })
                    SourceTab(
                        stringResource(R.string.home_view_pull_requests),
                        pulls,
                        { pulls = true },
                        Modifier.padding(start = 4.dp),
                    )
                }
            }
        }
        when {
            failure != null -> {
                item {
                    // In the middle of what the sheet leaves below the search.
                    val above = with(density) { (window * .113f).toDp() } - if (hasTabs) 21.dp else 0.dp
                    Box(Modifier.padding(top = (above - LINE_ROOM).coerceAtLeast(0.dp))) {
                        Line(stringResource(failure), stringResource(R.string.home_try_again)) {
                            if (all) editor.refresh(home) else retry++
                        }
                    }
                }
            }

            all && projects != null -> {
                val (personal, shared) = projects.search(query).partition { it.level?.known == ProjectLevel.Personal }
                if (shared.isEmpty() && personal.isEmpty()) item { NoneFound(R.string.create_no_projects) }
                items(shared) { ProjectRow(it, editor, home, choose) }
                if (personal.isNotEmpty()) {
                    item {
                        Text(
                            stringResource(R.string.create_personal),
                            Modifier.padding(horizontal = 8.dp, vertical = 9.dp),
                            ZerosColors.fg2,
                            style = ZerosType.smallLabel,
                        )
                    }
                    items(personal) { ProjectRow(it, editor, home, choose) }
                }
            }

            repo != null && pulls && requests != null -> {
                val found = searchPulls(requests.orEmpty(), query)
                val allowed = found.filter { it.start(repo.repository) != null }
                if (found.isEmpty()) item { NoneFound(R.string.create_no_pulls) }
                items(allowed) { pull ->
                    Choice(pull.title, start?.number == pull.number, "#${pull.number}", {
                        if (editor.draft.project != project || repo !in repos) return@Choice
                        editor.edit(editor.draft.start(repo.repository, pull.start(repo.repository)))
                        close()
                    }) {
                        Icon(
                            painterResource(R.drawable.ic_pull_request),
                            stringResource(if (pull.isDraft) R.string.home_pr_draft else R.string.home_pr_open),
                            Modifier.width(20.dp).size(17.dp),
                            if (pull.isDraft) ZerosColors.fg3 else ZerosColors.greenText,
                        )
                    }
                }
                if (allowed.size < found.size) {
                    item {
                        Text(
                            stringResource(R.string.create_forks),
                            Modifier.padding(horizontal = 8.dp, vertical = 12.dp),
                            ZerosColors.fg3,
                            style = ZerosType.text,
                        )
                    }
                }
            }

            repo != null && !pulls && branches != null -> {
                val found = searchBranches(branches.orEmpty(), query)
                if (found.isEmpty()) item { NoneFound(R.string.create_no_branches) }
                items(found) { branch ->
                    val selected = if (merge) target else draft.startName(repo)
                    Choice(
                        branch.name,
                        branch.name == selected,
                        if (branch.isDefault) {
                            stringResource(
                                R.string.create_default,
                            )
                        } else {
                            null
                        },
                        {
                            val now = editor.draft
                            if (now.project != project || repo !in repos) return@Choice
                            if (merge) {
                                editor.edit(now.copy(mergeInto = branch.name))
                                show(source.copy(merge = false))
                            } else {
                                editor.edit(
                                    now.start(
                                        repo.repository,
                                        CreateStart(branch.name).takeUnless {
                                            branch.name ==
                                                repo.defaultBranch
                                        },
                                    ),
                                )
                                if (repos.size > 1) show(Picker.Repositories) else close()
                            }
                        },
                    )
                }
            }

            else -> {
                item { Box(Modifier.fillMaxWidth().padding(24.dp), Alignment.Center) { ZerosLoader() } }
            }
        }
    }
    if (sheet != null) {
        BackHandler { back() }
        // The keyboard can clear focus in the same dispatch as the sheet receives Back.
        if (focused) BackHandler { focus.clearFocus() }
    }
}

@Composable
private fun NoneFound(
    @StringRes text: Int,
) {
    Box(Modifier.padding(top = 30.dp - LINE_ROOM)) { Line(stringResource(text)) }
}

@Composable
private fun SourceTab(
    title: String,
    chosen: Boolean,
    onSelect: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val touches = remember { MutableInteractionSource() }
    Box(
        modifier
            .heightIn(min = TABS)
            .selectable(chosen, touches, indication = null, role = Role.RadioButton, onClick = onSelect),
        Alignment.Center,
    ) {
        Box(
            Modifier
                .heightIn(min = 34.dp)
                .clip(CircleShape)
                .background(if (chosen) ZerosColors.selectedBg else Color.Transparent)
                .indication(touches, ripple())
                .padding(horizontal = 13.dp),
            Alignment.Center,
        ) {
            Text(title, color = if (chosen) ZerosColors.fg1 else ZerosColors.fg2, style = ZerosType.smallLabel)
        }
    }
}

@Composable
private fun ProjectRow(
    project: CreateProject,
    editor: SessionEditor,
    home: OrganizationHome,
    choose: (CreateProject) -> Unit,
) {
    val note = editor.denial(project)
    if (note != null) LaunchedEffect(home, project) { editor.check(home, project) }
    Choice(project.name, editor.draft.project?.key == project.key, note, { choose(project) }, note == null) {
        ProjectIcon(project)
    }
}

@Composable
private fun Choice(
    name: String,
    chosen: Boolean,
    note: String?,
    onClick: () -> Unit,
    enabled: Boolean = true,
    content: (@Composable RowScope.() -> Unit)? = null,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .then(if (chosen) Modifier.background(ZerosColors.border2) else Modifier)
            .clickable(enabled, role = Role.RadioButton, onClick = onClick)
            .semantics { selected = chosen }
            .heightIn(min = 46.dp)
            .padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        content?.invoke(this)
        Text(
            name.withShortWords(),
            Modifier.weight(1f).padding(start = if (content == null) 0.dp else 12.dp),
            if (enabled) ZerosColors.fg1 else ZerosColors.fg3,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            style = ZerosType.body,
        )
        if (note != null) {
            Text(
                note,
                Modifier.widthIn(max = 160.dp).padding(start = 8.dp),
                ZerosColors.fg3,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                style = ZerosType.small,
            )
        }
        if (chosen) {
            Icon(
                painterResource(DesignR.drawable.ic_check),
                null,
                Modifier.padding(start = 12.dp).size(18.dp),
                ZerosColors.fg1,
            )
        }
    }
}

@Composable
private fun Link(
    title: String,
    value: String?,
    changed: Boolean,
    click: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Button, onClick = click),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            title.withShortWords(),
            Modifier.weight(1f),
            ZerosColors.fg1,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            style = ZerosType.body,
        )
        Text(
            value.orEmpty().withShortWords(),
            Modifier.widthIn(max = 160.dp),
            if (changed) ZerosColors.fg1 else ZerosColors.fg3,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            style = ZerosType.text,
        )
        Icon(
            painterResource(DesignR.drawable.ic_chevron_right),
            null,
            Modifier.padding(start = 6.dp).size(16.dp),
            ZerosColors.fg3,
        )
    }
}

private val ROW_SIDE = 8.dp

/** With the room above and below them. */
private val TABS = 50.dp

/** What a [Line] has around itself. */
private val LINE_ROOM = 12.dp
