package build.zeros.home.create

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import build.zeros.composer.LocalField
import build.zeros.composer.NewSessionPage
import build.zeros.composer.field.LocalSendAlternative
import build.zeros.composer.field.SendAlternative
import build.zeros.core.Organization
import build.zeros.core.composer.AgentNames
import build.zeros.core.create.CreateDraft
import build.zeros.core.create.CreateProblem
import build.zeros.core.create.CreateProject
import build.zeros.core.create.CreateRepository
import build.zeros.core.home.OrganizationHome
import build.zeros.design.ZerosBackBeforeKeyboard
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuAnchor
import build.zeros.design.ZerosMenuBack
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuLine
import build.zeros.design.ZerosMenuRole
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosType
import build.zeros.design.ZerosWorkingMark
import build.zeros.design.withShortWords
import build.zeros.design.zerosMenuButton
import build.zeros.home.R
import build.zeros.home.RepositoryLogo
import kotlinx.coroutines.isActive
import build.zeros.composer.R as FieldR
import build.zeros.design.R as DesignR

private enum class Menu { Settings, Project, Hold }

internal sealed interface Picker {
    data object Projects : Picker

    data object Repositories : Picker

    data class Source(
        val repo: CreateRepository,
        val merge: Boolean = false,
    ) : Picker
}

internal fun CreateDraft.startName(repo: CreateRepository): String? {
    val source = starts[repo.repository]
    return source?.number?.let { "#$it" } ?: source?.branch ?: repo.defaultBranch
}

@Composable
internal fun NewSessionScreen(
    editor: SessionEditor,
    home: OrganizationHome,
    organization: Organization,
    active: Boolean,
    dictate: Boolean,
    onDictate: () -> Unit,
    onClose: () -> Unit,
) {
    val field = editor.field
    if (field == null) {
        Box(Modifier.fillMaxWidth().padding(top = 96.dp), Alignment.Center) {
            if (editor.storageFailed) {
                Line(stringResource(R.string.create_save_failed), stringResource(FieldR.string.composer_close), onClose)
            } else {
                ZerosWorkingMark("opening", size = 20.dp)
            }
        }
        return
    }
    var menu by remember { mutableStateOf<Menu?>(null) }
    var sheet by remember { mutableStateOf<Picker?>(null) }
    val hold = remember { ZerosMenuAnchor(32.dp) }
    val draft = editor.displayDraft
    val project = draft.project
    val gone = editor.problem(organization) == CreateProblem.BranchGone
    val focus = LocalFocusManager.current

    fun pick(next: Picker?) {
        menu = null
        focus.clearFocus()
        sheet = next
    }

    fun branches() {
        val list = project?.repositories.orEmpty()
        val repo = list.singleOrNull() ?: list.find { it.repository == editor.state?.repository && gone }
        pick(if (repo == null) Picker.Repositories else Picker.Source(repo))
    }

    fun choose(next: CreateProject) {
        if (next !in editor.projects?.projects.orEmpty()) return
        if (CreateProblem.NoAccess in editor.access(next).values) return
        if (next != editor.displayDraft.project) editor.edit(editor.draft.choose(next))
        editor.check(home, next)
        sheet = null
        menu = null
        field.state.write()
    }
    LaunchedEffect(project) {
        if (project == null && menu == Menu.Settings) menu = Menu.Project
        if (project == null && sheet != Picker.Projects) sheet = null
    }
    LaunchedEffect(menu, editor.projectsFailed) {
        if (menu == Menu.Project && editor.projects == null && editor.projectsFailed) pick(Picker.Projects)
    }
    LaunchedEffect(home) {
        editor.refresh(home)
        editor.loadAgents(home)
    }
    val page = rememberCoroutineScope()
    val shown by rememberUpdatedState(active)

    fun send(hold: Boolean) {
        val expected = if (hold) Menu.Hold else null
        if (!shown || !page.isActive || menu != expected || sheet != null || field.isCovered) return
        menu = null
        editor.send(hold) { id ->
            if (shown && page.isActive) {
                onClose()
                editor.onSubmitted(home, id)
            }
        }
    }
    DisposableEffect(field, home) {
        field.onSend = { send(false) }
        field.onReload = { editor.loadAgents(home) }
        onDispose {
            field.flush()
            field.onSend = {}
            field.onReload = {}
        }
    }
    val without = stringResource(R.string.create_without)
    val alternative = SendAlternative(without, hold) { menu = Menu.Hold }
    val look = field.look(editor.agent, editor.canCreate(organization))
    CompositionLocalProvider(LocalSendAlternative provides alternative) {
        NewSessionPage(
            stringResource(R.string.create_title),
            field,
            look,
            onClose,
            covered = menu != null || sheet != null || field.isCovered,
            dictate,
            onDictate,
            above = {
                when {
                    editor.storageFailed -> {
                        Line(
                            stringResource(R.string.create_save_failed),
                            stringResource(R.string.home_try_again),
                            editor::save,
                        )
                    }

                    gone -> {
                        val name =
                            editor.state?.branch ?: draft.starts.values
                                .singleOrNull()
                                ?.branch
                        val line =
                            if (name ==
                                null
                            ) {
                                stringResource(R.string.create_missing)
                            } else {
                                stringResource(R.string.create_branch_gone, name)
                            }
                        Line(line, stringResource(R.string.create_another), ::branches)
                    }

                    editor.projects?.projects?.isEmpty() == true -> {
                        Line(stringResource(R.string.create_first))
                    }
                }
            },
            controls = {
                SettingsButton(field, draft, gone, editor.projects?.projects?.isEmpty() == true) {
                    if (project != null) {
                        editor.check(home, project)
                        menu = Menu.Settings
                    } else if (editor.projectsFailed) {
                        pick(Picker.Projects)
                    } else {
                        menu = Menu.Project
                    }
                }
            },
        ) {
            ZerosMenu(
                page = menu,
                name = { stringResource(if (it == Menu.Project) R.string.create_project else R.string.create_title) },
                onPage = { menu = it },
                parent = { if (it == Menu.Project && project != null) Menu.Settings else null },
                anchor = if (menu == Menu.Hold) hold else field.modelAnchor,
                hasChecks = { it == Menu.Project },
            ) { shown ->
                when (shown) {
                    Menu.Settings -> {
                        if (project != null) {
                            ZerosMenuItem(
                                stringResource(R.string.create_project),
                                { menu = Menu.Project },
                                icon = FieldR.drawable.ic_composer_folder,
                                role = ZerosMenuRole.Opens,
                                note = project.name.withShortWords(),
                            )
                            val repos = project.repositories
                            val start =
                                if (repos.size == 1) {
                                    draft.startName(repos.first())
                                } else {
                                    pluralStringResource(R.plurals.create_repositories, repos.size, repos.size)
                                }
                            ZerosMenuItem(
                                stringResource(R.string.create_start),
                                ::branches,
                                role = ZerosMenuRole.Opens,
                                note = start?.withShortWords(),
                            ) {
                                BranchIcon()
                            }
                            val choice = editor.agent.choice
                            val options = editor.agent.offered.options
                            val model = AgentNames.button(choice?.copy(effort = null), options)
                            val effort = choice?.effort?.let { AgentNames.effort(it, choice.agent) }
                            ZerosMenuItem(
                                stringResource(FieldR.string.composer_model),
                                {
                                    menu = null
                                    field.models()
                                },
                                icon = FieldR.drawable.ic_composer_agent,
                                role = ZerosMenuRole.Opens,
                                note = listOfNotNull(model, effort).joinToString(", ").withShortWords(),
                            )
                        }
                    }

                    Menu.Project -> {
                        ZerosMenuBack(stringResource(R.string.create_project), stringResource(R.string.home_back)) {
                            menu = if (project == null) null else Menu.Settings
                        }
                        ProjectChoices(editor, home, ::choose) { pick(Picker.Projects) }
                    }

                    Menu.Hold -> {
                        ZerosMenuItem(without, { send(true) }, icon = R.drawable.ic_plus)
                    }
                }
            }
            Pickers(editor, home, sheet, ::choose, { sheet = it }, {
                sheet = null
                field.state.write()
            })
            val writing = field.state.isFocused && (menu != null || field.state.isCovered)
            BackHandler(writing) { focus.clearFocus() }
            ZerosBackBeforeKeyboard(writing) { focus.clearFocus() }
        }
    }
}

@Composable
private fun SettingsButton(
    field: LocalField,
    draft: CreateDraft,
    gone: Boolean,
    empty: Boolean,
    open: () -> Unit,
) {
    val project = draft.project
    val color =
        when {
            empty -> ZerosColors.fg3
            project == null -> ZerosColors.fg1
            else -> ZerosColors.fg2
        }
    Row(
        Modifier
            .zerosMenuButton(field.modelAnchor)
            .clickable(!empty, role = Role.Button, onClick = open)
            .heightIn(min = 48.dp)
            .padding(horizontal = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Canvas(Modifier.size(19.dp)) {
            val stroke = Stroke(1.5.dp.toPx())
            for (side in listOf(false, true)) {
                val x = size.width * if (side) .68f else .32f
                val y = size.height * if (side) .74f else .26f
                drawCircle(color, size.width * .13f, Offset(x, y), style = stroke)
                drawLine(
                    color,
                    Offset(x, size.height * if (side) .12f else .39f),
                    Offset(x, size.height * if (side) .61f else .88f),
                    stroke.width,
                )
            }
        }
        val title = project?.name ?: stringResource(if (empty) R.string.create_empty else R.string.create_choose)
        val text =
            buildAnnotatedString {
                append(title.withShortWords())
                val repo = project?.repositories?.singleOrNull()
                if (repo != null && draft.starts.containsKey(repo.repository)) {
                    append(" · ")
                    withStyle(SpanStyle(color = if (gone) ZerosColors.redText else color)) {
                        append(draft.startName(repo).orEmpty().withShortWords())
                    }
                }
            }
        Text(
            text,
            Modifier.padding(start = 8.dp),
            color,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            style = ZerosType.body,
        )
    }
}

@Composable
private fun BranchIcon() {
    Canvas(Modifier.size(18.dp)) {
        val stroke = Stroke(1.5.dp.toPx())
        val x = size.width * .25f
        drawCircle(ZerosColors.fg2, x / 2, Offset(x, x * 3), style = stroke)
        drawCircle(ZerosColors.fg2, x / 2, Offset(x * 3, x), style = stroke)
        drawLine(ZerosColors.fg2, Offset(x, x * .5f), Offset(x, x * 2.5f), stroke.width)
        drawLine(ZerosColors.fg2, Offset(x, x * 2), Offset(x * 2.5f, x), stroke.width)
    }
}

@Composable
internal fun ProjectIcon(project: CreateProject) {
    val repo = project.repositories.singleOrNull()
    if (repo == null) {
        Icon(painterResource(R.drawable.ic_layers), null, Modifier.size(20.dp), ZerosColors.fg2)
    } else {
        RepositoryLogo(repo.repository)
    }
}

@Composable
internal fun SessionEditor.denial(project: CreateProject): String? {
    val key = access(project).entries.firstOrNull { it.value == CreateProblem.NoAccess }?.key ?: return null
    return if (key == project.key && project.id != null) {
        stringResource(R.string.create_access)
    } else {
        stringResource(R.string.home_no_access, key.substringAfter('/')).withShortWords()
    }
}

@Composable
private fun ProjectChoices(
    editor: SessionEditor,
    home: OrganizationHome,
    choose: (CreateProject) -> Unit,
    all: () -> Unit,
) {
    val projects = editor.projects?.projects
    if (projects == null && !editor.projectsFailed) {
        val label = stringResource(R.string.create_loading)
        Box(Modifier.fillMaxWidth().heightIn(min = 56.dp).semantics { contentDescription = label }, Alignment.Center) {
            ZerosWorkingMark("projects", size = 20.dp)
        }
        return
    }
    val byKey = projects.orEmpty().associateBy { it.key }
    val keys = listOfNotNull(editor.draft.project?.key) + editor.state?.recent.orEmpty()
    val rows =
        (keys.asSequence() + byKey.keys)
            .distinct()
            .mapNotNull(byKey::get)
            .take(8)
            .toList()
    for (project in rows) {
        LaunchedEffect(home, project) { if (project.key != editor.draft.project?.key) editor.check(home, project) }
        val note = editor.denial(project)
        ZerosMenuItem(
            project.name.withShortWords(),
            { choose(project) },
            isEnabled = note == null,
            note = note,
            role = ZerosMenuRole.Choice(project.key == editor.draft.project?.key),
        ) { ProjectIcon(project) }
    }
    if (rows.isNotEmpty()) ZerosMenuLine()
    ZerosMenuItem(stringResource(R.string.create_all), all, icon = DesignR.drawable.ic_search)
}

@Composable
internal fun Line(
    text: String,
    button: String? = null,
    action: () -> Unit = {},
) {
    Column(
        Modifier.fillMaxWidth().padding(12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text.withShortWords(),
            color = ZerosColors.fg2,
            textAlign = TextAlign.Center,
            style = ZerosType.text,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
        )
        if (button != null) ZerosSmallButton(button, action, Modifier.padding(top = 12.dp))
    }
}
