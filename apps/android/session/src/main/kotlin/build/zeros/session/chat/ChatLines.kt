package build.zeros.session.chat

import android.text.format.DateFormat
import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.changes.ChangedFiles
import build.zeros.core.turns.Asked
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.Decided
import build.zeros.core.turns.Group
import build.zeros.core.turns.Helpers
import build.zeros.core.turns.Now
import build.zeros.core.turns.Said
import build.zeros.core.turns.StoppedTurn
import build.zeros.core.turns.TurnEnd
import build.zeros.core.turns.Turning
import build.zeros.core.turns.Unreadable
import build.zeros.core.turns.Working
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosType
import build.zeros.design.ZerosWorkingMark
import build.zeros.design.withShortWords
import build.zeros.session.R
import build.zeros.session.workspace.changedLines
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import build.zeros.design.R as DesignR

/** What stands between the messages, from one side of the screen to the other. */
@Composable
internal fun WorkItem(
    item: ChatItem,
    actions: ChatActions,
    clock: () -> Long,
    notes: List<Turning.Change> = listOfNotNull((item as? Turning)?.what),
    helpers: @Composable (Helpers) -> Unit,
) {
    when (item) {
        is Group, is Working -> WorkLine(item, clock, actions::openGroup)
        is Helpers -> Box(Modifier.padding(horizontal = 16.dp)) { helpers(item) }
        is Turning -> Note(notes.map { it.words(notes.size > 1) }.joinToString())
        is StoppedTurn -> Note(item.stopped.words)
        is Decided -> Decision(item, actions::openPlan)
        is Unreadable -> UnreadableLine(actions::updateApp)
        is Asked, is Said, is TurnEnd -> Unit
    }
}

/** What the agent does, or did: one line that opens as a sheet. It has the same height before and after the end. */
@Composable
internal fun WorkLine(
    item: ChatItem,
    clock: () -> Long,
    onOpen: (String) -> Unit,
    modifier: Modifier = Modifier,
    files: ChangedFiles? = null,
    showMark: Boolean = true,
) {
    AnimatedContent(
        targetState = item,
        modifier = modifier,
        transitionSpec = { fadeIn(tween(CHANGE)) togetherWith fadeOut(tween(CHANGE)) using null },
        contentAlignment = Alignment.TopStart,
        contentKey = { it::class },
    ) {
        when (it) {
            is Working -> LiveLine(it, clock, onOpen, showMark)
            is Group -> GroupLine(it, onOpen, files)
            else -> Unit
        }
    }
}

@Composable
private fun GroupLine(
    group: Group,
    onOpen: (String) -> Unit,
    files: ChangedFiles?,
) {
    PressedLine({ onOpen(group.id) }) {
        LineWords(LocalResources.current.words(group, files), if (files == null) ZerosColors.fg2 else ZerosColors.fg3)
        if (files != null && (files.additions != null || files.deletions != null)) {
            Text(changedLines(files.additions, files.deletions), Modifier.padding(start = 8.dp), style = ZerosType.text)
        }
        LineArrow()
    }
}

@Composable
private fun LiveLine(
    working: Working,
    clock: () -> Long,
    onOpen: (String) -> Unit,
    showMark: Boolean,
) {
    val words = LocalResources.current.words(working.now)
    if (words == null) {
        if (!showMark) {
            // Keep the line in place without running another animation behind the controls.
            Spacer(Modifier.padding(horizontal = 16.dp).padding(top = 2.dp).size(16.dp))
            return
        }
        val writing = stringResource(R.string.chat_writing)
        ZerosWorkingMark(
            seed = working.id,
            modifier =
                Modifier
                    .padding(
                        start = 16.dp,
                        top = 2.dp,
                        end = 16.dp,
                    ).semantics { contentDescription = writing },
        )
        return
    }
    val isLarge = isLargeText()
    val opens = working.opens
    PressedLine(opens?.let { { onOpen(it) } }) {
        Box(Modifier.width(if (isLarge) 20.dp else 18.dp), Alignment.Center) {
            val size = if (isLarge) 20.dp else 15.dp
            // At that moment no agent works.
            if (showMark) {
                if (working.now ==
                    Now.Reconnecting
                ) {
                    ZerosLoader(size = size)
                } else {
                    ZerosWorkingMark(working.id, size = size)
                }
            }
        }
        LineWords(words, ZerosColors.fg1, Modifier.padding(start = if (isLarge) 12.dp else 10.dp))
        working.since?.let {
            ElapsedTime(it, null, clock, TimeStyle, Modifier.padding(start = if (isLarge) 12.dp else 8.dp))
        }
        if (opens != null) LineArrow()
    }
}

/** The whole width can be pressed, but only the words show it. */
@Composable
internal fun PressedLine(
    onClick: (() -> Unit)?,
    label: String = stringResource(R.string.chat_open_steps),
    content: @Composable RowScope.() -> Unit,
) {
    val touches = remember { MutableInteractionSource() }
    val isLarge = isLargeText()
    Box(
        Modifier
            .fillMaxWidth()
            .then(
                if (onClick == null) {
                    Modifier.semantics(mergeDescendants = true) {}
                } else {
                    Modifier.clickable(
                        interactionSource = touches,
                        indication = null,
                        onClickLabel = label,
                        role = Role.Button,
                        onClick = onClick,
                    )
                },
            ).padding(horizontal = 8.dp),
    ) {
        Row(
            Modifier
                .clip(PressedShape)
                .indication(touches, ripple())
                .padding(horizontal = 8.dp)
                .heightIn(min = if (isLarge) 40.dp else 32.dp),
            verticalAlignment = Alignment.CenterVertically,
            content = content,
        )
    }
}

@Composable
internal fun RowScope.LineWords(
    text: String,
    color: Color,
    modifier: Modifier = Modifier,
) {
    Text(
        text = text.withShortWords(),
        modifier = modifier.weight(1f, fill = false),
        color = color,
        overflow = TextOverflow.Ellipsis,
        maxLines = if (isLargeText()) Int.MAX_VALUE else 1,
        style = ZerosType.text,
    )
}

@Composable
internal fun LineArrow() {
    val isLarge = isLargeText()
    Icon(
        painter = painterResource(DesignR.drawable.ic_chevron_right),
        contentDescription = null,
        modifier = Modifier.padding(start = if (isLarge) 12.dp else 4.dp).size(if (isLarge) 20.dp else 15.dp),
        tint = ZerosColors.fg3,
    )
}

/** The end of a turn. */
@Composable
internal fun TurnFooter(
    answer: String,
    onShare: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val copying = rememberCopying(stringResource(R.string.chat_copy)) { answer }
    // The signs begin where the text begins, and the space around them can be pressed.
    Row(modifier.padding(start = 3.dp)) {
        FooterButton(copying.icon, copying.label, copying::start)
        FooterButton(R.drawable.ic_chat_share, stringResource(R.string.chat_share), onShare)
    }
}

@Composable
private fun FooterButton(
    @DrawableRes icon: Int,
    label: String,
    onClick: () -> Unit,
) {
    Box(
        Modifier
            .size(44.dp, 48.dp)
            .clickable(null, ripple(bounded = false, radius = 20.dp), role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) { Icon(painterResource(icon), null, Modifier.size(17.dp), ZerosColors.fg3) }
}

@Composable
private fun Note(words: String) {
    Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp).heightIn(min = 24.dp), Alignment.Center) {
        Text(words.withShortWords(), color = ZerosColors.fg3, textAlign = TextAlign.Center, style = TurningStyle)
    }
}

@Composable
@ReadOnlyComposable
private fun Turning.Change.words(joined: Boolean): String =
    when (this) {
        is Turning.Change.Merged -> {
            stringResource(R.string.chat_merged, "#$number")
        }

        Turning.Change.ChatFinished -> {
            stringResource(R.string.chat_finished)
        }

        Turning.Change.MadeRoom -> {
            stringResource(R.string.chat_made_room)
        }

        is Turning.Change.ToMode -> {
            if (joined) mode.word else stringResource(R.string.chat_switched, mode.word)
        }

        is Turning.Change.ToModel -> {
            if (joined) name else stringResource(R.string.chat_switched, name)
        }

        is Turning.Change.ToAgent -> {
            if (joined) name else stringResource(R.string.chat_switched, name)
        }
    }

private val Turning.Mode.word: String
    @Composable
    @ReadOnlyComposable
    get() =
        when (this) {
            Turning.Mode.FullAccess -> stringResource(R.string.chat_mode_full_access)
            Turning.Mode.Plan -> stringResource(R.string.chat_mode_plan)
        }

/** Above the first message. */
@Composable
internal fun StartedLine(
    at: Long,
    clock: () -> Long,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val locale = LocalConfiguration.current.locales[0]
    val words =
        remember(at, context, locale) {
            val zone = ZoneId.systemDefault()
            val then = Instant.ofEpochMilli(at).atZone(zone)
            val isThisYear = then.year == Instant.ofEpochMilli(clock()).atZone(zone).year

            fun words(pattern: String) =
                DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, pattern), locale).format(then)
            words(if (isThisYear) "dMMMM" else "dMMMMy") to
                words(if (DateFormat.is24HourFormat(context)) "Hm" else "hm")
        }
    QuietLine(stringResource(R.string.chat_started, words.first, words.second), modifier)
}

/** Something that this version can't show. */
@Composable
internal fun UnreadableLine(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    QuietLine(stringResource(R.string.chat_update), modifier.clickable(role = Role.Button, onClick = onClick))
}

@Composable
private fun QuietLine(
    text: String,
    modifier: Modifier,
) {
    Box(
        modifier.fillMaxWidth().padding(horizontal = 16.dp).heightIn(min = 40.dp),
        contentAlignment = Alignment.Center,
    ) { Text(text, color = ZerosColors.fg3, textAlign = TextAlign.Center, style = ZerosType.small) }
}

private val PressedShape = RoundedCornerShape(10.dp)
private val TurningStyle = ZerosType.part.copy(fontWeight = FontWeight.Normal, lineHeight = 18.sp)

/** All digits are equally wide, so nothing moves with the seconds. */
private val TimeStyle: TextStyle = ZerosType.part.copy(fontWeight = FontWeight.Normal, fontFeatureSettings = "tnum")

private const val CHANGE = 150
