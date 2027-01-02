package build.zeros.home

import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.core.create.PendingCreate
import build.zeros.core.create.repositoryName
import build.zeros.core.create.withStarts
import build.zeros.core.home.GroupKey
import build.zeros.core.home.HomeGroup
import build.zeros.core.home.HomeGrouping
import build.zeros.core.home.HomeRow
import build.zeros.core.home.HomeView
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.zerosMenuButton
import java.time.ZonedDateTime
import build.zeros.design.R as DesignR

/** The groups of Home with their rows. A tap on a heading folds its group. */
@Composable
internal fun WorkspaceList(
    groups: List<HomeGroup>,
    view: HomeView,
    now: ZonedDateTime,
    list: LazyListState,
    onFold: (GroupKey, Boolean) -> Unit,
    onOpen: (HomeRow) -> Unit,
    modifier: Modifier = Modifier,
    starts: List<PendingCreate> = emptyList(),
    onPending: (String) -> Unit = {},
) {
    val lines = remember(groups, view, starts) { groups.lines(view, starts) }
    KeepPlace(list, remember(lines) { lines.map { it.key } })
    val look = view.rowLook
    LazyColumn(modifier.fillMaxSize().fadingEnd(), list, PaddingValues(bottom = FADE)) {
        items(lines, { it.key }, { it::class }) { line ->
            when (line) {
                is Line.Heading -> {
                    val key = line.group.key
                    GroupHeading(
                        group = line.group,
                        count = line.count,
                        isFolded = line.isFolded,
                        onFold = { onFold(key, !line.isFolded) },
                        modifier =
                            Modifier
                                .animateItem(fadeOutSpec = null)
                                .padding(top = if (line.isFirst || key is GroupKey.Part) 0.dp else 8.dp),
                    )
                }

                is Line.Start -> {
                    PendingRow(line.item, onPending)
                }

                is Line.Row -> {
                    WorkspaceRow(
                        row = line.row,
                        look = look,
                        now = now,
                        showsRepository = line.showsRepository,
                        onClick = { onOpen(line.row) },
                        modifier = Modifier.animateItem(fadeOutSpec = null),
                    )
                }
            }
        }
    }
}

private sealed interface Line {
    val key: String

    class Heading(
        val group: HomeGroup,
        val count: Int,
        val isFolded: Boolean,
        val isFirst: Boolean,
    ) : Line {
        override val key get() = group.key.id
    }

    class Start(
        val item: PendingCreate,
    ) : Line {
        override val key get() = "start-" + item.id
    }

    class Row(
        val row: HomeRow,
        val showsRepository: Boolean,
    ) : Line {
        override val key get() = row.id
    }
}

private fun List<HomeGroup>.lines(
    view: HomeView,
    starts: List<PendingCreate>,
): List<Line> =
    buildList {
        fun add(
            group: HomeGroup,
            showsRepository: Boolean,
            pending: List<PendingCreate> = emptyList(),
        ) {
            val isFolded = group.key != GroupKey.All && view.folds(group.key)
            if (group.key !=
                GroupKey.All
            ) {
                add(Line.Heading(group, group.rows.size + pending.size, isFolded, isFirst = isEmpty()))
            }
            if (isFolded) return
            pending.mapTo(this) { Line.Start(it) }
            if (group.parts.isEmpty()) group.rows.mapTo(this) { Line.Row(it, showsRepository) }
            for (part in group.parts) add(part, showsRepository)
        }
        if (view.grouping == HomeGrouping.Repository) {
            val byRepository = starts.groupBy { it.repositoryName?.lowercase() }
            for (group in view.withStarts(this@lines, starts)) {
                val repository = group.key as? GroupKey.Repository
                add(group, repository == null, byRepository[repository?.name?.lowercase()].orEmpty())
            }
            return@buildList
        }
        starts.mapTo(this) { Line.Start(it) }
        for (group in this@lines) add(group, showsRepository = group.key !is GroupKey.Repository)
    }

internal val HomeView.rowLook: RowLook get() = RowLook(isCompact, showsProjectName)

@Composable
private fun GroupHeading(
    group: HomeGroup,
    count: Int,
    isFolded: Boolean,
    onFold: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val key = group.key
    val isPart = key is GroupKey.Part
    val name = key.title()
    val spoken = pluralStringResource(R.plurals.home_workspaces, count, count)
    val style = if (isPart) ZerosType.part else ZerosType.smallLabel
    val action = group.projectAction(name)
    Row(
        modifier
            .fillMaxWidth()
            .combinedClickable(
                onClickLabel = stringResource(if (isFolded) R.string.home_unfold else R.string.home_fold),
                onLongClickLabel = action?.title,
                onLongClick = action?.open,
                role = Role.Button,
                onClick = onFold,
            ).clearAndSetSemantics {
                if (action != null) {
                    onLongClick(action.title) {
                        action.open()
                        true
                    }
                }
                heading()
                contentDescription = "$name, $spoken"
                val turn = {
                    onFold()
                    true
                }
                if (isFolded) expand(action = turn) else collapse(action = turn)
            }.heightIn(min = if (isPart) 36.dp else 40.dp)
            .padding(start = if (isPart) 48.dp else 16.dp, end = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (key is GroupKey.Repository) {
            RepositoryLogo(key.name)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = name,
                modifier =
                    Modifier
                        .weight(1f, fill = false)
                        .then(if (action == null) Modifier else Modifier.zerosMenuButton(action.anchor)),
                color = ZerosColors.fg2,
                overflow = TextOverflow.Ellipsis,
                maxLines = 1,
                style = style,
            )
            Text(
                text = count.toString(),
                color = ZerosColors.fg3,
                style = style.copy(fontWeight = FontWeight.Normal).withEvenNumbers,
            )
            Icon(
                painterResource(if (isFolded) DesignR.drawable.ic_chevron_right else DesignR.drawable.ic_chevron_down),
                contentDescription = null,
                modifier = Modifier.size(if (isPart) 14.dp else 16.dp),
                tint = ZerosColors.fg3,
            )
        }
    }
}

/** The rows run out softly above what stands below the list. */
internal fun Modifier.fadingEnd(): Modifier =
    drawWithContent {
        drawContent()
        val height = FADE.toPx()
        val top = size.height - height
        val fade = Brush.verticalGradient(listOf(ZerosColors.bg1.copy(alpha = 0f), ZerosColors.bg1), top, size.height)
        drawRect(fade, Offset(0f, top), Size(size.width, height))
    }

private val FADE: Dp = 28.dp
