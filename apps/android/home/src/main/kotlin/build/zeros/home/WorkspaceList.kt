package build.zeros.home

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.core.home.GroupKey
import build.zeros.core.home.HomeGroup
import build.zeros.core.home.HomeRow
import build.zeros.core.home.HomeView
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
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
) {
    // At the top the list stays at the top when its order changes. Elsewhere it stays with the rows on screen.
    DisposableEffect(groups) {
        if (list.firstVisibleItemIndex == 0 && !list.isScrollInProgress) {
            list.requestScrollToItem(0, list.firstVisibleItemScrollOffset)
        }
        onDispose {}
    }
    val look = view.rowLook
    LazyColumn(modifier.fillMaxSize().fadingEnd(), list, PaddingValues(bottom = FADE)) {
        fun rows(
            group: HomeGroup,
            showsRepository: Boolean,
        ) = items(group.rows.size, key = { group.rows[it].id }, contentType = { ROW }) {
            val row = group.rows[it]
            WorkspaceRow(row, look, now, showsRepository, { onOpen(row) }, Modifier.animateItem())
        }

        groups.forEachIndexed { index, group ->
            val isFolded = view.folds(group.key)
            val namesRepository = group.key is GroupKey.Repository
            if (group.key != GroupKey.All) heading(group, isFolded, isFirst = index == 0, onFold)
            if (isFolded && group.key != GroupKey.All) return@forEachIndexed
            if (group.parts.isEmpty()) rows(group, showsRepository = !namesRepository)
            for (part in group.parts) {
                val isPartFolded = view.folds(part.key)
                heading(part, isPartFolded, isFirst = false, onFold)
                if (!isPartFolded) rows(part, showsRepository = !namesRepository)
            }
        }
    }
}

internal val HomeView.rowLook: RowLook get() = RowLook(isCompact, showsProjectName)

private fun LazyListScope.heading(
    group: HomeGroup,
    isFolded: Boolean,
    isFirst: Boolean,
    onFold: (GroupKey, Boolean) -> Unit,
) {
    item(group.key.id, HEADING) {
        GroupHeading(
            group,
            isFolded,
            { onFold(group.key, !isFolded) },
            Modifier.animateItem().padding(top = if (isFirst || group.key is GroupKey.Part) 0.dp else 8.dp),
        )
    }
}

@Composable
private fun GroupHeading(
    group: HomeGroup,
    isFolded: Boolean,
    onFold: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val key = group.key
    val isPart = key is GroupKey.Part
    val name = key.title()
    val count = pluralStringResource(R.plurals.home_workspaces, group.rows.size, group.rows.size)
    val style = if (isPart) ZerosType.part else ZerosType.smallLabel
    Row(
        modifier
            .fillMaxWidth()
            .clickable(
                onClickLabel = stringResource(if (isFolded) R.string.home_unfold else R.string.home_fold),
                role = Role.Button,
                onClick = onFold,
            ).clearAndSetSemantics {
                heading()
                contentDescription = "$name, $count"
            }.heightIn(min = if (isPart) 40.dp else 48.dp)
            .padding(start = if (isPart) 56.dp else 16.dp, end = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (key is GroupKey.Repository) {
            Box(Modifier.width(24.dp), Alignment.Center) { RepositoryLogo(key.name) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = name,
                modifier = Modifier.weight(1f, fill = false),
                color = ZerosColors.fg2,
                overflow = TextOverflow.Ellipsis,
                maxLines = 1,
                style = style,
            )
            Text(
                text = "${group.rows.size}",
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
private const val ROW = "row"
private const val HEADING = "heading"
