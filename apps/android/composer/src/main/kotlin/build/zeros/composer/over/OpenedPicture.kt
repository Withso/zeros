package build.zeros.composer.over

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import build.zeros.composer.R
import build.zeros.composer.field.SavedPicture
import build.zeros.composer.field.isFilm
import build.zeros.composer.field.picture
import build.zeros.composer.intake.large
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosType
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import kotlin.math.abs
import build.zeros.design.R as DesignR

/** The pictures of the message over the whole screen, one beside the other. */
@Composable
internal fun OpenedPicture(
    tiles: List<Tile>,
    openId: String?,
    onRemove: (String) -> Unit,
    /** Another one, or none to close. */
    onOpen: (String?) -> Unit,
) {
    val pictures = tiles.filter { it.picture != null && !it.content.isFilm }
    val index = pictures.indexOfFirst { it.id == openId }
    if (openId == null || index < 0) {
        // The last one was taken out.
        LaunchedEffect(openId) { if (openId != null) onOpen(null) }
        return
    }
    val pages = rememberPagerState(index) { pictures.size }
    val currentOnOpen by rememberUpdatedState(onOpen)
    val currentPictures by rememberUpdatedState(pictures)
    LaunchedEffect(pages) {
        snapshotFlow { pages.settledPage }.collect { page ->
            currentPictures.getOrNull(page)?.let { currentOnOpen(it.id) }
        }
    }
    BackHandler { onOpen(null) }
    val scope = rememberCoroutineScope()
    val fall = remember { Animatable(0f) }
    val shown = pictures[pages.currentPage.coerceIn(pictures.indices)]
    val name = (shown.content as TileContent.File).name
    Column(
        Modifier
            .fillMaxSize()
            .background(GROUND)
            .pointerInput(Unit) { detectTapGestures {} }
            .windowInsetsPadding(WindowInsets.systemBars)
            .semantics { paneTitle = name },
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ZerosIconButton(DesignR.drawable.ic_clear, stringResource(R.string.composer_close), { onOpen(null) })
            Column(Modifier.weight(1f)) {
                Text(
                    name,
                    color = ZerosColors.fg1,
                    overflow = TextOverflow.Ellipsis,
                    maxLines = 1,
                    style = ZerosType.barTitle,
                )
                Text(
                    stringResource(R.string.composer_picture_count, pages.currentPage + 1, pictures.size),
                    color = ZerosColors.fg3,
                    style = ZerosType.note,
                )
            }
            ZerosIconButton(
                icon = R.drawable.ic_composer_remove,
                label = stringResource(R.string.composer_remove),
                onClick = {
                    val next = pictures.getOrNull(pages.currentPage + 1) ?: pictures.getOrNull(pages.currentPage - 1)
                    onOpen(next?.id)
                    onRemove(shown.id)
                },
                size = 20.dp,
            )
        }
        HorizontalPager(
            pages,
            Modifier.weight(1f).fillMaxWidth().graphicsLayer {
                translationY = fall.value
                alpha = if (fall.value > 0) 1f - (fall.value / size.height).coerceIn(0f, 1f) else 1f
            },
            key = { pictures[it].id },
        ) { page ->
            LargePicture(
                file = pictures[page].content as TileContent.File,
                onPull = { by -> scope.launch { fall.snapTo(maxOf(fall.value + by, 0f)) } },
                onPulled = { isFar -> if (isFar) onOpen(null) else scope.launch { fall.animateTo(0f) } },
            )
        }
        if (pictures.size > 1) {
            Strip(pictures, pages.currentPage) { scope.launch { pages.animateScrollToPage(it) } }
        }
    }
}

@Composable
private fun Strip(
    pictures: List<Tile>,
    current: Int,
    onPick: (Int) -> Unit,
) {
    LazyRow(
        Modifier.fillMaxWidth().height(64.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        itemsIndexed(pictures, { _, tile -> tile.id }) { index, tile ->
            val isShown = index == current
            val name = (tile.content as TileContent.File).name
            Box(
                Modifier
                    .size(44.dp)
                    .then(if (isShown) Modifier.drawBehind { ring() } else Modifier)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button) { onPick(index) }
                    .semantics {
                        contentDescription = name
                        selected = isShown
                    }.alpha(if (isShown) 1f else .6f),
            ) { tile.picture?.let { SavedPicture(it, Modifier.fillMaxSize()) } }
        }
    }
}

/** Around the picture that is shown. It takes no room from the others. */
private fun DrawScope.ring() {
    val away = 3.dp.toPx()
    drawRoundRect(
        ZerosColors.fg1,
        Offset(-away, -away),
        Size(size.width + 2 * away, size.height + 2 * away),
        CornerRadius(11.dp.toPx()),
        Stroke(2.dp.toPx()),
    )
}

/** Two fingers or a double tap make it larger. In its own size, a pull down takes it away. */
@Composable
private fun LargePicture(
    file: TileContent.File,
    onPull: (Float) -> Unit,
    onPulled: (isFar: Boolean) -> Unit,
) {
    val zoom = remember(file.place) { Zoom() }
    val picture by produceState<ImageBitmap?>(null, file.place) {
        value = withContext(Dispatchers.IO) { large(File(file.place))?.asImageBitmap() }
    }
    val pull by rememberUpdatedState(onPull)
    val pulled by rememberUpdatedState(onPulled)
    Box(
        Modifier
            .fillMaxSize()
            .pointerInput(zoom) { detectTapGestures(onDoubleTap = { zoom.toggle(it, size) }) {} }
            .pointerInput(zoom) { pinches(zoom) }
            .pointerInput(zoom, zoom.isLarge) {
                if (zoom.isLarge) return@pointerInput
                var way = 0f
                detectVerticalDragGestures(
                    onDragStart = { way = 0f },
                    onDragEnd = { pulled(way > FAR.toPx()) },
                    onDragCancel = { pulled(false) },
                ) { change, by ->
                    way += by
                    change.consume()
                    pull(by)
                }
            }.padding(start = 16.dp, end = 16.dp, bottom = 8.dp),
        Alignment.Center,
    ) {
        picture?.let {
            Image(
                it,
                file.name,
                Modifier
                    .graphicsLayer {
                        scaleX = zoom.scale
                        scaleY = zoom.scale
                        translationX = zoom.place.x
                        translationY = zoom.place.y
                    }.clip(RoundedCornerShape(10.dp)),
                contentScale = ContentScale.Fit,
            )
        }
    }
}

@Stable
private class Zoom {
    var scale by mutableFloatStateOf(1f)
        private set
    var place by mutableStateOf(Offset.Zero)
        private set
    val isLarge get() = scale > 1f

    fun toggle(
        at: Offset,
        size: IntSize,
    ) {
        if (isLarge) return change(1f / scale, at, Offset.Zero, size)
        change(DOUBLE, at, Offset.Zero, size)
    }

    /** What lies below the fingers stays there. */
    fun change(
        by: Float,
        around: Offset,
        pan: Offset,
        size: IntSize,
    ) {
        val next = (scale * by).coerceIn(1f, MOST)
        val middle = Offset(size.width / 2f, size.height / 2f)
        val moved = (place - (around - middle)) * (next / scale) + (around - middle) + pan
        val room = Offset(size.width * (next - 1) / 2, size.height * (next - 1) / 2)
        scale = next
        place = Offset(moved.x.coerceIn(-room.x, room.x), moved.y.coerceIn(-room.y, room.y))
    }

    private companion object {
        const val DOUBLE = 2.5f
        const val MOST = 6f
    }
}

/** One finger moves a large picture. At its edge, or in its own size, the finger belongs to the pages around it. */
private suspend fun PointerInputScope.pinches(zoom: Zoom) {
    awaitEachGesture {
        awaitFirstDown(requireUnconsumed = false)
        do {
            val event = awaitPointerEvent()
            val fingers = event.changes.count { it.pressed }
            if (fingers > 1 || zoom.isLarge) {
                val before = zoom.place
                val pan = event.calculatePan()
                zoom.change(event.calculateZoom(), event.calculateCentroid(useCurrent = false), pan, size)
                val isAtEdge = fingers == 1 && zoom.place.x == before.x && abs(pan.x) > abs(pan.y)
                if (!isAtEdge) event.changes.forEach { it.consume() }
            }
        } while (event.changes.any { it.pressed })
    }
}

private val GROUND = Color(0xFF0B0B0B)
private val FAR = 96.dp
