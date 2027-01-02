package build.zeros.session.chat

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.text.selection.SelectionState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.composer.field.sentPills
import build.zeros.core.composer.label
import build.zeros.core.markdown.Target
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Attachment
import build.zeros.core.turns.Author
import build.zeros.core.turns.NamedPart
import build.zeros.core.turns.plain
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/** What a person wrote, in a bubble at the right side. */
@Composable
internal fun AskedMessage(
    asked: Asked,
    /** Its menu is open. */
    isHeld: Boolean,
    /** Set while the person selects words. */
    selection: SelectionState?,
    /** The message is about to get longer, or shorter. */
    onFold: (isFolded: Boolean) -> Unit,
    pictures: Pictures,
    onOpen: (Attachment) -> Unit,
    onWeb: (String) -> Unit,
    onShare: (String) -> Unit,
    /** Of the words, or of each thing that was sent without any. */
    onMenu: OnMenu?,
    modifier: Modifier = Modifier,
) {
    val onItsWay = stringResource(R.string.chat_on_its_way)
    val state = if (asked.isOnItsWay) Modifier.semantics { stateDescription = onItsWay } else Modifier
    val hasWords = asked.text.isNotBlank()
    Column(
        modifier
            .fillMaxWidth()
            .padding(
                start =
                    if (asked.attachments.size > 1) {
                        12.dp
                    } else if (isLargeText()) {
                        24.dp
                    } else {
                        48.dp
                    },
            ).alpha(if (asked.isOnItsWay) ON_ITS_WAY else 1f),
        Arrangement.spacedBy(6.dp),
        Alignment.End,
    ) {
        asked.author?.let { author ->
            val name = author.name
            if (name == null) {
                // Reserve the single line so a late name cannot move the words being read.
                Text("", Modifier.heightIn(min = PictureSize).clearAndSetSemantics {}, style = NameStyle)
                return@let
            }
            Row(Modifier.padding(end = 2.dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                Text(
                    name.withShortWords(),
                    Modifier.weight(1f, fill = false),
                    ZerosColors.fg2,
                    overflow = TextOverflow.Ellipsis,
                    maxLines = 1,
                    style = NameStyle,
                )
                AuthorPicture(author, pictures.portraits)
            }
        }
        if (asked.attachments.isNotEmpty()) {
            val tile = if (hasWords) Modifier else state
            AskedAttachments(asked.attachments, pictures, hasWords, onOpen, onMenu.takeUnless { hasWords }, tile)
        }
        if (hasWords) {
            val ground =
                if (selection ==
                    null
                ) {
                    Modifier.opensMenu(onMenu)
                } else {
                    Modifier.sharesSelection(selection, onShare)
                }
            ChatAction { Bubble(asked, isHeld, selection, onFold, onWeb, ground.then(state)) }
        }
    }
}

@Composable
private fun Bubble(
    asked: Asked,
    isHeld: Boolean,
    selection: SelectionState?,
    onFold: (isFolded: Boolean) -> Unit,
    onWeb: (String) -> Unit,
    modifier: Modifier,
) {
    val text = if (selection == null) asked.text else asked.plain
    val names = if (selection == null) asked.names else emptyList()
    val isLarge = isLargeText()
    val style = if (isLarge) LargeStyle else OwnStyle
    var isUnfolded by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(selection != null) { if (selection != null) isUnfolded = true }
    // Words that nobody sees can't be selected.
    val isFolded = !isUnfolded && selection == null
    Box(
        modifier
            .background(
                if (isHeld) ZerosColors.bg4 else ZerosColors.bg2,
                RoundedCornerShape(if (isLarge) 22.dp else 18.dp),
            ).semantics(mergeDescendants = true) { heading() }
            .padding(horizontal = if (isLarge) 16.dp else 14.dp, vertical = if (isLarge) 10.dp else 9.dp),
    ) {
        if (text.length < SHORT && text.count { it == '\n' } < FOLD) {
            Words(text, names, style, selection, onWeb)
            return@Box
        }
        BoxWithConstraints {
            val measurer = rememberTextMeasurer(1)
            val density = LocalDensity.current
            val isLong =
                remember(text, style, constraints.maxWidth, density, measurer) {
                    val space = Constraints(maxWidth = constraints.maxWidth)
                    measurer.measure(text.take(SEEN), style, maxLines = FOLD, constraints = space).hasVisualOverflow
                }
            Column {
                if (isLong && isFolded) {
                    DrawWords(text.take(SEEN), names, style, onWeb, FOLD, Modifier.fadesOut(), TextOverflow.Clip)
                } else {
                    Words(text, names, style, selection, onWeb)
                }
                if (isLong) {
                    ChatAction {
                        FoldButton(isFolded) {
                            onFold(!isFolded)
                            isUnfolded = isFolded
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Words(
    text: String,
    names: List<NamedPart>,
    style: TextStyle,
    selection: SelectionState?,
    onWeb: (String) -> Unit,
) {
    val words = @Composable {
        // Far more than anybody types. The phone would need seconds for all of it, and Copy takes all.
        val shown = if (text.length > LONGEST) text.take(LONGEST) + "…" else text
        if (selection == null) {
            DrawWords(shown, names, style, onWeb, MOST_LINES)
        } else {
            Text(
                AnnotatedString(shown.withShortWords()),
                color = ZerosColors.fg1,
                overflow = TextOverflow.Ellipsis,
                maxLines = MOST_LINES,
                style = style,
            )
        }
    }
    if (selection == null) {
        words()
    } else {
        Selectable(selection, words)
    }
}

private val WEB = Regex("""(?i)\bhttps?://[^\s<>"']+""")

@Composable
private fun DrawWords(
    text: String,
    names: List<NamedPart>,
    style: TextStyle,
    onWeb: (String) -> Unit,
    lines: Int,
    modifier: Modifier = Modifier,
    /** Nothing where the words fade out. */
    overflow: TextOverflow = TextOverflow.Ellipsis,
) {
    val visible = remember(text, names) { names.takeWhile { it.end <= text.length } }
    val shown =
        remember(text, visible, onWeb) {
            buildAnnotatedString {
                var start = 0
                for (name in visible) {
                    appendLinked(text.substring(start, name.start), onWeb)
                    appendInlineContent(
                        name.start.toString(),
                        name.pill.label.ifEmpty { text.substring(name.start, name.end) },
                    )
                    start = name.end
                }
                appendLinked(text.substring(start), onWeb)
            }
        }
    if (visible.isEmpty()) {
        Text(shown, modifier, ZerosColors.fg1, overflow = overflow, maxLines = lines, style = style)
    } else {
        BoxWithConstraints(modifier) {
            Text(
                shown,
                color = ZerosColors.fg1,
                overflow = overflow,
                maxLines = lines,
                style = style,
                inlineContent = sentPills(visible, maxWidth, style.lineHeight),
            )
        }
    }
}

private fun AnnotatedString.Builder.appendLinked(
    text: String,
    onWeb: (String) -> Unit,
) {
    var start = 0
    for (match in WEB.findAll(text)) {
        val url = match.value.trimEnd('.', ',', ';', '!', '?', ')', ']', '}')
        append(text.substring(start, match.range.first).withShortWords())
        withLink(link(Target.Web(url)) { onWeb(url) }) { append(url.withShortWords()) }
        start = match.range.first + url.length
    }
    append(text.substring(start).withShortWords())
}

@Composable
private fun FoldButton(
    isFolded: Boolean,
    onClick: () -> Unit,
) {
    Text(
        stringResource(if (isFolded) R.string.chat_show_more else R.string.chat_show_less),
        Modifier.clickable(null, null, role = Role.Button, onClick = onClick).padding(top = 6.dp),
        ZerosColors.fg2,
        style = ZerosType.smallLabel,
    )
}

/** The last lines of a folded message say that it goes on. */
private fun Modifier.fadesOut(): Modifier =
    graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen).drawWithContent {
        drawContent()
        drawRect(Brush.verticalGradient(FADE to Color.Black, 1f to Color.Transparent), blendMode = BlendMode.DstIn)
    }

/** The first letter of a person's name, where there is no picture. It doesn't grow with the phone's text size. */
@Composable
private fun AuthorPicture(
    author: Author,
    pictures: Pictures,
) {
    val side = with(LocalDensity.current) { PictureSize.roundToPx() }
    val image =
        author.picture?.let { address ->
            key(address) { (rememberDrawn(address, side, pictures).value as? Drawn.Ready)?.image }
        }
    if (image != null) {
        Image(image, null, Modifier.size(PictureSize).clip(CircleShape), contentScale = ContentScale.Crop)
        return
    }
    val size = with(LocalDensity.current) { 10.dp.toSp() }
    Box(
        Modifier.size(PictureSize).background(ZerosColors.bg4, CircleShape).clearAndSetSemantics {},
        contentAlignment = Alignment.Center,
    ) {
        Text(
            author.name.orEmpty().firstLetter(),
            color = ZerosColors.fg2,
            style = TextStyle(fontSize = size, fontWeight = FontWeight.Medium),
        )
    }
}

private fun String.firstLetter(): String {
    val name = trimStart()
    if (name.isEmpty()) return ""
    return name.substring(0, name.offsetByCodePoints(0, 1)).uppercase()
}

private val PictureSize = 20.dp
private val NameStyle = ZerosType.part.copy(lineHeight = 18.sp)
private val OwnStyle = ZerosType.body.copy(textDirection = TextDirection.Content)
private val LargeStyle = OwnStyle.copy(lineHeight = 22.sp)

private const val ON_ITS_WAY = .8f
private const val FOLD = 7

/** So few letters never need more than [FOLD] lines. */
private const val SHORT = 80

/** More than fit into [FOLD] lines anywhere. */
private const val SEEN = 2_000
private const val LONGEST = 50_000
private const val MOST_LINES = 2_000
private const val FADE = .7f
