package build.zeros.session.above

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListItemInfo
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.LocalPinnableContainer
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.offset
import androidx.compose.ui.zIndex
import build.zeros.core.send.QueueRow
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosMenuAnchor
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
internal fun QueueList(
    rows: List<QueueRow>,
    /** The message that is being changed. */
    editing: String?,
    actions: QueueActions,
    names: QueueNames,
    menu: AboveMenu,
) {
    val list = rememberLazyListState()
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val order = remember { QueueOrder(list, haptics, scope) }
    SideEffect { order.take(rows) }
    LaunchedEffect(order.isHeld) { if (order.isHeld) order.follow() }
    val shown = order.arranged(rows)
    val places = shown.places
    val ids = shown.map { it.message.id }
    val move by rememberUpdatedState(actions::move)

    LazyColumn(
        // The card grows upwards. As fast as its rows move, so that those below a new one stand still.
        Modifier.roomForLift().animateContentSize(tween(FOLD)),
        list,
        PaddingValues(horizontal = EXTRA, vertical = 4.dp),
        userScrollEnabled = !order.isHeld,
    ) {
        itemsIndexed(shown, { _, row -> row.message.id }) { index, row ->
            val id = row.message.id
            val canMove = index in places && places.count() > 1
            val steps =
                listOf(R.string.above_queue_move_up to -1, R.string.above_queue_move_down to 1)
                    .filter { (_, by) -> canMove && index + by in places }
                    .map { (word, by) ->
                        CustomAccessibilityAction(stringResource(word)) {
                            order.step(id, by)?.let { move(id, it.before) }
                            true
                        }
                    }
            val hold: suspend PointerInputScope.() -> Unit = {
                detectDragGesturesAfterLongPress(
                    onDragStart = { order.lift(id) },
                    onDrag = { _, by -> order.drag(id, by.y) },
                    onDragEnd = { order.drop(id)?.let { move(id, it.before) } },
                    onDragCancel = { order.cancel(id) },
                )
            }
            val place = stringResource(R.string.chat_number_of, index + 1, shown.size)
            val issue = if (row.reason.isWrong) row.reason.words(names).withShortWords() else null
            MessageRow(
                row = row,
                place = place,
                issue = issue,
                steps = steps,
                onHold = hold.takeIf { canMove },
                isHeld = order.isHeld && order.raised == id,
                // After one row went, another one stands under the finger.
                key = ids,
                choices = actions.choices(row, editing, issue),
                menu = menu,
                modifier =
                    if (order.raised == id) {
                        Modifier.zIndex(1f).graphicsLayer { translationY = order.offset }
                    } else {
                        Modifier.animateItem(tween(FOLD), tween(FOLD), tween(FOLD))
                    },
            )
        }
    }
}

@Composable
private fun MessageRow(
    row: QueueRow,
    /** Such as "2 of 3". A screen reader says it again when the row was moved. */
    place: String,
    issue: String?,
    steps: List<CustomAccessibilityAction>,
    onHold: (suspend PointerInputScope.() -> Unit)?,
    isHeld: Boolean,
    /** See [StillGuard]. */
    key: Any?,
    choices: List<AboveChoice>,
    menu: AboveMenu,
    modifier: Modifier = Modifier,
) {
    val lift by animateFloatAsState(if (isHeld) 1f else 0f, tween(FOLD))
    val page = rememberMessageMenu(menu, row, choices, inList = true, issue = issue)
    val color = if (menu.page === page) ZerosColors.border2 else Color.Transparent
    if (isHeld) KeepsItsPlace()
    val hold = if (onHold == null) Modifier else Modifier.pointerInput(row.message.id) { onHold() }
    Row(
        modifier
            .fillMaxWidth()
            .lifted(lift)
            .background(color)
            .heightIn(min = 44.dp)
            .then(hold)
            .padding(end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            row.message.content
                .words()
                .withShortWords(),
            Modifier
                .weight(1f)
                .padding(start = 46.dp, top = 6.dp, end = 8.dp, bottom = 6.dp)
                .semantics {
                    stateDescription = if (issue == null) place else "$place, $issue"
                    customActions = steps
                },
            color = ZerosColors.fg1,
            overflow = TextOverflow.Ellipsis,
            maxLines = 1,
            style = ZerosType.text,
        )
        if (choices.isNotEmpty()) {
            StillGuard(key) {
                PlainIconButton(
                    R.drawable.ic_above_more,
                    page.name,
                    { menu.page = page },
                    Modifier.opens(menu, page, UnderDots),
                    size = 18.dp,
                    color = if (issue != null) ZerosColors.redText else ZerosColors.fg2,
                )
            }
        }
    }
}

/** The drawn row that a finger holds: lighter, a little to the side and above the others. */
@Composable
private fun Modifier.lifted(lift: Float): Modifier {
    if (lift == 0f) return this
    val shadow = Shadow(28.dp, Color.Black, offset = DpOffset(0.dp, 10.dp), alpha = .5f * lift)
    val extra = EXTRA * lift
    return padding(start = 6.dp * lift)
        .roomForLift(extra)
        .dropShadow(LiftedShape, shadow)
        .background(ZerosColors.bg4.copy(alpha = lift), LiftedShape)
        .padding(horizontal = extra)
}

/** The list and the raised background reach past the row without changing what the parent measures. */
private fun Modifier.roomForLift(extra: Dp = EXTRA): Modifier =
    layout { child, room ->
        val side = extra.roundToPx()
        val place = child.measure(room.offset(horizontal = 2 * side))
        layout(place.width - 2 * side, place.height) { place.placeRelative(-side, 0) }
    }

/** A row that a finger holds isn't dropped by the list, even where it isn't in sight for a moment. */
@Composable
private fun KeepsItsPlace() {
    val container = LocalPinnableContainer.current
    DisposableEffect(container) {
        val pin = container?.pin()
        onDispose { pin?.release() }
    }
}

/** Keep callbacks current, but never put a different message or action under an open menu. */
@Composable
internal fun rememberMessageMenu(
    menu: AboveMenu,
    row: QueueRow,
    choices: List<AboveChoice>,
    inList: Boolean = false,
    issue: String? = null,
): MenuPage {
    val name = stringResource(R.string.above_queue_more)
    // In a long list the menu opens at the dots of its own row, not above the whole card.
    val anchor =
        if (inList) {
            remember { ZerosMenuAnchor(MENU_GAP) }
        } else {
            LocalCardAnchor.current ?: remember { ZerosMenuAnchor() }
        }
    return key(row.message.id, row.message.content, choices.map { it.text }, issue) {
        val shown = rememberUpdatedState(choices)
        // Some problems have no recovery action to carry their explanation.
        val heading = issue?.takeUnless { reason -> choices.any { it.note == reason } }
        val page = remember(name, anchor) { MenuPage(name, shown, anchor, heading, isQueue = true) }
        DisposableEffect(menu, page) {
            onDispose {
                if (menu.page === page) {
                    menu.page = null
                    menu.interrupted = true
                }
            }
        }
        page
    }
}

// ---- the order

/** Where a message goes: before another one, or to the end. */
private class Place(
    val before: String?,
)

/** A message that isn't where the queue has it, with all that come after it, the next one first. */
private class Moved(
    val id: String,
    val after: List<String>,
)

/**
 * The order on screen, which is ahead of the queue while a message is moved and until the queue says the same. Messages
 * can come and go meanwhile, so it only remembers what the moved one stands before.
 */
@Stable
private class QueueOrder(
    private val list: LazyListState,
    private val haptics: HapticFeedback,
    private val scope: CoroutineScope,
) {
    private var moved by mutableStateOf<Moved?>(null)

    /** The row above the others, from its lift until it lies in its place again. */
    var raised by mutableStateOf<String?>(null)
        private set

    /** A finger is on it. */
    var isHeld by mutableStateOf(false)
        private set

    /** How far the raised row is from its place. */
    var offset by mutableFloatStateOf(0f)
        private set

    /** Where the finger wants its upper edge, seen from the list. */
    private var wanted = 0f

    /** Messages came or went under the finger, and the held one has to stay between the same two. */
    private var hasNews = false
    private var height = 0
    private var rows = emptyList<QueueRow>()
    private var settling: Job? = null
    private var waiting: Job? = null

    fun arranged(rows: List<QueueRow>): List<QueueRow> {
        val moved = moved ?: return rows
        val row = rows.find { it.message.id == moved.id && it.message.isHere } ?: return rows
        val others = rows - row
        val next = moved.after.firstNotNullOfOrNull { id -> others.place(id) } ?: others.size
        return others.with(row, maxOf(next, others.places.first))
    }

    fun take(rows: List<QueueRow>) {
        if (rows.map { it.message.id } != this.rows.map { it.message.id }) hasNews = true
        this.rows = rows
        if (isHeld && rows.none { it.message.id == raised && it.message.isHere }) letGo()
        if (!isHeld && moved != null && arranged(rows) == rows) moved = null
    }

    fun lift(id: String) {
        val row = list.layoutInfo.visibleItemsInfo.find { it.key == id } ?: return
        settling?.cancel()
        if (raised != id) offset = 0f
        wanted = row.offset + offset
        height = row.size
        raised = id
        isHeld = true
        hasNews = false
        haptics.performHapticFeedback(HapticFeedbackType.GestureThresholdActivate)
    }

    fun drag(
        id: String,
        by: Float,
    ) {
        if (isHeld && raised == id) wanted += by
    }

    /** Each frame, for the list can move under a finger that rests. */
    suspend fun follow() {
        while (true) {
            withFrameNanos {}
            scrollAlong()
            makeRoom()
        }
    }

    /** Returns where it goes, or nothing if that is where it was. */
    fun drop(id: String): Place? {
        if (!isHeld || raised != id) return null
        makeRoom()
        isHeld = false
        settling =
            scope.launch {
                animate(offset, 0f, animationSpec = tween(FOLD)) { value, _ -> offset = value }
                raised = null
            }
        return place(id)
    }

    /** The phone took the finger away, as for a call. */
    fun cancel(id: String) {
        if (isHeld && raised == id) letGo()
    }

    /** One place up or down. */
    fun step(
        id: String,
        by: Int,
    ): Place? {
        val now = arranged(rows)
        val to = (now.place(id) ?: return null) + by
        if (isHeld || to !in now.places) return null
        val visible = list.layoutInfo.visibleItemsInfo
        val first = list.firstVisibleItemIndex
        when {
            visible.isEmpty() || to <= first -> list.requestScrollToItem(to)
            to >= visible.last().index -> list.requestScrollToItem(first + 1)
            else -> staysWhereItIs()
        }
        moved = Moved(id, now.filter { it.message.id != id }.after(to))
        return place(id)
    }

    private fun letGo() {
        isHeld = false
        raised = null
        moved = null
        offset = 0f
    }

    private fun place(id: String): Place? {
        val now = arranged(rows)
        waiting?.cancel()
        if (now == rows) {
            moved = null
            return null
        }
        waiting =
            scope.launch {
                delay(PATIENCE)
                // The queue didn't take it.
                if (!isHeld) moved = null
            }
        return Place(now.getOrNull(now.indexOfFirst { it.message.id == id } + 1)?.message?.id)
    }

    /** Beyond an edge the list comes along, faster the farther the finger is. */
    private fun scrollAlong() {
        val info = list.layoutInfo
        val start = info.viewportStartOffset.toFloat()
        val beyond = wanted - wanted.coerceIn(start, maxOf(start, (info.viewportEndOffset - height).toFloat()))
        if (beyond == 0f) return
        // Those in front can't be passed, so there is nothing to see further up.
        val front = info.visibleItemsInfo.find { it.index == arranged(rows).places.first }
        if (beyond < 0 && front != null && front.offset >= start) return
        list.dispatchRawDelta((beyond * SCROLL_SHARE).coerceIn(-height / 2f, height / 2f))
    }

    /** Puts the held row between those that the finger is between. */
    private fun makeRoom() {
        val id = raised ?: return
        val now = arranged(rows)
        val visible = list.layoutInfo.visibleItemsInfo
        // The last change isn't on screen yet, so the finger is between others than it seems.
        if (visible.isEmpty() || visible.any { now.getOrNull(it.index)?.message?.id != it.key }) return
        val own = visible.find { it.key == id }
        if (hasNews && own != null) wanted = own.offset + offset
        hasNews = false
        val others = now.filter { it.message.id != id }
        val beside = visible.filter { it.key != id }

        // As if the held one weren't there.
        fun LazyListItemInfo.top() = if (own != null && index > own.index) offset - own.size else offset
        val next = beside.find { it.top() + it.size / 2f > wanted }
        val last = beside.lastOrNull() ?: return
        val to =
            (others.place(next?.key) ?: ((others.place(last.key) ?: return) + 1)).coerceAtLeast(others.places.first)
        val from = now.place(id)
        if (to != from) {
            // As the first row in sight it must not be cut off so far that nothing of it is left.
            staysWhereItIs(most = height / 2)
            moved = Moved(id, others.after(to))
            haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
        }

        fun row(place: Int) = beside.find { it.key == others.getOrNull(place)?.message?.id }
        val place = row(to)?.top() ?: row(to - 1)?.let { it.top() + it.size } ?: own?.offset ?: return
        // No farther than there are places, and never out of the card.
        val first = maxOf(list.layoutInfo.viewportStartOffset, row(others.places.first)?.top() ?: Int.MIN_VALUE)
        val end = if (row(others.lastIndex) == null) Int.MAX_VALUE else last.top() + last.size
        val most = maxOf(first, minOf(list.layoutInfo.viewportEndOffset - height, end))
        offset = wanted.coerceIn(first.toFloat(), most.toFloat()) - place
    }

    /** Otherwise the list would follow its first row to the new place. */
    private fun staysWhereItIs(most: Int = Int.MAX_VALUE) {
        list.requestScrollToItem(list.firstVisibleItemIndex, minOf(list.firstVisibleItemScrollOffset, most))
    }
}

/** What the server has or is about to get, and all before that, stays where it is. */
private val List<QueueRow>.places: IntRange get() = indexOfLast { !it.message.isHere } + 1..lastIndex

private fun List<QueueRow>.place(id: Any?): Int? = indexOfFirst { it.message.id == id }.takeIf { it >= 0 }

private fun List<QueueRow>.after(place: Int): List<String> = drop(place).map { it.message.id }

private fun List<QueueRow>.with(
    row: QueueRow,
    place: Int,
): List<QueueRow> = take(place) + row + drop(place)

private val EXTRA = 2.dp
private val LiftedShape = RoundedCornerShape(12.dp)

/** The menu begins in the middle of the button, so that it covers little of the rows above. */
private val MENU_GAP = (-25).dp

/** The part of the way beyond the edge that the list scrolls in each frame. */
private const val SCROLL_SHARE = .15f

/** How long the queue has for a move. It saves it first. */
private const val PATIENCE = 2_000L

/** As the cards come and go. */
private const val FOLD = 120
