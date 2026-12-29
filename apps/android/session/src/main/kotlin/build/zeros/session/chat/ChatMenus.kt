package build.zeros.session.chat

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitLongPressOrCancellation
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.text.selection.SelectionState
import androidx.compose.foundation.text.selection.rememberSelectionState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.center
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.toOffset
import build.zeros.core.turns.Asked
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.Said
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuLine
import build.zeros.session.R
import kotlinx.coroutines.flow.first
import kotlin.math.roundToInt

/** The message that a person held: first its menu is open, then its words may be selected. */
@Stable
public class HeldMessage {
    internal var menu: OpenMenu? by mutableStateOf(null)
        private set

    /** The key of the line whose words can be selected. */
    internal var selecting: String? by mutableStateOf(null)
        private set

    internal val isMenuOpen: Boolean get() = menu != null

    internal fun open(menu: OpenMenu) {
        selecting = null
        this.menu = menu
    }

    internal fun close() {
        menu = null
    }

    internal fun select(key: String) {
        menu = null
        selecting = key
    }

    internal fun stopSelecting() {
        selecting = null
    }
}

internal class OpenMenu(
    val key: String,
    val item: ChatItem,
    /** As it was written. */
    val text: String,
    /** The end of the turn that it answers. */
    val turn: String?,
    /** Where the finger is, in the window. */
    val finger: Offset,
    /** Where the bubble ends that the menu belongs to. An answer has none. */
    val edge: Float?,
)

private val OpenMenu.name: Int
    get() = if (item is Said) R.string.chat_menu_of_answer else R.string.chat_menu_of_asked

/** The menu of a message. It lies over the whole screen, so the screen puts it above everything else. */
@Composable
public fun ChatMenu(
    held: HeldMessage,
    actions: ChatActions,
    canBranch: Boolean,
    canChange: Boolean,
) {
    FingerMenu(
        menu = held.menu,
        name = { stringResource(it.name) },
        position = { it.finger.copy(x = it.edge ?: it.finger.x) },
        atStart = { it.item is Said },
        onClose = held::close,
    ) { Rows(it, held, actions, canBranch, canChange) }
}

@Composable
internal fun <T : Any> FingerMenu(
    menu: T?,
    name: @Composable (T) -> String,
    position: (T) -> Offset,
    atStart: (T) -> Boolean,
    onClose: () -> Unit,
    content: @Composable (T) -> Unit,
) {
    // While the menu closes, it stays where it was.
    var last by remember { mutableStateOf(menu) }
    if (menu != null) last = menu
    var rows by remember { mutableStateOf(IntSize.Zero) }
    val bars = WindowInsets.safeDrawing
    val direction = LocalLayoutDirection.current
    val isAnswer = last?.let(atStart) == true
    val isAtRight = isAnswer == (direction == LayoutDirection.Rtl)

    if (menu != null) Box(Modifier.fillMaxSize().pointerInput(onClose) { detectTapGestures { onClose() } })
    Box(
        Modifier
            .fillMaxSize()
            .layout { measurable, constraints ->
                val space = 12.dp.roundToPx()
                val top = bars.getTop(this) + space
                val bottom = constraints.maxHeight - bars.getBottom(this) - space
                // The menu keeps this far away from the edges of what it is given.
                val side = MENU_SIDE.roundToPx()
                val above = MENU_ABOVE.roundToPx()
                val height = bottom - top + above + side
                val placeable = measurable.measure(constraints.copy(minHeight = height, maxHeight = height))
                layout(constraints.maxWidth, constraints.maxHeight) {
                    val shown = last ?: return@layout placeable.place(0, 0)
                    val corner = coordinates?.positionInRoot() ?: Offset.Zero
                    val wide = rows.width + 2 * ROWS_SIDE.roundToPx()
                    val high = rows.height + 2 * ROWS_ABOVE.roundToPx()
                    val focus = position(shown) - corner
                    val x = focus.x.roundToInt()
                    val y = focus.y.roundToInt()
                    val left =
                        (if (isAtRight) x - wide else x)
                            .coerceIn(side, maxOf(side, constraints.maxWidth - side - wide))
                    val finger = FINGER.roundToPx()
                    val below = y + finger
                    val hasRoom = below + high <= bottom
                    val start =
                        (if (hasRoom) below else y - finger - high)
                            .coerceIn(top, maxOf(top, bottom - high))
                    val shift = if (isAtRight) left + wide + side - constraints.maxWidth else left - side
                    placeable.place(shift, start - above)
                }
            }.consumeWindowInsets(WindowInsets.systemBars),
    ) {
        ZerosMenu(
            page = menu,
            name = name,
            onPage = { if (it == null) onClose() },
            side = if (isAnswer) Alignment.Start else Alignment.End,
            hasChecks = { false },
        ) { Column(Modifier.onSizeChanged { rows = it }) { content(it) } }
    }
}

@Composable
private fun Rows(
    menu: OpenMenu,
    held: HeldMessage,
    actions: ChatActions,
    canBranch: Boolean,
    canChange: Boolean,
) {
    val then = { action: () -> Unit ->
        held.close()
        action()
    }
    val hasWords = menu.text.isNotBlank()
    if (hasWords) WordRows(menu, held, actions, then)
    val item = menu.item
    val turn = menu.turn
    val branches = canBranch && item is Said && item.isAnswer && !item.isBeingWritten
    if (branches || turn != null) ZerosMenuLine()
    if (branches) {
        ZerosMenuItem(
            text = stringResource(R.string.chat_side_chat),
            onClick = { then { actions.branch(item) } },
            icon = R.drawable.ic_chat_said,
        )
    }
    if (turn != null) {
        ZerosMenuItem(
            text = stringResource(R.string.chat_details),
            onClick = { then { actions.showDetails(turn) } },
            icon = R.drawable.ic_chat_details,
        )
    }
    if (canChange && item is Asked && item.canGoAgain) {
        if (hasWords) ZerosMenuLine()
        ZerosMenuItem(
            text = stringResource(R.string.chat_change),
            onClick = { then { actions.change(item) } },
            icon = R.drawable.ic_chat_pen,
        )
    }
}

@Composable
private fun WordRows(
    menu: OpenMenu,
    held: HeldMessage,
    actions: ChatActions,
    then: (() -> Unit) -> Unit,
) {
    ZerosMenuItem(
        text = stringResource(R.string.chat_copy),
        onClick = { then { actions.copy(menu.text) } },
        icon = R.drawable.ic_chat_copy,
    )
    ZerosMenuItem(
        text = stringResource(R.string.chat_select_text),
        onClick = { held.select(menu.key) },
        icon = R.drawable.ic_chat_select_text,
    )
    ZerosMenuItem(
        text = stringResource(R.string.chat_share),
        onClick = { then { actions.share(menu.text) } },
        icon = R.drawable.ic_chat_share,
    )
}

/** It goes again with all its files, so they have to be in the workspace. */
internal val Asked.canGoAgain: Boolean
    get() {
        val request = original ?: this
        return request.canChange && request.author == null && !request.isOnItsWay &&
            request.attachments.all { it.path != null }
    }

/** Without words there is nothing to copy, to select or to share. */
internal fun Asked.hasMenu(canChange: Boolean): Boolean = text.isNotBlank() || (canChange && canGoAgain)

/** Where the finger is, and what it rests on. */
internal typealias OnMenu = (finger: Offset, place: LayoutCoordinates) -> Unit

/** Opens the menu where a finger rests for a moment, if there is one. A screen reader opens it at the middle. */
@Composable
internal fun Modifier.opensMenu(onOpen: OnMenu?): Modifier = if (onOpen == null) this else opens(onOpen)

@Composable
private fun Modifier.opens(onOpen: OnMenu): Modifier {
    val open by rememberUpdatedState(onOpen)
    val haptics = LocalHapticFeedback.current
    val label = stringResource(R.string.chat_open_menu)
    val place = remember { Place() }
    return onGloballyPositioned { place.coordinates = it }
        .semantics {
            onLongClick(label) {
                place.coordinates?.let { open(it.localToRoot(it.size.center.toOffset()), it) }
                true
            }
        }.pointerInput(haptics) {
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                val press = awaitLongPressOrCancellation(down.id) ?: return@awaitEachGesture
                val coordinates = place.coordinates ?: return@awaitEachGesture
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                open(coordinates.localToRoot(press.position), coordinates)
                // A link under the finger must not open when the finger leaves.
                do {
                    val event = awaitPointerEvent(PointerEventPass.Initial)
                    event.changes.forEach { it.consume() }
                } while (event.changes.any { it.pressed })
            }
        }
}

private class Place {
    var coordinates: LayoutCoordinates? = null
}

/** Begins with all words, and is over when none are selected any more. */
@Composable
internal fun rememberSelection(onEnd: () -> Unit): SelectionState {
    val selection = rememberSelectionState()
    val end by rememberUpdatedState(onEnd)
    LaunchedEffect(selection) {
        // Only words that have their place can be selected.
        withFrameNanos {}
        if (selection.selectedTexts.isEmpty()) selection.selectAll()
        snapshotFlow { selection.selectedTexts.all { it.isEmpty() } }.first { it }
        end()
    }
    return selection
}

/** So the finger doesn't hide the menu. */
private val FINGER = 36.dp

/** Where `ZerosMenu` puts its card in the space that it is given. */
private val MENU_SIDE = 12.dp
private val MENU_ABOVE = 52.dp

/** What the card has around its rows. */
private val ROWS_SIDE = 1.dp
private val ROWS_ABOVE = 5.dp
