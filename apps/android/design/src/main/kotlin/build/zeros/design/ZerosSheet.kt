package build.zeros.design

import android.content.res.Resources
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.BottomSheet
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.SheetState
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Text
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.BlurEffect
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.dismiss
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/**
 * Google's sheet from below in our colors, over the whole screen, with a long list: about half of the screen at first,
 * and up to the status bar once it is pulled up. The list runs below the title, which blurs it. The sheet is closed
 * without anything [shown]. It isn't a window of its own, so the screen takes what lies behind out of reach while it is
 * open.
 */
@Suppress(
    // The list belongs behind the call, as with a LazyColumn, though what takes its lines isn't composable itself.
    "ComposableLambdaParameterPosition",
)
@Composable
public fun <T : Any> ZerosSheet(
    shown: T?,
    title: Resources.(T) -> String,
    onClose: () -> Unit,
    list: LazyListState = rememberLazyListState(),
    /** How much of the screen it takes when it comes. */
    opensAt: Float = HALF,
    /** Each time this grows the sheet is pulled up, because what the person asked for needs the room. */
    raises: Int = 0,
    /** Stays at the end of the screen, such as the button that ends a choice. */
    foot: (@Composable (T) -> Unit)? = null,
    titleOverflow: TextOverflow = TextOverflow.Ellipsis,
    backLabel: String? = null,
    searching: Boolean = false,
    /** On both sides of the list. */
    side: Dp = 16.dp,
    content: LazyListScope.(T) -> Unit,
) {
    var footHeight by remember { mutableIntStateOf(0) }
    SheetLayer(
        shown = shown,
        title = title,
        onClose = onClose,
        canGrow = true,
        titleOverflow = titleOverflow,
        backLabel = backLabel,
        searching = searching,
        opensAt = opensAt,
        raises = raises,
        foot = foot?.let { { item -> Box(Modifier.onSizeChanged { footHeight = it.height }) { it(item) } } },
    ) { item ->
        val behind = rememberGraphicsLayer()
        val room = WindowInsets.navigationBars.union(WindowInsets.ime).asPaddingValues()
        // Without its button the title needs less room.
        val above = if (searching && backLabel == null) 5.dp else 14.dp
        val below = if (foot == null) 16.dp else with(LocalDensity.current) { footHeight.toDp() }
        LazyColumn(
            Modifier.fillMaxSize().drawWithContent {
                behind.record { this@drawWithContent.drawContent() }
                drawLayer(behind)
            },
            list,
            PaddingValues(side, TITLE + above, side, room.calculateBottomPadding() + below),
        ) { content(item) }
        TitleGlass(behind, list)
    }
}

/** The same, as high as its [content], which has to fit the screen. The keyboard lifts it. */
@Composable
public fun <T : Any> ZerosSmallSheet(
    shown: T?,
    title: Resources.(T) -> String,
    onClose: () -> Unit,
    content: @Composable ColumnScope.(T) -> Unit,
) {
    SheetLayer(shown, title, onClose, canGrow = false) { item ->
        Column(
            Modifier
                .fillMaxWidth()
                .padding(top = TITLE + 8.dp)
                .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime)),
        ) { content(item) }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun <T : Any> SheetLayer(
    shown: T?,
    title: Resources.(T) -> String,
    onClose: () -> Unit,
    canGrow: Boolean,
    opensAt: Float = HALF,
    raises: Int = 0,
    foot: (@Composable (T) -> Unit)? = null,
    titleOverflow: TextOverflow = TextOverflow.Ellipsis,
    backLabel: String? = null,
    searching: Boolean = false,
    content: @Composable (T) -> Unit,
) {
    val state = rememberBottomSheetState(SheetValue.Hidden, if (canGrow) GROWING else FIXED)
    // While the sheet closes, what it showed stays.
    var last by remember { mutableStateOf(shown) }
    if (shown != null) last = shown
    val isOpen = shown != null
    LaunchedEffect(isOpen) {
        if (isOpen) {
            snapshotFlow { state.hasExpandedState }.first { it }
            if (state.targetValue == SheetValue.Hidden) state.show()
        } else {
            state.hide()
            last = null
        }
    }
    var raised by rememberSaveable { mutableIntStateOf(0) }
    LaunchedEffect(raises) {
        if (isOpen && raises > raised) {
            raised = raises
            state.expand()
        }
    }
    val item = last ?: return
    val name = LocalResources.current.title(item)

    val shade by animateFloatAsState(if (isOpen && state.targetValue != SheetValue.Hidden) .5f else 0f)
    Box(
        Modifier
            .fillMaxSize()
            .drawBehind { drawRect(Color.Black, alpha = shade) }
            .pointerInput(onClose) { detectTapGestures { onClose() } },
    )
    BoxWithConstraints(Modifier.fillMaxSize(), Alignment.TopCenter) {
        val top = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
        val height = maxHeight - top - 8.dp
        BottomSheet(
            modifier =
                Modifier
                    // Google's sheet opens at half of the height it is given. A little more than the screen makes that
                    // the height of the design.
                    .layout { measurable, constraints ->
                        val given = (constraints.maxHeight * opensAt * 2).toInt()
                        val sheet = measurable.measure(constraints.copy(minHeight = 0, maxHeight = given))
                        layout(sheet.width, constraints.maxHeight) { sheet.place(0, constraints.maxHeight - given) }
                    }.semantics { paneTitle = name },
            state = state,
            onDismissRequest = onClose,
            gesturesEnabled = isOpen,
            dragHandle = null,
            contentWindowInsets = { WindowInsets() },
            shape = SHAPE,
            containerColor = ZerosColors.bg3,
            contentColor = ZerosColors.fg1,
        ) {
            Box((if (canGrow) Modifier.height(height) else Modifier.heightIn(max = height)).topEdge()) {
                content(item)
                SheetTitle(name, state, onClose, titleOverflow, backLabel, searching)
            }
        }
        if (foot != null) {
            Box(
                Modifier
                    .align(Alignment.BottomCenter)
                    .widthIn(max = BottomSheetDefaults.SheetMaxWidth)
                    .graphicsLayer {
                        // It comes and goes with the sheet, and stays while that is pulled up.
                        val half = this@BoxWithConstraints.maxHeight.toPx() * opensAt
                        translationY = maxOf(state.offset(half) - half, 0f)
                    }.background(ZerosColors.bg3)
                    .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime)),
            ) { foot(item) }
        }
    }
}

/** Not known before the sheet has its size. */
@OptIn(ExperimentalMaterial3Api::class)
private fun SheetState.offset(unknown: Float): Float =
    try {
        requireOffset()
    } catch (_: IllegalStateException) {
        unknown
    }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SheetTitle(
    title: String,
    state: SheetState,
    onClose: () -> Unit,
    overflow: TextOverflow,
    backLabel: String?,
    searching: Boolean,
) {
    Column {
        Handle(state)
        if (searching && backLabel == null) {
            Box(Modifier.fillMaxWidth().height(50.dp).padding(horizontal = 16.dp), Alignment.CenterStart) {
                Text(
                    title,
                    Modifier.semantics {
                        heading()
                        dismiss {
                            onClose()
                            true
                        }
                    },
                    overflow = overflow,
                    maxLines = 1,
                    style = ZerosType.sheetTitle,
                )
            }
            return@Column
        }
        TitleRow(
            Modifier.fillMaxWidth().height(44.dp).padding(horizontal = 12.dp),
            { CloseButton(onClose, backLabel) },
        ) {
            Text(
                title,
                Modifier.semantics { heading() },
                overflow = overflow,
                maxLines = 1,
                style = ZerosType.sheetTitle,
            )
        }
    }
}

/** The title stands in the middle of the sheet, or begins next to the button when it is too long for that. */
@Composable
private fun TitleRow(
    modifier: Modifier,
    button: @Composable () -> Unit,
    title: @Composable () -> Unit,
) {
    Layout(listOf(button, title), modifier) { (buttons, titles), constraints ->
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val start = buttons.single().measure(loose)
        val side = start.width + 12.dp.roundToPx()
        val text = titles.single().measure(loose.copy(maxWidth = maxOf(constraints.maxWidth - side, 0)))
        // A long one begins beside the button, and only a short one stands in the middle.
        val isLong = text.width > constraints.maxWidth * .55f
        val middle = if (isLong) 0 else (constraints.maxWidth - text.width) / 2
        layout(constraints.maxWidth, constraints.maxHeight) {
            start.placeRelative(0, (constraints.maxHeight - start.height) / 2)
            text.placeRelative(maxOf(side, middle), (constraints.maxHeight - text.height) / 2)
        }
    }
}

@Composable
private fun CloseButton(
    onClose: () -> Unit,
    backLabel: String?,
) {
    val label = backLabel ?: stringResource(R.string.design_close)
    val icon = if (backLabel == null) R.drawable.ic_clear else R.drawable.ic_back
    Box(
        Modifier
            .size(40.dp)
            .clip(CircleShape)
            .background(ZerosColors.border2)
            .clickable(role = Role.Button, onClick = onClose)
            .semantics { contentDescription = label },
        Alignment.Center,
    ) { Icon(painterResource(icon), null, Modifier.size(19.dp), ZerosColors.fg1) }
}

/** Shows that the sheet moves, and moves it for those who can't pull. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Handle(state: SheetState) {
    val scope = rememberCoroutineScope()
    val canGrow = state.hasPartiallyExpandedState
    val more = stringResource(R.string.design_show_more)
    val less = stringResource(R.string.design_show_less)
    Box(
        Modifier
            .fillMaxWidth()
            .height(20.dp)
            .then(
                if (canGrow) {
                    Modifier.semantics {
                        if (state.currentValue == SheetValue.Expanded) {
                            contentDescription = less
                            collapse {
                                scope.launch { state.partialExpand() }
                                true
                            }
                        } else {
                            contentDescription = more
                            expand {
                                scope.launch { state.expand() }
                                true
                            }
                        }
                    }
                } else {
                    Modifier
                },
            ),
        Alignment.Center,
    ) { Box(Modifier.size(32.dp, 4.dp).background(ZerosColors.border4, CircleShape)) }
}

/** What scrolls below the title is blurred there, and the blur ends softly. */
@Composable
private fun TitleGlass(
    behind: GraphicsLayer,
    list: LazyListState,
) {
    Box(
        Modifier
            .fillMaxWidth()
            .height(GLASS)
            .graphicsLayer {
                compositingStrategy = CompositingStrategy.Offscreen
                val isFirst = list.firstVisibleItemIndex == 0
                alpha = if (isFirst) (list.firstVisibleItemScrollOffset / 16.dp.toPx()).coerceAtMost(1f) else 1f
            }.drawWithContent {
                drawContent()
                val end = Brush.verticalGradient(SOLID to Color.Black, 1f to Color.Transparent)
                drawRect(end, blendMode = BlendMode.DstIn)
            },
    ) {
        Box(
            Modifier
                .fillMaxSize()
                .graphicsLayer {
                    val radius = 15.dp.toPx()
                    renderEffect = BlurEffect(radius, radius)
                    clip = true
                }.drawBehind {
                    drawRect(ZerosColors.bg3)
                    drawLayer(behind)
                },
        )
        Box(Modifier.fillMaxSize().background(ZerosColors.bg3.copy(alpha = .72f)))
    }
}

/** A thin line where the sheet begins, because the dark below it is almost as dark. */
private fun Modifier.topEdge(): Modifier =
    drawWithContent {
        drawContent()
        val line = 1.dp.toPx()
        val corner = CORNER.toPx()
        clipRect(bottom = corner) {
            drawRoundRect(
                color = ZerosColors.border2,
                topLeft = Offset(line / 2, line / 2),
                size = Size(size.width - line, corner * 2 + line),
                cornerRadius = CornerRadius(corner),
                style = Stroke(line),
            )
        }
    }

@OptIn(ExperimentalMaterial3Api::class)
private val GROWING = setOf(SheetValue.Hidden, SheetValue.PartiallyExpanded, SheetValue.Expanded)

@OptIn(ExperimentalMaterial3Api::class)
private val FIXED = setOf(SheetValue.Hidden, SheetValue.Expanded)

private val CORNER = 28.dp
private val SHAPE = RoundedCornerShape(topStart = CORNER, topEnd = CORNER)

/** The handle and the row below it. */
private val TITLE = 64.dp
private val GLASS = 96.dp

/** Where the blur begins to end. */
private const val SOLID = .62f
private const val HALF = 474f / 892
