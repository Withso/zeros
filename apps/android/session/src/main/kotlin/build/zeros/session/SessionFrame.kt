package build.zeros.session

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.ScrollableState
import androidx.compose.foundation.gestures.scrollable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imeAnimationTarget
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.SubcomposeLayout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import androidx.compose.ui.unit.offset
import androidx.compose.ui.unit.sp
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosMotion
import build.zeros.design.ZerosType
import build.zeros.design.ZerosWorkingMark
import build.zeros.design.R as DesignR

public data class SessionTitle(
    /** The workspace. */
    val name: String,
    /** The repository and the session. */
    val place: String,
    val mark: SessionMark? = null,
)

public enum class SessionMark {
    Working,

    /** An agent of the workspace waits for an answer, here or in another session. */
    NeedsYou,
}

/**
 * The places of an open session, from the top of the screen to the bottom. It keeps them clear of the phone's own edges
 * and of the keyboard, so none of them has to.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
public fun SessionFrame(
    title: SessionTitle,
    onBack: () -> Unit,
    /** Opens the sessions of the workspace. None while there is only this one. */
    onSessions: (() -> Unit)?,
    onMore: (() -> Unit)?,
    /** A menu or a sheet is open, so nothing below it can be reached, by a screen reader neither. */
    isCovered: Boolean,
    modifier: Modifier = Modifier,
    /** Changes how everything below [over] looks, as while something is dragged onto the screen. */
    veil: Modifier = Modifier,
    /** One small pill at the most. */
    notice: (@Composable () -> Unit)? = null,
    /** The cards that stand on the message field. Each of them leaves 6 below it. */
    above: @Composable ColumnScope.() -> Unit = {},
    /** None where the person can't write. */
    field: (@Composable () -> Unit)? = null,
    /** What stands in the place of the keyboard, from the end of the screen up, as the photos do. */
    low: () -> Dp = { 0.dp },
    /** The person is at the field, also when no keyboard comes because there is a real one. */
    isWriting: Boolean = false,
    /** Menus and sheets, each over the whole screen. */
    over: @Composable () -> Unit = {},
    underControls: Boolean = false,
    chatScroll: ScrollableState? = null,
    /** The messages. They fill the room, and leave free what they are given. */
    messages: @Composable (PaddingValues) -> Unit,
) {
    val bottom = WindowInsets.navigationBars.union(WindowInsets.ime).union(remember(low) { Low(low) })
    Box(modifier.fillMaxSize().background(ZerosColors.bg1).windowInsetsPadding(sides)) {
        Column(
            veil
                .fillMaxSize()
                .then(if (isCovered) Modifier.clearAndSetSemantics {} else Modifier),
        ) {
            TitleBar(title, onBack, onSessions, onMore)
            val keyboard = with(LocalDensity.current) { WindowInsets.imeAnimationTarget.getBottom(this).toDp() }
            val isTyping = isWriting || keyboard > NAVIGATION
            val typing = animateFloatAsState(if (isTyping) 1f else 0f, ZerosMotion.room)
            SubcomposeLayout(Modifier.weight(1f).readable()) { room ->
                val controls =
                    subcompose("controls") {
                        Box(propagateMinConstraints = true) {
                            if (underControls) {
                                Spacer(Modifier.matchParentSize().shade(if (isCovered) null else chatScroll))
                            }
                            Column(
                                Modifier
                                    .windowInsetsPadding(bottom.only(WindowInsetsSides.Bottom))
                                    .aroundField(typing::value, field != null),
                            ) {
                                Column(Modifier.weight(1f, fill = false), content = above)
                                if (field != null) Box(Modifier.pointerInput(Unit) {}) { field() }
                            }
                        }
                    }.single().measure(room.copy(minHeight = 0))
                val covered = if (underControls) controls.height else 0
                val available = room.maxHeight - controls.height
                val chat =
                    subcompose("messages") {
                        Box(Modifier.fillMaxSize()) {
                            var pixels by remember { mutableIntStateOf(0) }
                            val free = if (notice == null) 4.dp else LocalDensity.current.noticeHeight(pixels) + 4.dp
                            CompositionLocalProvider(LocalUnderControls provides underControls) {
                                messages(PaddingValues(16.dp, free, 16.dp, covered.toDp() + 12.dp))
                            }
                            if (notice != null) {
                                val measured = Modifier.fillMaxWidth().onSizeChanged { pixels = it.height }
                                Box(measured, Alignment.TopCenter) { notice() }
                            }
                        }
                    }.single().measure(room.copy(minHeight = available + covered, maxHeight = available + covered))
                layout(room.maxWidth, room.maxHeight) {
                    chat.placeRelative(0, 0)
                    controls.placeRelative(0, available)
                }
            }
        }
        over()
    }
}

@Composable
private fun TitleBar(
    title: SessionTitle,
    onBack: () -> Unit,
    onSessions: (() -> Unit)?,
    onMore: (() -> Unit)?,
) {
    Row(
        Modifier
            .statusBarsPadding()
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ZerosIconButton(DesignR.drawable.ic_back, stringResource(R.string.session_back), onBack)
        TitleBlock(title, onSessions, Modifier.weight(1f))
        if (onMore == null) {
            Spacer(Modifier.size(12.dp))
        } else {
            ZerosIconButton(R.drawable.ic_session_more, stringResource(R.string.session_more), onMore)
        }
    }
}

@Composable
private fun TitleBlock(
    title: SessionTitle,
    onSessions: (() -> Unit)?,
    modifier: Modifier,
) {
    val label = stringResource(R.string.session_chats)
    val mark =
        when (title.mark) {
            SessionMark.Working -> stringResource(R.string.session_working)
            SessionMark.NeedsYou -> stringResource(R.string.session_needs_you)
            null -> null
        }
    Column(
        modifier
            .clip(RoundedCornerShape(12.dp))
            .then(
                if (onSessions == null) {
                    Modifier
                } else {
                    Modifier.clickable(onClickLabel = label, role = Role.Button, onClick = onSessions)
                },
            ).semantics(mergeDescendants = true) {
                heading()
                if (mark != null) stateDescription = mark
            }.heightIn(min = 48.dp)
            .padding(start = 2.dp, end = 4.dp)
            .padding(vertical = LocalDensity.current.titlePadding),
        Arrangement.Center,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                title.name,
                Modifier.weight(1f, fill = false),
                ZerosColors.fg1,
                overflow = TextOverflow.Ellipsis,
                maxLines = 1,
                style = LocalDensity.current.titleName,
            )
            if (onSessions != null) {
                Icon(painterResource(DesignR.drawable.ic_chevron_down), null, Modifier.size(15.dp), ZerosColors.fg3)
            }
            when (title.mark) {
                SessionMark.Working -> ZerosWorkingMark(title.place, size = 13.dp)
                SessionMark.NeedsYou -> Box(Modifier.size(8.dp).background(ZerosColors.orangeText, CircleShape))
                null -> Unit
            }
        }
        Text(
            title.place,
            color = ZerosColors.fg3,
            overflow = TextOverflow.Ellipsis,
            maxLines = 1,
            style = LocalDensity.current.titlePlace,
        )
    }
}

/** With the largest text the name keeps the room, and is a step smaller, or little of it would be left. */
private val Density.isTitleLarge: Boolean get() = fontScale >= 1.5f

internal val Density.titlePadding: Dp get() = if (isTitleLarge) 4.dp else 0.dp
internal val Density.titleName: TextStyle get() = if (isTitleLarge) LARGE_NAME else ZerosType.barTitle
internal val Density.titlePlace: TextStyle get() = if (isTitleLarge) LARGE_PLACE else ZerosType.note

private val LARGE_NAME = ZerosType.barTitle.copy(fontSize = 15.sp, lineHeight = 20.sp)
private val LARGE_PLACE = ZerosType.note.copy(fontSize = 12.sp, lineHeight = 17.sp)

/** On a tablet a line that goes from one edge to the other is hard to read. */
private fun Modifier.readable(): Modifier =
    fillMaxWidth().wrapContentWidth(Alignment.CenterHorizontally).widthIn(max = 640.dp).fillMaxWidth()

/** What stands at the end of the screen, for as long as it moves, too. */
private class Low(
    private val height: () -> Dp,
) : WindowInsets {
    override fun getBottom(density: Density) = with(density) { height().roundToPx() }

    override fun getTop(density: Density) = 0

    override fun getLeft(
        density: Density,
        layoutDirection: LayoutDirection,
    ) = 0

    override fun getRight(
        density: Density,
        layoutDirection: LayoutDirection,
    ) = 0
}

/**
 * The field leaves 12 at its sides and 4 below it. While the person writes it is 8 all around. Where there is none, the
 * last card has left 6 of that already.
 */
private fun Modifier.aroundField(
    typing: () -> Float,
    hasField: Boolean,
): Modifier =
    layout { field, room ->
        val side = lerp(12.dp, 8.dp, typing()).roundToPx()
        val below = (if (hasField) lerp(4.dp, 8.dp, typing()) else lerp(8.dp, 2.dp, typing())).roundToPx()
        val place = field.measure(room.offset(-2 * side, -below))
        layout(place.width + 2 * side, place.height + below) { place.placeRelative(side, 0) }
    }

/** The phone's own edges at the sides, when it lies on its side. */
private val sides: WindowInsets
    @Composable get() = WindowInsets.systemBars.union(WindowInsets.displayCutout).only(WindowInsetsSides.Horizontal)

/** A pill with one line of usual text, and what a finger needs around it. */
private val NOTICE = 44.dp

/** In large text, and with a long name, a notice is higher than usual. */
private fun Density.noticeHeight(pixels: Int): Dp = if (pixels > NOTICE.roundToPx()) pixels.toDp() else NOTICE

/** No bar of the phone is higher, and every keyboard is. */
private val NAVIGATION = 80.dp

internal val LocalUnderControls = compositionLocalOf { false }

// A sibling behind the controls gets only the gaps, keeping presses away from the messages below.
private fun Modifier.shade(scroll: ScrollableState?): Modifier {
    val input =
        if (scroll == null) {
            Modifier.pointerInput(Unit) {}
        } else {
            Modifier.clearAndSetSemantics {}.scrollable(scroll, Orientation.Vertical, reverseDirection = true)
        }
    return then(input)
        .drawBehind {
            val ground = ZerosColors.bg1
            drawRect(
                Brush.verticalGradient(
                    0f to ground.copy(alpha = 0f),
                    .42f to ground.copy(alpha = .65f),
                    .72f to ground,
                    1f to ground,
                ),
            )
        }
}
