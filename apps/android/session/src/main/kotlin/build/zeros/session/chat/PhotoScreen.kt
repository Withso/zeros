package build.zeros.session.chat

import androidx.compose.animation.core.animate
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.boundsInParent
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import build.zeros.core.markdown.Block
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosType
import build.zeros.session.R
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/** Pictures on the whole screen, one at a time. */
@Composable
public fun PhotoScreen(
    photos: List<Block.Picture>,
    first: Int,
    pictures: Pictures,
    onSave: (Block.Picture) -> Unit,
    onShare: (Block.Picture) -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    /** Another one came to the middle. */
    onShown: (Block.Picture) -> Unit = {},
) {
    val pager = rememberPagerState(first) { photos.size }
    val shown by rememberUpdatedState(onShown)
    LaunchedEffect(pager, photos) { snapshotFlow { pager.currentPage }.collect { shown(photos[it]) } }
    var isMenuOpen by rememberSaveable { mutableStateOf(false) }
    var isLarger by remember { mutableStateOf(false) }
    val fall = remember { Fall() }
    val ground =
        Modifier.drawBehind { drawRect(Color.Black, alpha = 1f - (fall.distance / size.height).coerceAtMost(1f)) }
    Box(modifier.fillMaxSize().then(ground)) {
        Box(if (isMenuOpen) Modifier.clearAndSetSemantics {} else Modifier) {
            HorizontalPager(pager, Modifier.fillMaxSize(), key = { it }, userScrollEnabled = !isLarger) { page ->
                Photo(
                    photo = photos[page],
                    pictures = pictures,
                    isShown = page == pager.settledPage,
                    onLarger = { isLarger = it },
                    fall = fall,
                    onClose = onClose,
                )
            }
            PhotoBar(
                place =
                    if (photos.size > 1) {
                        stringResource(R.string.chat_number_of, pager.currentPage + 1, photos.size)
                    } else {
                        ""
                    },
                onClose = onClose,
                onMenu = { isMenuOpen = true },
                modifier = Modifier.graphicsLayer { alpha = 1f - (fall.distance / size.height).coerceAtMost(1f) },
            )
        }
        val more = stringResource(R.string.session_more)
        ZerosMenu(Unit.takeIf { isMenuOpen }, name = { more }, onPage = { isMenuOpen = it != null }) {
            val photo = photos[pager.currentPage]
            ZerosMenuItem(
                stringResource(R.string.chat_text_save),
                onClick = {
                    isMenuOpen = false
                    onSave(photo)
                },
                icon = R.drawable.ic_chat_save,
            )
            ZerosMenuItem(
                stringResource(R.string.chat_share),
                onClick = {
                    isMenuOpen = false
                    onShare(photo)
                },
                icon = R.drawable.ic_chat_share,
            )
        }
    }
}

@Composable
private fun PhotoBar(
    place: String,
    onClose: () -> Unit,
    onMenu: () -> Unit,
    modifier: Modifier,
) {
    Row(
        modifier
            // A photo that was made larger goes on below the bar.
            .background(Color.Black.copy(alpha = .6f))
            .statusBarsPadding()
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .padding(horizontal = 4.dp),
        Arrangement.Start,
        Alignment.CenterVertically,
    ) {
        ZerosIconButton(R.drawable.ic_chat_failed, stringResource(R.string.chat_text_close), onClose)
        Text(place, Modifier.weight(1f), ZerosColors.fg2, textAlign = TextAlign.Center, style = ZerosType.text)
        ZerosIconButton(R.drawable.ic_chat_more, stringResource(R.string.session_more), onMenu)
    }
}

/** One picture. Two fingers or a double tap make it larger, one finger then moves it, and else pulls it down. */
@Composable
private fun Photo(
    photo: Block.Picture,
    pictures: Pictures,
    /** A photo that is not on the screen goes back to its own size. */
    isShown: Boolean,
    onLarger: (Boolean) -> Unit,
    fall: Fall,
    onClose: () -> Unit,
) {
    val drawn by rememberDrawn(photo.address, LONGEST_SIDE, pictures)
    val image = (drawn as? Drawn.Ready)?.image
    val view = remember(image) { PhotoView(image) }
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    LaunchedEffect(isShown, view) { if (!isShown) view.reset() }
    LaunchedEffect(isShown, view.isLarger) { if (isShown) onLarger(view.isLarger) }
    Box(
        Modifier
            .fillMaxSize()
            .onSizeChanged { fall.height = it.height.toFloat() }
            .draggable(
                rememberDraggableState(fall::move),
                Orientation.Vertical,
                enabled = !view.isLarger,
                onDragStopped = { speed -> if (fall.end(speed, density)) onClose() },
            ).then(if (image == null) Modifier else Modifier.enlarges(view, scope)),
    ) {
        Box(
            Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(vertical = 56.dp)
                .onPlaced { view.room = it.boundsInParent() },
            Alignment.Center,
        ) {
            when {
                image != null -> {
                    Image(
                        image,
                        photo.name(),
                        Modifier.fillMaxSize().graphicsLayer {
                            scaleX = view.zoom
                            scaleY = view.zoom
                            translationX = view.place.x
                            translationY = view.place.y + fall.distance
                        },
                        contentScale = ContentScale.Fit,
                    )
                }

                drawn == Drawn.Loading -> {
                    ZerosLoader()
                }

                else -> {
                    Text(
                        stringResource(R.string.chat_text_no_picture),
                        Modifier.padding(horizontal = 40.dp),
                        ZerosColors.fg2,
                        textAlign = TextAlign.Center,
                        style = ZerosType.body,
                    )
                }
            }
        }
    }
}

private fun Modifier.enlarges(
    view: PhotoView,
    scope: CoroutineScope,
): Modifier =
    pointerInput(view) { detectTwoFingers(view::enlarge) }
        .pointerInput(view) { detectTapGestures(onDoubleTap = { scope.launch { view.toggle(it) } }) }
        .pointerInput(view, view.isLarger) {
            // Before that one finger pulls the photo down or to the side.
            if (view.isLarger) {
                detectDragGestures { change, move ->
                    change.consume()
                    view.enlarge(Offset.Zero, 1f, move)
                }
            }
        }

/** How large a photo is, and how far it lies from the middle of its [room]. */
@Stable
private class PhotoView(
    private val image: ImageBitmap?,
) {
    var room: Rect = Rect.Zero

    var zoom by mutableFloatStateOf(1f)
        private set

    var place by mutableStateOf(Offset.Zero)
        private set

    val isLarger: Boolean by derivedStateOf { zoom > 1f }

    /** What lies at [middle] stays there. */
    fun enlarge(
        middle: Offset,
        by: Float,
        move: Offset,
    ) = zoomTo((zoom * by).coerceIn(1f, LARGEST), middle, move)

    private fun zoomTo(
        next: Float,
        middle: Offset,
        move: Offset = Offset.Zero,
    ) {
        val around = middle - room.center
        val moved = (place - around) * (next / zoom) + around + move
        zoom = next
        place = moved.within(next)
    }

    suspend fun toggle(at: Offset) {
        val goal = if (isLarger) 1f else DOUBLE_TAP
        animate(zoom, goal) { value, _ -> zoomTo(value, at) }
    }

    fun reset() {
        zoom = 1f
        place = Offset.Zero
    }

    /** The edges of the photo never come into the room while there is more of it. */
    private fun Offset.within(zoom: Float): Offset {
        if (image == null) return Offset.Zero
        val fit = minOf(room.width / image.width, room.height / image.height) * zoom
        val far = maxOf(0f, (image.width * fit - room.width) / 2)
        val deep = maxOf(0f, (image.height * fit - room.height) / 2)
        return Offset(x.coerceIn(-far, far), y.coerceIn(-deep, deep))
    }

    private companion object {
        const val LARGEST = 6f
        const val DOUBLE_TAP = 2.5f
    }
}

/** A photo that a finger pulls down to close it. */
@Stable
private class Fall {
    var height = 0f

    var distance by mutableFloatStateOf(0f)
        private set

    fun move(by: Float) {
        distance = (distance + by).coerceAtLeast(0f)
    }

    /** True when the photo is gone, and not back in its place. */
    suspend fun end(
        speed: Float,
        density: Density,
    ): Boolean {
        val isFar = with(density) { distance > 120.dp.toPx() || (distance > 0f && speed > 800.dp.toPx()) }
        animate(distance, if (isFar) height else 0f, speed) { value, _ -> distance = value.coerceAtLeast(0f) }
        return isFar
    }
}

/** Sharp enough to be made larger, and small enough for the memory of any phone. */
private const val LONGEST_SIDE = 3_072
