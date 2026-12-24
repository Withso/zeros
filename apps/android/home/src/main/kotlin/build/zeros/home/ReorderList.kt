package build.zeros.home

import androidx.compose.animation.core.animate
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.max
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import build.zeros.core.home.ArrangedGroup
import build.zeros.core.home.GroupKey
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosType
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

/** Home's sections, to drag into another order by the grip and to hide with the eye. */
@Composable
internal fun ReorderList(
    sections: List<ArrangedGroup>,
    hides: (GroupKey) -> Boolean,
    onArrange: (List<GroupKey>) -> Unit,
    onHide: (GroupKey, Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val list = rememberLazyListState()
    val haptics = LocalHapticFeedback.current
    val order = remember { SectionOrder(sections, list, haptics) }
    LaunchedEffect(sections) { order.take(sections) }
    LaunchedEffect(order.dragged) { if (order.dragged != null) order.scrollAlong() }
    val arrange by rememberUpdatedState(onArrange)
    val scope = rememberCoroutineScope()
    // One line each, so all rows are equally high.
    val height = with(LocalDensity.current) { max(56.dp, 24.sp.toDp() + 16.dp) }

    LazyColumn(modifier.fillMaxSize(), list) {
        itemsIndexed(order.sections, { _, section -> section.key.id }) { index, section ->
            val key = section.key
            SectionRow(
                section = section,
                isHidden = hides(key),
                onHide = { onHide(key, it) },
                moves = listOf(-1, 1).filter { key != GroupKey.Archived && index + it in order.places },
                onMove = {
                    order.move(index, index + it)
                    arrange(order.keys)
                },
                onGrip = {
                    val drop: () -> Unit = {
                        arrange(order.keys)
                        order.drop(scope)
                    }
                    detectVerticalDragGestures({ order.start(key) }, drop, drop) { change, by ->
                        change.consume()
                        order.drag(by, height.toPx())
                    }
                },
                modifier =
                    if (order.dragged == key) {
                        Modifier.zIndex(1f).graphicsLayer { translationY = order.shownOffset }
                    } else {
                        Modifier.animateItem()
                    }.height(height),
            )
        }
    }
}

/** The order on screen, which is ahead of the saved one while a section is dragged. */
private class SectionOrder(
    sections: List<ArrangedGroup>,
    private val list: LazyListState,
    private val haptics: HapticFeedback,
) {
    var sections by mutableStateOf(sections)
        private set
    var dragged by mutableStateOf<GroupKey?>(null)
        private set

    /** How far the dragged section is from its place. */
    private var offset by mutableFloatStateOf(0f)

    /** As far as the list reaches on screen, while the finger may be beyond it. */
    val shownOffset: Float
        get() {
            val row = row ?: return offset
            val end = list.layoutInfo.viewportEndOffset - row.offset - row.size
            return if (end < -row.offset) offset else offset.coerceIn(-row.offset.toFloat(), end.toFloat())
        }

    private val row get() = list.layoutInfo.visibleItemsInfo.find { it.key == dragged?.id }
    private var height = 1f
    private var saved = sections
    private var settling: Job? = null

    /** Archived stays last. */
    val keys: List<GroupKey> get() = sections.map { it.key } - GroupKey.Archived
    val places: IntRange get() = keys.indices

    fun take(saved: List<ArrangedGroup>) {
        this.saved = saved
        if (dragged == null || saved.map { it.key } == sections.map { it.key }) sections = saved
    }

    fun start(key: GroupKey) {
        settling?.cancel()
        dragged = key
        offset = 0f
    }

    fun drag(
        by: Float,
        height: Float,
    ) {
        this.height = height
        val from = keys.indexOf(dragged)
        val visible = list.layoutInfo.visibleItemsInfo
        if (from < 0 || visible.isEmpty()) return
        val moved = (offset + by).coerceIn(-from * height, (places.last - from) * height)
        // Off the screen the row would lose the finger.
        val to = (from + (moved / height).roundToInt()).coerceIn(visible.first().index, visible.last().index)
        offset = moved - (to - from) * height
        if (to != from) {
            move(from, to)
            haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
        }
    }

    fun move(
        from: Int,
        to: Int,
    ) {
        // The list would follow its first row to the new place.
        list.requestScrollToItem(list.firstVisibleItemIndex, list.firstVisibleItemScrollOffset)
        sections = sections.toMutableList().apply { add(to, removeAt(from)) }
    }

    /** While a section is held beyond an edge, the list comes along, faster the farther it is. */
    suspend fun scrollAlong() {
        while (true) {
            withFrameNanos {}
            val beyond = (offset - shownOffset) * SCROLL_SHARE
            // Under half a row, so the section itself never leaves the screen.
            if (beyond != 0f) drag(list.scrollBy(beyond.coerceIn(-height / 2, height / 2)), height)
        }
    }

    /** Lets go of the section, which slides into its place. */
    fun drop(scope: CoroutineScope) {
        settling =
            scope.launch {
                animate(shownOffset, 0f) { value, _ -> offset = value }
                dragged = null
                // A section that came or went meanwhile.
                if (saved.map { it.key }.toSet() != sections.map { it.key }.toSet()) sections = saved
            }
    }
}

@Composable
private fun SectionRow(
    section: ArrangedGroup,
    isHidden: Boolean,
    onHide: (Boolean) -> Unit,
    /** Up and down, as far as there is a place. */
    moves: List<Int>,
    onMove: (Int) -> Unit,
    /** Follows the finger that holds the grip. */
    onGrip: suspend PointerInputScope.() -> Unit,
    modifier: Modifier = Modifier,
) {
    val key = section.key
    val name = key.title()
    val count = section.count?.let { pluralStringResource(R.plurals.home_workspaces, it, it) }
    val actions =
        moves.map { by ->
            CustomAccessibilityAction(stringResource(if (by < 0) R.string.home_move_up else R.string.home_move_down)) {
                onMove(by)
                true
            }
        }
    Row(modifier.fillMaxWidth().padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        // The whole start of the row takes the finger.
        Box(
            Modifier.size(56.dp).then(if (key == GroupKey.Archived) Modifier else Modifier.pointerInput(key, onGrip)),
            Alignment.Center,
        ) {
            if (key != GroupKey.Archived) {
                Icon(painterResource(R.drawable.ic_grip), null, Modifier.size(20.dp), ZerosColors.fg3)
            }
        }
        Row(
            Modifier
                .weight(1f)
                .clearAndSetSemantics {
                    contentDescription = listOfNotNull(name, count).joinToString()
                    customActions = actions
                },
            Arrangement.spacedBy(16.dp),
            Alignment.CenterVertically,
        ) {
            if (key is GroupKey.Repository) RepositoryLogo(key.name, alpha = if (isHidden) .45f else 1f)
            Text(
                text = name,
                modifier = Modifier.weight(1f),
                color = if (isHidden) ZerosColors.fg3 else ZerosColors.fg1,
                overflow = TextOverflow.Ellipsis,
                maxLines = 1,
                style = ZerosType.body,
            )
            if (section.count != null) {
                Text("${section.count}", color = ZerosColors.fg3, style = ZerosType.small.withEvenNumbers)
            }
        }
        ZerosIconButton(
            icon = if (isHidden) R.drawable.ic_eye_off else R.drawable.ic_eye,
            label = stringResource(if (isHidden) R.string.home_show else R.string.home_hide, name),
            onClick = { onHide(!isHidden) },
            modifier = Modifier.padding(start = 8.dp),
            size = 20.dp,
            color = if (isHidden) ZerosColors.fg3 else ZerosColors.fg2,
        )
    }
}

/** The part of the way beyond the edge that the list scrolls in each frame. */
private const val SCROLL_SHARE = .15f
