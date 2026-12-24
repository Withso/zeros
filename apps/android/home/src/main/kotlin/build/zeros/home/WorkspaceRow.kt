package build.zeros.home

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.home.HomeRow
import build.zeros.core.home.PullRequestMark
import build.zeros.core.home.RowAge
import build.zeros.core.home.RowState
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.ZerosWorkingMark
import build.zeros.design.zerosShimmer
import java.time.ZonedDateTime

/** What the View menu says about every row. */
internal data class RowLook(
    val isCompact: Boolean,
    val showsProjectName: Boolean,
)

/** A workspace as in the Mac's sidebar: its state, its name, and below it what it reports or when it was last active. */
@Composable
internal fun WorkspaceRow(
    row: HomeRow,
    look: RowLook,
    now: ZonedDateTime,
    /** No heading above it names the repository, so its logo stands at the end. */
    showsRepository: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val isLarge = isLargeType()
    val spoken = spoken(row, look, now, showsRepository)
    Row(
        modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .clearAndSetSemantics {
                text = AnnotatedString(row.name)
                stateDescription = spoken
            }.heightIn(min = if (look.isCompact) 48.dp else 64.dp)
            .padding(horizontal = 16.dp, vertical = if (look.isCompact) 8.dp else 10.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(Modifier.weight(1f), Arrangement.spacedBy(16.dp)) {
            RowLead(row)
            if (look.isCompact) {
                CompactWords(row, now, isLarge, Modifier.weight(1f))
            } else {
                Column(Modifier.weight(1f)) {
                    RowName(row, isLarge)
                    RowDetails(row, now, isLarge)
                    if (look.showsProjectName) {
                        val project = row.workspace.project?.name ?: row.workspace.repository.repositoryName
                        Text(
                            project,
                            color = ZerosColors.fg3,
                            overflow = TextOverflow.Ellipsis,
                            maxLines = lines(isLarge),
                            style = ZerosType.small,
                        )
                    }
                }
            }
        }
        if (showsRepository) {
            RepositoryLogo(row.workspace.repository, size = 18.dp, alpha = if (row.isArchived) .8f else 1f)
        }
    }
}

/** A dot in the color of the state, the moving mark while an agent works, and a small quiet dot otherwise. */
@Composable
private fun RowLead(row: HomeRow) {
    // As high as the name, so both stand on one line at every text size.
    val height = with(LocalDensity.current) { 24.sp.toDp() }
    Box(Modifier.width(24.dp).height(height), Alignment.Center) {
        when {
            row.state == RowState.Working -> ZerosWorkingMark(row.id)
            row.state.speaks -> Dot(row.state.color, 8.dp)
            else -> Dot(ZerosColors.bg5, 5.dp)
        }
    }
}

@Composable
private fun Dot(
    color: Color,
    size: Dp,
) {
    Box(Modifier.size(size).background(color, CircleShape))
}

@Composable
private fun RowName(
    row: HomeRow,
    isLarge: Boolean,
    modifier: Modifier = Modifier,
) {
    Row(modifier, Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        Text(
            text = row.name,
            modifier = Modifier.weight(1f, fill = false),
            color = if (row.isArchived) ZerosColors.fg2 else ZerosColors.fg1,
            overflow = TextOverflow.Ellipsis,
            maxLines = lines(isLarge),
            style = ZerosType.body,
        )
        if (row.hasDraft) Icon(painterResource(R.drawable.ic_pencil), null, Modifier.size(14.dp), ZerosColors.fg2)
    }
}

@Composable
private fun RowDetails(
    row: HomeRow,
    now: ZonedDateTime,
    isLarge: Boolean,
) {
    val word = row.state.word
    val words = if (word != null) stringResource(word) else age(row, now)?.words()
    val mark = @Composable {
        if (words != null) {
            Text(
                text = words,
                modifier = if (row.state == RowState.Working) Modifier.zerosShimmer() else Modifier,
                color = row.state.color,
                maxLines = lines(isLarge),
                style = ZerosType.small,
            )
        }
    }
    if (isLarge) {
        mark()
        if (row.pullRequests.isNotEmpty()) PullRequests(row.pullRequests)
    } else {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            mark()
            if (row.pullRequests.isNotEmpty()) {
                if (words != null) Text("·", color = ZerosColors.fg3, style = ZerosType.small)
                PullRequests(row.pullRequests)
            }
        }
    }
}

@Composable
private fun CompactWords(
    row: HomeRow,
    now: ZonedDateTime,
    isLarge: Boolean,
    modifier: Modifier,
) {
    val end = @Composable {
        if (row.pullRequests.isNotEmpty()) PullRequests(row.pullRequests)
        val age = if (row.state.speaks) null else age(row, now, isShort = true)
        if (age != null) {
            Text(
                text = age.letters(),
                modifier = Modifier.widthIn(min = 24.dp),
                color = ZerosColors.fg3,
                textAlign = TextAlign.End,
                style = ZerosType.small.withEvenNumbers,
            )
        }
    }
    if (isLarge) {
        Column(modifier) {
            RowName(row, isLarge = true)
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) { end() }
        }
    } else {
        Row(modifier, Arrangement.spacedBy(16.dp), Alignment.CenterVertically) {
            RowName(row, isLarge = false, Modifier.weight(1f))
            Row(
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) { end() }
        }
    }
}

/** One mark for each state, with how many there are. */
@Composable
private fun PullRequests(marks: List<PullRequestMark>) {
    Row(horizontalArrangement = Arrangement.spacedBy(9.dp), verticalAlignment = Alignment.CenterVertically) {
        for (mark in marks) {
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(painterResource(R.drawable.ic_pull_request), null, Modifier.size(14.dp), mark.state.color)
                Text("${mark.count}", color = mark.state.color, style = ZerosType.small.withEvenNumbers)
            }
        }
    }
}

/** Everything that the eye sees beside the name. */
@Composable
@ReadOnlyComposable
private fun spoken(
    row: HomeRow,
    look: RowLook,
    now: ZonedDateTime,
    showsRepository: Boolean,
): String {
    val parts = mutableListOf<String>()
    parts += row.state.word?.let { stringResource(it) } ?: age(row, now)?.words().orEmpty()
    for (mark in row.pullRequests) parts += mark.spoken()
    if (row.hasDraft) parts += stringResource(R.string.home_unsent_draft)
    val repository = row.workspace.repository.repositoryName
    if (look.showsProjectName && !look.isCompact) parts += row.workspace.project?.name ?: repository
    if (showsRepository) parts += repository
    return parts.filter { it.isNotEmpty() }.distinct().joinToString()
}

private fun age(
    row: HomeRow,
    now: ZonedDateTime,
    isShort: Boolean = false,
): RowAge? =
    row.updatedAt?.let {
        if (isShort) RowAge.short(it, now.toInstant(), now.zone) else RowAge.long(it, now.toInstant(), now.zone)
    }

/** From here on two things no longer fit beside each other, so they stand one under the other, on as many lines as needed. */
@Composable
@ReadOnlyComposable
private fun isLargeType(): Boolean = LocalDensity.current.fontScale >= 1.5f

private fun lines(isLarge: Boolean): Int = if (isLarge) Int.MAX_VALUE else 1

/** All digits are equally wide, so nothing moves while a number changes. */
internal val TextStyle.withEvenNumbers: TextStyle get() = copy(fontFeatureSettings = "tnum")
