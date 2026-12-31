package build.zeros.composer.field

import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import build.zeros.composer.ComposerActions
import build.zeros.composer.ComposerLook
import build.zeros.composer.ComposerState
import build.zeros.composer.LocalField
import build.zeros.composer.Over
import build.zeros.composer.R
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileState
import build.zeros.core.composer.WaitsFor
import build.zeros.design.zerosMenuButton
import kotlin.math.abs

/** All tiles in one row that runs on to the right. A tile that is held opens its menu, or moves with the finger. */
@Composable
internal fun TileRow(
    look: ComposerLook,
    state: ComposerState,
    actions: ComposerActions,
) {
    val list = rememberLazyListState()
    val order = remember { TileOrder(look.tiles, list) }
    val haptics = LocalHapticFeedback.current
    val current by rememberUpdatedState(actions)
    val isMirrored = LocalLayoutDirection.current == LayoutDirection.Rtl
    LaunchedEffect(look.tiles) {
        val hasMore = look.tiles.size > order.tiles.size
        order.take(look.tiles)
        // A new tile stands at the end, and a person wants to see it.
        if (hasMore) list.animateScrollToItem(look.tiles.lastIndex)
    }
    LaunchedEffect(order.dragged) { if (order.dragged != null) order.scrollAlong() }
    val first =
        look.tiles
            .firstOrNull { it.state == TileState.Waiting && it.content.isFile }
            ?.id
            .takeIf { look.waitsFor != WaitsFor.Turn }
    val earlier = stringResource(R.string.composer_tile_earlier)
    val later = stringResource(R.string.composer_tile_later)
    LazyRow(
        state = list,
        contentPadding = PaddingValues(start = 12.dp, top = 12.dp, end = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        itemsIndexed(order.tiles, { _, tile -> tile.id }) { index, tile ->
            val isDragged = order.dragged == tile.id
            val hasMenu = state.over == Over.OnTile(tile.id)
            TileCard(
                tile = look.tiles.firstOrNull { it.id == tile.id } ?: tile,
                waitsFor = look.waitsFor,
                explains = tile.id == first,
                local = actions is LocalField,
                modifier =
                    Modifier
                        .then(
                            if (isDragged) {
                                Modifier.zIndex(1f).graphicsLayer {
                                    translationX = order.offset * if (isMirrored) -1 else 1
                                    scaleX = 1.04f
                                    scaleY = 1.04f
                                }
                            } else {
                                Modifier.animateItem()
                            },
                        ).then(if (hasMenu) Modifier.zerosMenuButton(state.tileMenu) else Modifier)
                        .pointerInput(tile.id) {
                            detectTapGestures { state.tap(tile.id, order.find(tile.id), current) }
                        }.pointerInput(tile.id) {
                            detectDragGesturesAfterLongPress(
                                onDragStart = {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    state.over = Over.OnTile(tile.id)
                                    order.hold(tile.id)
                                },
                                onDragEnd = { order.drop(current::move) },
                                onDragCancel = { order.drop(current::move) },
                            ) { change, by ->
                                change.consume()
                                val step = by.x * if (isMirrored) -1 else 1
                                if (order.drag(step, viewConfiguration.touchSlop)) state.over = null
                            }
                        }.semantics {
                            onClick {
                                state.tap(tile.id, order.find(tile.id), current)
                                true
                            }
                            onLongClick {
                                state.over = Over.OnTile(tile.id)
                                true
                            }
                            customActions =
                                listOfNotNull(
                                    CustomAccessibilityAction(earlier) {
                                        current.move(tile.id, index - 1)
                                        true
                                    }.takeIf { index > 0 },
                                    CustomAccessibilityAction(later) {
                                        current.move(tile.id, index + 1)
                                        true
                                    }.takeIf { index < order.tiles.lastIndex },
                                )
                        },
                onRemove = { current.remove(tile.id) },
            )
        }
    }
}

/** A tap tries again, says what is wrong, or opens it. */
private fun ComposerState.tap(
    id: String,
    tile: Tile?,
    actions: ComposerActions,
) {
    if (tile == null) return
    when {
        tile.retryImport || tile.state == TileState.Failed -> actions.retry(id)
        tile.state.isFaulty -> actions.explain(tile)
        else -> openTile(tile, actions)
    }
}

/** The order on the screen, which is ahead of the draft while a tile is dragged. */
@Stable
private class TileOrder(
    tiles: List<Tile>,
    private val list: LazyListState,
) {
    var tiles: List<Tile> by mutableStateOf(tiles)
        private set

    /** The one that follows the finger. */
    var dragged: String? by mutableStateOf(null)
        private set

    /** How far it is from its place. */
    var offset: Float by mutableFloatStateOf(0f)
        private set

    private var held: String? = null
    private var moved = 0f

    fun find(id: String): Tile? = tiles.firstOrNull { it.id == id }

    fun take(saved: List<Tile>) {
        if (dragged == null || saved.map { it.id }.toSet() != tiles.map { it.id }.toSet()) {
            tiles = saved
            dragged = null
        }
    }

    fun hold(id: String) {
        held = id
        moved = 0f
        offset = 0f
    }

    /** True at the moment it leaves its place. */
    fun drag(
        by: Float,
        slop: Float,
    ): Boolean {
        val id = held ?: return false
        moved += by
        if (dragged == null) {
            if (abs(moved) < slop) return false
            dragged = id
            offset = moved
            return true
        }
        offset += by
        swap()
        return false
    }

    /** With the tile whose middle it has passed. */
    private fun swap() {
        val shown = list.layoutInfo.visibleItemsInfo
        val mine = shown.firstOrNull { it.key == dragged } ?: return
        val middle = mine.offset + offset + mine.size / 2
        val other =
            shown.firstOrNull {
                it.key != dragged && middle > it.offset && middle < it.offset + it.size &&
                    abs(middle - (it.offset + it.size / 2)) < it.size / 2f
            } ?: return
        val from = tiles.indexOfFirst { it.id == mine.key }
        val to = tiles.indexOfFirst { it.id == other.key }
        if (from < 0 || to < 0) return
        val gap = list.layoutInfo.mainAxisItemSpacing
        offset -= if (to > from) (other.size + gap) else -(other.size + gap)
        // The row would follow its first tile to the new place.
        list.requestScrollToItem(list.firstVisibleItemIndex, list.firstVisibleItemScrollOffset)
        tiles = tiles.toMutableList().apply { add(to, removeAt(from)) }
    }

    fun drop(save: (String, Int) -> Unit) {
        val id = dragged
        held = null
        dragged = null
        offset = 0f
        if (id != null) save(id, tiles.indexOfFirst { it.id == id })
    }

    /** At an end of the row the others move on below the finger. */
    suspend fun scrollAlong() {
        while (dragged != null) {
            withFrameNanos {}
            val mine = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == dragged } ?: continue
            val start = mine.offset + offset
            val end = start + mine.size
            val step =
                when {
                    start < list.layoutInfo.viewportStartOffset -> -STEP
                    end > list.layoutInfo.viewportEndOffset -> STEP
                    else -> continue
                }
            val done = list.scrollBy(step)
            offset += done
            swap()
        }
    }

    private companion object {
        /** Pixels in one frame. */
        const val STEP = 12f
    }
}
