package build.zeros.session.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextMotion
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.changes.ChangedFile
import build.zeros.core.changes.Comparison
import build.zeros.core.changes.FileChange
import build.zeros.core.known
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/** What the changes are compared with. Only what can be chosen now stands here. */
@Composable
internal fun Comparisons(
    comparisons: List<Comparison>,
    chosen: Comparison,
    onChoose: (Comparison) -> Unit,
    modifier: Modifier = Modifier,
) {
    FlowRow(
        modifier.fillMaxWidth().padding(start = 16.dp, top = 4.dp, end = 16.dp, bottom = 6.dp).selectableGroup(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        for (comparison in comparisons) {
            val isChosen = comparison == chosen
            val name =
                when (comparison) {
                    Comparison.ThisTurn -> R.string.workspace_changes_turn
                    Comparison.WholeBranch -> R.string.workspace_changes_branch
                    Comparison.NotSaved -> R.string.workspace_changes_not_saved
                }
            Box(
                Modifier
                    .clip(ChipShape)
                    .background(if (isChosen) ZerosColors.selectedBg else Color.Transparent)
                    .border(1.dp, if (isChosen) ZerosColors.selectedBg else ZerosColors.border2, ChipShape)
                    .selectable(isChosen, role = Role.RadioButton) { onChoose(comparison) }
                    .heightIn(min = 32.dp)
                    .padding(horizontal = 13.dp),
                Alignment.Center,
            ) {
                Text(
                    stringResource(name),
                    color = if (isChosen) ZerosColors.fg1 else ZerosColors.fg2,
                    style = ChipText,
                )
            }
        }
    }
}

@Composable
internal fun ChangedFolderRow(
    path: String,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier.fillMaxWidth().padding(start = 16.dp, top = 6.dp, end = 16.dp).heightIn(min = 34.dp),
        Arrangement.spacedBy(8.dp),
        Alignment.CenterVertically,
    ) {
        Icon(painterResource(R.drawable.ic_workspace_folder), null, Modifier.size(14.dp), ZerosColors.fg3)
        Text(
            path.withShortWords(),
            Modifier.semantics { heading() },
            ZerosColors.fg3,
            // The end of a path says more than its beginning.
            overflow = TextOverflow.StartEllipsis,
            maxLines = if (isLargeType()) Int.MAX_VALUE else 1,
            style = ZerosType.note,
        )
    }
}

@Composable
internal fun ChangedFileRow(
    file: ChangedFile,
    /** Null where its lines can't be shown. */
    onClick: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    val sign = file.change.known?.sign
    val change = sign?.let { stringResource(it.word) }
    Row(
        modifier
            .fillMaxWidth()
            .semantics(mergeDescendants = true) { if (change != null) stateDescription = change }
            .then(if (onClick == null) Modifier else Modifier.clickable(role = Role.Button, onClick = onClick))
            .heightIn(min = 44.dp)
            .padding(horizontal = 16.dp),
        Arrangement.spacedBy(10.dp),
        Alignment.CenterVertically,
    ) {
        // With large text the letters differ more in width, and all names still begin at one place.
        val space = with(LocalDensity.current) { 12.sp.toDp() }.coerceAtLeast(18.dp)
        Box(Modifier.widthIn(min = space), Alignment.Center) {
            if (sign != null) {
                Text(
                    stringResource(sign.letter),
                    Modifier.clearAndSetSemantics {},
                    sign.color,
                    style = LetterStyle,
                )
            }
        }
        val isGone = file.change.known == FileChange.Deleted
        OneLine(file.name, Modifier.weight(1f), if (isGone) ZerosColors.fg3 else ZerosColors.fg1)
        ChangedLines(file.additions, file.deletions)
    }
}

private class Sign(
    val letter: Int,
    val word: Int,
    val color: Color,
)

private val FileChange.sign: Sign
    get() =
        when (this) {
            FileChange.Added, FileChange.Untracked -> {
                Sign(
                    R.string.workspace_changes_added_letter,
                    R.string.above_changes_new,
                    ZerosColors.greenText,
                )
            }

            FileChange.Modified -> {
                Sign(
                    R.string.workspace_changes_modified_letter,
                    R.string.workspace_changes_modified,
                    ZerosColors.yellowText,
                )
            }

            FileChange.Deleted -> {
                Sign(
                    R.string.workspace_changes_deleted_letter,
                    R.string.above_changes_deleted,
                    ZerosColors.redText,
                )
            }

            FileChange.Renamed -> {
                Sign(
                    R.string.workspace_changes_renamed_letter,
                    R.string.workspace_changes_renamed,
                    ZerosColors.accentText,
                )
            }

            FileChange.Conflicted -> {
                Sign(
                    R.string.workspace_changes_conflict_letter,
                    R.string.workspace_changes_conflict,
                    ZerosColors.redText,
                )
            }
        }

private val ChipShape = RoundedCornerShape(8.dp)

/** With the exact width of every letter. Rounded to whole pixels, they add up to chips that are too narrow. */
private val ChipText = ZerosType.smallLabel.copy(textMotion = TextMotion.Animated)
private val LetterStyle = ZerosType.note.copy(fontWeight = FontWeight.Medium)
