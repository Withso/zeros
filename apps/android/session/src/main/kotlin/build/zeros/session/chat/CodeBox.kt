package build.zeros.session.chat

import android.content.ClipData
import androidx.annotation.DrawableRes
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.Clipboard
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.CodePart
import build.zeros.core.markdown.codeParts
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The colors of code. */
internal fun codeText(
    code: String,
    language: String?,
): AnnotatedString =
    buildAnnotatedString {
        for (part in codeParts(code, language)) {
            val start = length
            append(part.text)
            part.kind.color?.let { addStyle(SpanStyle(it), start, length) }
        }
    }

/** Plain code has the color of its box. */
private val CodePart.Kind.color: Color?
    get() =
        when (this) {
            CodePart.Kind.Plain -> null
            CodePart.Kind.Word, CodePart.Kind.Sign -> ZerosColors.violetText
            CodePart.Kind.Text, CodePart.Kind.Option -> ZerosColors.greenText
            CodePart.Kind.Name -> ZerosColors.orangeText
            CodePart.Kind.Remark -> ZerosColors.fg3
        }

/** Code in a box. Long lines move sideways inside it, and code with very many lines goes on in the wide screen. */
@Composable
internal fun CodeBox(
    code: Block.Code,
    onOpenWide: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val text = code.shown
    val beginning = remember(text) { text.beginning(BOX_LINES, BOX_LINE).withoutTabs() }
    val colored = remember(beginning, code.language) { codeText(beginning, code.language) }
    val copying =
        rememberCopying(stringResource(R.string.chat_text_copy_code)) { text }
    PartBox(code.title(), copying, onOpenWide, modifier) {
        val place = rememberScrollState()
        Box(Modifier.fillMaxWidth().fadesOut(place, isCut = text.countsMoreThan(BOX_LINES)).horizontalScroll(place)) {
            Text(
                colored,
                Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                ZerosColors.fg2,
                softWrap = false,
                style = ZerosType.code,
            )
        }
    }
}

/** The line break at the end belongs to the marks around the code. */
internal val Block.Code.shown: String get() = text.removeSuffix("\n")

@Composable
internal fun Block.Code.title(): String =
    language?.takeIf { it.isNotBlank() } ?: stringResource(R.string.chat_text_code)

/** What code and tables have in common: the ground, and above it what it is, Copy, and the way to the wide screen. */
@Composable
internal fun PartBox(
    title: String,
    copying: Copying,
    onOpenWide: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    Column(
        modifier
            .fillMaxWidth()
            .background(ZerosColors.bg3, BoxShape)
            .border(1.dp, ZerosColors.border2, BoxShape)
            .padding(1.dp),
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 36.dp).padding(start = 12.dp, end = 4.dp),
            Arrangement.spacedBy(8.dp),
            Alignment.CenterVertically,
        ) {
            DisableSelection {
                Text(
                    title.withShortWords(),
                    Modifier.weight(1f),
                    ZerosColors.fg2,
                    overflow = TextOverflow.Ellipsis,
                    maxLines = 1,
                    style = ZerosType.part.copy(fontWeight = FontWeight.Normal),
                )
            }
            SmallButton(copying.icon, copying.label, copying::start)
            SmallButton(R.drawable.ic_chat_expand, stringResource(R.string.chat_text_open_wide), onOpenWide)
        }
        HorizontalDivider(thickness = 1.dp, color = ZerosColors.border2)
        // Only what moves is cut at the round corners. The buttons take touches a little outside the box.
        Box(Modifier.clip(BottomShape)) {
            LeftToRight(content)
        }
    }
}

@Composable
internal fun SmallButton(
    @DrawableRes icon: Int,
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier
            .size(36.dp)
            .clip(CircleShape)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label },
        Alignment.Center,
    ) { Icon(painterResource(icon), null, Modifier.size(16.dp), ZerosColors.fg2) }
}

/** Shows at an edge that there is more: at the right while the content can still move, below where lines end. */
internal fun Modifier.fadesOut(
    place: ScrollState,
    isCut: Boolean,
    ground: Color = ZerosColors.bg3,
): Modifier =
    drawWithContent {
        drawContent()
        val clear = ground.copy(alpha = 0f)
        // The last of it is the space behind the words.
        if (place.maxValue - place.value > 12.dp.toPx()) {
            val start = size.width - 56.dp.toPx()
            drawRect(
                Brush.horizontalGradient(listOf(clear, ground), start, size.width),
                Offset(start, 0f),
            )
        }
        if (isCut) {
            val top = size.height - 56.dp.toPx()
            drawRect(Brush.verticalGradient(listOf(clear, ground), top, size.height), Offset(0f, top))
        }
    }

/** A press of Copy, and for a moment after it whether it worked. */
@Stable
internal class Copying(
    private val scope: CoroutineScope,
    private val clipboard: Clipboard,
    private val idle: String,
    private val copied: String,
    private val failed: String,
    private val clip: () -> ClipData,
) {
    private var hasWorked by mutableStateOf<Boolean?>(null)
    private var running: Job? = null

    @get:DrawableRes
    val icon: Int
        get() =
            when (hasWorked) {
                true -> R.drawable.ic_chat_done
                false -> R.drawable.ic_chat_failed
                null -> R.drawable.ic_chat_copy
            }

    val label: String
        get() =
            when (hasWorked) {
                true -> copied
                false -> failed
                null -> idle
            }

    fun start() {
        running?.cancel()
        running =
            scope.launch {
                hasWorked =
                    try {
                        clipboard.setClipEntry(ClipEntry(clip()))
                        true
                    } catch (_: RuntimeException) {
                        // Android takes no more than about half a million letters.
                        false
                    }
                delay(SHOWN)
                hasWorked = null
            }
    }

    private companion object {
        /** As long as on the Mac. */
        const val SHOWN = 1_200L
    }
}

@Composable
internal fun rememberCopying(
    label: String,
    text: () -> String,
): Copying = rememberCopyingClip(label) { ClipData.newPlainText("", text()) }

@Composable
internal fun rememberCopyingClip(
    label: String,
    clip: () -> ClipData,
): Copying {
    val scope = rememberCoroutineScope()
    val clipboard = LocalClipboard.current
    val current by rememberUpdatedState(clip)
    val copied = stringResource(R.string.chat_copied)
    val failed = stringResource(R.string.chat_text_too_long_to_copy)
    return remember(scope, clipboard, label) { Copying(scope, clipboard, label, copied, failed) { current() } }
}

/** The first [lines], each no longer than [length]. A line that is cut ends with three dots. */
private fun String.beginning(
    lines: Int,
    length: Int,
): String = lineSequence().take(lines).joinToString("\n") { it.upTo(length) }

internal fun String.upTo(length: Int): String = if (this.length <= length) this else take(length) + "…"

private fun String.countsMoreThan(lines: Int): Boolean = lineSequence().drop(lines).any()

internal val BoxShape = RoundedCornerShape(12.dp)
private val BottomShape = RoundedCornerShape(bottomStart = 11.dp, bottomEnd = 11.dp)

/** So much of the code is in the box. The rest is one tap away. */
private const val BOX_LINES = 40
private const val BOX_LINE = 1_000
