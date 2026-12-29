package build.zeros.session.above

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.asks.FileChange
import build.zeros.core.asks.FileChange.Line
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import build.zeros.session.chat.LeftToRight
import build.zeros.design.R as DesignR

/**
 * What an agent wants to do to [files]. The lines of a single one stand there at once. Of several, one shows its lines at
 * a time, at first the first one that has any.
 */
@Composable
internal fun ChangesBox(
    files: List<FileChange>,
    /** The workspace's folder on its computer. A file that isn't in it is named with its whole path. */
    root: String?,
    modifier: Modifier = Modifier,
    /** Shows them on the whole screen. Several files have the button for it elsewhere. */
    onOpen: (() -> Unit)? = null,
) {
    LeftToRight {
        Column(
            modifier.fillMaxWidth().animateContentSize(tween(FOLD)).clip(BoxShape),
            Arrangement.spacedBy(2.dp),
        ) {
            if (files.size == 1) {
                OneFile(files.single(), root, onOpen)
            } else {
                var open by rememberSaveable(files) { mutableIntStateOf(files.indexOfFirst { it.hasLines }) }
                files.forEachIndexed { index, file ->
                    OneOfSeveral(file, root, isOpen = index == open) { open = if (index == open) NONE else index }
                }
            }
        }
    }
}

internal val FileChange.hasLines: Boolean get() = !lines.isNullOrEmpty()

@Composable
private fun OneFile(
    file: FileChange,
    root: String?,
    onOpen: (() -> Unit)?,
) {
    val place = FilePlace(file.path, root)
    var hasFolder by rememberSaveable(file.path) { mutableStateOf(place.isOutside) }
    val label = stringResource(R.string.above_changes_folder)
    val canUnfold = !hasFolder && place.folder.isNotEmpty()
    val unfolds = if (canUnfold) Modifier.clickable(onClickLabel = label) { hasFolder = true } else Modifier
    Column(Modifier.fillMaxWidth().background(ZerosColors.bg1)) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 32.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            FileName(
                file,
                place,
                hasFolder,
                Modifier
                    .weight(1f)
                    .then(unfolds)
                    .heightIn(min = 32.dp)
                    .padding(start = 12.dp, end = 8.dp),
            )
            if (onOpen != null && file.hasLines) {
                PlainIconButton(
                    R.drawable.ic_above_expand,
                    stringResource(R.string.chat_text_open_wide),
                    onOpen,
                    Modifier.padding(end = 4.dp),
                    height = 32.dp,
                    size = 16.dp,
                )
            }
        }
        if (file.hasLines) ChangedLines(file)
    }
}

@Composable
private fun OneOfSeveral(
    file: FileChange,
    root: String?,
    isOpen: Boolean,
    onTap: () -> Unit,
) {
    val label = stringResource(if (isOpen) R.string.above_changes_hide else R.string.above_changes_show)
    val opens =
        if (file.hasLines) {
            Modifier.clickable(onClickLabel = label, role = Role.Button, onClick = onTap).semantics {
                val toggle = {
                    onTap()
                    true
                }
                if (isOpen) collapse(action = toggle) else expand(action = toggle)
            }
        } else {
            Modifier
        }
    Column(Modifier.fillMaxWidth().background(ZerosColors.bg1)) {
        Row(
            Modifier
                .fillMaxWidth()
                .then(opens)
                .heightIn(min = 48.dp)
                .padding(horizontal = 12.dp, vertical = 6.dp),
            Arrangement.spacedBy(8.dp),
            Alignment.CenterVertically,
        ) {
            FileName(file, FilePlace(file.path, root), hasFolder = true, Modifier.weight(1f))
            if (file.hasLines) {
                val arrow = if (isOpen) DesignR.drawable.ic_chevron_down else DesignR.drawable.ic_chevron_right
                Icon(painterResource(arrow), null, Modifier.size(15.dp), ZerosColors.fg3)
            }
        }
        if (isOpen) ChangedLines(file)
    }
}

/** The name with its numbers, and below it what else has to be known. */
@Composable
private fun FileName(
    file: FileChange,
    place: FilePlace,
    hasFolder: Boolean,
    modifier: Modifier = Modifier,
) {
    val note =
        listOfNotNull(
            when (file.kind) {
                FileChange.Kind.Add -> stringResource(R.string.above_changes_new)
                FileChange.Kind.Delete -> stringResource(R.string.above_changes_deleted)
                FileChange.Kind.Edit, FileChange.Kind.Write, FileChange.Kind.Unknown -> null
            },
            file.movedFrom?.let { stringResource(R.string.above_changes_moved, it) },
            place.folder.takeIf { hasFolder && it.isNotEmpty() },
        ).joinToString(" · ")
    Column(modifier, Arrangement.Center) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                place.name.withShortWords(),
                Modifier.weight(1f, fill = false),
                ZerosColors.fg1,
                style = ZerosType.note,
            )
            Counts(file)
        }
        if (note.isNotEmpty()) Text(note.withShortWords(), color = ZerosColors.fg3, style = ZerosType.caption)
    }
}

@Composable
private fun RowScope.Counts(file: FileChange) {
    val added = file.added ?: return
    val removed = file.removed ?: return
    val spoken = stringResource(R.string.above_changes_count, added, removed)
    Text(
        buildAnnotatedString {
            withStyle(SpanStyle(ZerosColors.greenText)) { append("+$added") }
            append(' ')
            withStyle(SpanStyle(ZerosColors.redText)) { append("−$removed") }
        },
        Modifier.align(Alignment.CenterVertically).semantics { contentDescription = spoken },
        maxLines = 1,
        style = ZerosType.note.copy(lineHeight = 20.sp, fontFeatureSettings = "tnum"),
    )
}

/** Long lines scroll to the side together, and a tap breaks them so that all of it can be read. */
@Composable
private fun ChangedLines(file: FileChange) {
    val all = file.lines.orEmpty()
    var isWhole by rememberSaveable(file) { mutableStateOf(all.size <= FIRST) }
    var isWrapped by rememberSaveable(file) { mutableStateOf(all.any { it.text.length > LONGEST }) }
    var bands by remember { mutableStateOf(emptyList<Band>()) }
    val shown = remember(all, isWhole) { LinesText(if (isWhole) all else all.take(FIRST)) }
    val spoken = shown.spoken()
    val scroll = rememberScrollState()
    val label = stringResource(if (isWrapped) R.string.chat_show_less else R.string.above_show_all)
    val canUnfold = isWrapped || scroll.maxValue in 1..<Int.MAX_VALUE
    Box(
        Modifier
            .fillMaxWidth()
            .then(if (canUnfold) Modifier.clickable(onClickLabel = label) { isWrapped = !isWrapped } else Modifier)
            .padding(vertical = 4.dp)
            // Behind what scrolls, so a colored line reaches from edge to edge.
            .drawBehind {
                for (band in bands) drawRect(band.color, Offset(0f, band.top), Size(size.width, band.height))
            },
    ) {
        Text(
            shown.text,
            Modifier
                .then(if (isWrapped) Modifier else Modifier.movesSideways(scroll))
                .padding(horizontal = 12.dp)
                .semantics { contentDescription = spoken },
            color = ZerosColors.fg2,
            softWrap = isWrapped,
            onTextLayout = { bands = shown.bands(it) },
            style = ZerosType.code,
        )
    }
    if (!isWhole) {
        val more = all.size - FIRST
        Row(
            Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button) { isWhole = true }
                .heightIn(min = 36.dp)
                .padding(horizontal = 12.dp),
            Arrangement.spacedBy(4.dp),
            Alignment.CenterVertically,
        ) {
            val words = pluralStringResource(R.plurals.above_changes_more, more, more)
            Text(words, color = ZerosColors.fg2, style = ZerosType.small)
            Icon(painterResource(DesignR.drawable.ic_chevron_down), null, Modifier.size(15.dp), ZerosColors.fg3)
        }
    }
    if (file.isPartly) {
        Text(
            stringResource(R.string.above_changes_partly),
            Modifier.padding(start = 12.dp, end = 12.dp, bottom = 8.dp),
            ZerosColors.fg2,
            style = ZerosType.note,
        )
    }
}

/** The color behind some lines. */
private class Band(
    val top: Float,
    val height: Float,
    val color: Color,
)

/** All [lines] as one text, because a change can have thousands. */
private class LinesText(
    private val lines: List<Line>,
) {
    private val starts = IntArray(lines.size + 1)

    val text: AnnotatedString =
        buildAnnotatedString {
            val highest = lines.maxOfOrNull { it.number ?: 0 } ?: 0
            val digits = if (highest == 0) 0 else maxOf(highest.toString().length, DIGITS)
            lines.forEachIndexed { index, line ->
                starts[index] = length
                if (digits > 0) {
                    withStyle(SpanStyle(ZerosColors.fg3)) {
                        append(
                            line.number
                                ?.toString()
                                .orEmpty()
                                .padStart(digits, STAYS),
                        )
                    }
                    append(STAYS)
                }
                when (line.kind) {
                    Line.Kind.Added -> withStyle(SpanStyle(ZerosColors.greenText)) { append('+') }
                    Line.Kind.Removed -> withStyle(SpanStyle(ZerosColors.redText)) { append('−') }
                    Line.Kind.Gap -> append('⋯')
                    Line.Kind.Same -> append(STAYS)
                }
                append(STAYS)
                if (line.kind == Line.Kind.Same) {
                    append(line.plain)
                } else {
                    withStyle(SpanStyle(ZerosColors.fg1)) { append(line.plain) }
                }
                if (index < lines.lastIndex) append('\n')
            }
            starts[lines.size] = length + 1
        }

    fun bands(layout: TextLayoutResult): List<Band> =
        lines.mapIndexedNotNull { index, line ->
            val color =
                when (line.kind) {
                    Line.Kind.Added -> ZerosColors.diffAdditionBg
                    Line.Kind.Removed -> ZerosColors.diffDeletionBg
                    Line.Kind.Gap, Line.Kind.Same -> return@mapIndexedNotNull null
                }
            val top = layout.getLineTop(layout.getLineForOffset(starts[index]))
            Band(top, layout.getLineBottom(layout.getLineForOffset(starts[index + 1] - 1)) - top, color)
        }

    @Composable
    fun spoken(): String {
        val added = stringResource(R.string.above_changes_added)
        val removed = stringResource(R.string.above_changes_removed)
        val gap = stringResource(R.string.above_changes_gap)
        return remember(this, added, removed, gap) {
            lines.joinToString("\n") {
                when (it.kind) {
                    Line.Kind.Added -> added.format(it.text)
                    Line.Kind.Removed -> removed.format(it.text)
                    Line.Kind.Gap -> gap
                    Line.Kind.Same -> it.text
                }
            }
        }
    }

    private val Line.plain: String get() = text.replace("\t", "    ").replace("\r", "").withShortWords()
}

/** A path as a person reads it: from the workspace's folder on, or all of it when it lies elsewhere. */
private class FilePlace(
    path: String,
    root: String?,
) {
    private val shown = root?.trimEnd('/')?.let { path.removePrefix("$it/") } ?: path
    val name: String = shown.trimEnd('/').substringAfterLast('/')
    val folder: String = shown.trimEnd('/').substringBeforeLast('/', "").ifEmpty { if (path == "/$name") "/" else "" }
    val isOutside: Boolean = shown.startsWith("/") || shown.startsWith("~") || ".." in shown.split("/")
}

private val BoxShape = RoundedCornerShape(10.dp)
private const val NONE = -1

/** So many lines of a file at first. */
private const val FIRST = 100

/** A longer line is broken from the start, for nobody scrolls that far to the side. */
private const val LONGEST = 1000
private const val DIGITS = 3

/** A space at which no line breaks, or a line that is one word would begin below its number. */
private const val STAYS = '\u00A0'

// As the menus.
private const val FOLD = 120
