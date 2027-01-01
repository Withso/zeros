package build.zeros.home

import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import build.zeros.core.home.GroupKey
import build.zeros.core.home.HomeGroup
import build.zeros.core.home.OrganizationHome
import build.zeros.core.rooms.SessionRights
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuAnchor
import build.zeros.design.ZerosMenuItem
import build.zeros.design.zerosMenuButton
import build.zeros.home.create.SessionEditor
import build.zeros.home.create.select

internal class ProjectAction(
    val title: String,
    val open: () -> Unit,
    val anchor: ZerosMenuAnchor,
)

internal fun Modifier.projectButton(
    action: ProjectAction?,
    tap: () -> Unit,
): Modifier {
    if (action == null) return this
    return zerosMenuButton(action.anchor)
        .widthIn(min = 48.dp)
        .heightIn(min = 48.dp)
        .combinedClickable(
            role = Role.Button,
            onLongClickLabel = action.title,
            onLongClick = action.open,
            onClick = tap,
        ).wrapContentHeight()
}

private class ProjectMenu(
    val home: OrganizationHome,
) {
    var shown by mutableStateOf<ProjectChoice?>(null)
}

private class ProjectChoice(
    val repository: String,
    val projectId: String?,
    val title: String,
    val anchor: ZerosMenuAnchor,
)

private val LocalProjectMenu = compositionLocalOf<ProjectMenu?> { null }

@Composable
internal fun HomeGroup.projectAction(name: String): ProjectAction? {
    val repository = (key as? GroupKey.Repository)?.name ?: return null
    val menu = LocalProjectMenu.current ?: return null
    val writable =
        rows.map { it.workspace }.filter {
            it.organizationId == menu.home.organizationId && SessionRights.of(it, menu.home.viewerId).mayWrite
        }
    if (writable.isEmpty()) return null
    val ids = writable.mapNotNull { it.project?.id ?: it.projectId }.distinct()
    if (ids.size > 1) return null
    val anchor = remember { ZerosMenuAnchor(gap = 2.dp, offsetX = 5.dp, preferBelow = true) }
    val choice = ProjectChoice(repository, ids.singleOrNull(), stringResource(R.string.outside_new, name), anchor)
    return ProjectAction(choice.title, { menu.shown = choice }, anchor)
}

@Composable
internal fun ProjectActions(
    logos: RepositoryLogos,
    editor: SessionEditor?,
    home: OrganizationHome?,
    content: @Composable () -> Unit,
) {
    if (home == null || editor?.field == null) {
        CompositionLocalProvider(LocalRepositoryLogos provides logos, content = content)
        return
    }
    val menu = remember(home) { ProjectMenu(home) }
    val shown = menu.shown
    Box {
        Box(if (shown != null) Modifier.clearAndSetSemantics {} else Modifier) {
            CompositionLocalProvider(
                LocalRepositoryLogos provides logos,
                LocalProjectMenu provides menu,
                content = content,
            )
        }
        ZerosMenu(
            page = shown,
            name = { it.title },
            onPage = { menu.shown = it },
            anchor = shown?.anchor,
            hasChecks = { false },
        ) { choice ->
            ZerosMenuItem(
                choice.title,
                {
                    menu.shown = null
                    val valid =
                        home.state.value.rows.any {
                            val workspace = it.workspace
                            val project = workspace.project?.id ?: workspace.projectId
                            workspace.organizationId == home.organizationId &&
                                (choice.projectId == null || choice.projectId == project) &&
                                workspace.repository.equals(choice.repository, true) &&
                                SessionRights.of(workspace, home.viewerId).mayWrite
                        }
                    if (valid) editor.select(home, choice.repository, projectId = choice.projectId)
                },
                icon = R.drawable.ic_plus,
            )
        }
    }
}
