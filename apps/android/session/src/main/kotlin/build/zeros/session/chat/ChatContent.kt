package build.zeros.session.chat

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.contextmenu.builder.item
import androidx.compose.foundation.text.contextmenu.modifier.appendTextContextMenuComponents
import androidx.compose.foundation.text.selection.LocalTextSelectionColors
import androidx.compose.foundation.text.selection.SelectionState
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import build.zeros.core.changes.TurnChanges
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Group
import build.zeros.core.turns.Helpers
import build.zeros.core.turns.Said
import build.zeros.core.turns.TurnEnd
import build.zeros.core.turns.Working
import build.zeros.core.turns.plain
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosQuiet
import build.zeros.design.ZerosType
import build.zeros.session.LocalUnderControls
import build.zeros.session.R
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

@Immutable
public sealed interface ChatContentState {
    /** Nothing is saved, and the first page is on its way. */
    public data object Loading : ChatContentState

    public data class Nothing(
        val why: Why,
        val isTrying: Boolean = false,
    ) : ChatContentState {
        public enum class Why { NotLoaded, Offline, Gone }
    }

    /** A new chat. */
    public data object Empty : ChatContentState

    public data class Messages(
        val chat: ShownChat,
        val hasOlder: Boolean = false,
        /** The id of the first message that is here. It may not show, so older ones can come without a new line. */
        val oldest: String? = null,
        /** They couldn't be loaded, and a line below the title says so. */
        val isMissingOlder: Boolean = false,
        val isLoadingOlder: Boolean = false,
        /** The page is a saved one, and the app looks for news. */
        val isGettingNews: Boolean = false,
        /** The id of the message that is in the field again. It and all after it are pale. */
        val changing: String? = null,
        /** A chat can begin beside this one. */
        val canBranch: Boolean = false,
        /** The person may send one of their messages again in other words. */
        val canChange: Boolean = false,
    ) : ChatContentState
}

/**
 * The messages of a chat. It knows where the person reads, so another chat needs another one: put it into a `key` with
 * the id of the chat. The menu of a message is a [ChatMenu] with the same [held].
 */
@Composable
public fun ChatContent(
    state: ChatContentState,
    actions: ChatActions,
    held: HeldMessage,
    /** What a person sent with a message. */
    pictures: Pictures,
    /** Draws an answer. The second is set while the person selects words, and then goes into a `SelectionContainer`. */
    answer: @Composable (Said, SelectionState?) -> Unit,
    helpers: @Composable (Helpers) -> Unit,
    modifier: Modifier = Modifier,
    changes: @Composable (String) -> TurnChanges? = { null },
    /** The message that the person wants to see. */
    goal: Goal? = null,
    /** Above the first line and below the last one. The sides belong to the lines. */
    padding: PaddingValues = PaddingValues(top = 4.dp, bottom = 12.dp),
    /** What stands above this on the screen, for the height of a single line. */
    above: Dp = 0.dp,
    clock: () -> Long = System::currentTimeMillis,
) {
    Box(modifier.fillMaxSize()) {
        if (state is ChatContentState.Messages) {
            val parts =
                remember(pictures, answer, helpers, changes, state.canChange, clock) {
                    ChatParts(pictures, answer, helpers, changes, state.canChange, clock)
                }
            Messages(state, actions, held, parts, padding, goal)
        } else {
            NoMessages(state, actions, above)
        }
    }
}

/** How the things look that others draw. */
@Immutable
private class ChatParts(
    val pictures: Pictures,
    val answer: @Composable (Said, SelectionState?) -> Unit,
    val helpers: @Composable (Helpers) -> Unit,
    val changes: @Composable (String) -> TurnChanges?,
    val canChange: Boolean,
    val clock: () -> Long,
)

@Composable
private fun NoMessages(
    state: ChatContentState,
    actions: ChatActions,
    above: Dp,
) {
    when (state) {
        ChatContentState.Empty -> {
            Box(Modifier.fillMaxSize(), Alignment.Center) {
                Text(stringResource(R.string.chat_empty), color = ZerosColors.fg2, style = ZerosType.body)
            }
        }

        is ChatContentState.Nothing -> {
            val isGone = state.why == ChatContentState.Nothing.Why.Gone
            ZerosQuiet(
                text = stringResource(state.why.words),
                action = stringResource(if (isGone) R.string.chat_to_home else R.string.chat_try_again),
                busy = state.isTrying,
                above = above,
                onAction = if (isGone) actions::goHome else actions::tryAgain,
            )
        }

        else -> {
            ChatSkeleton()
        }
    }
}

private val ChatContentState.Nothing.Why.words: Int
    get() =
        when (this) {
            ChatContentState.Nothing.Why.NotLoaded -> R.string.chat_missed
            ChatContentState.Nothing.Why.Offline -> R.string.chat_offline
            ChatContentState.Nothing.Why.Gone -> R.string.chat_gone
        }

@Composable
private fun BoxScope.Messages(
    state: ChatContentState.Messages,
    actions: ChatActions,
    held: HeldMessage,
    parts: ChatParts,
    padding: PaddingValues,
    goal: Goal?,
) {
    val chat = state.chat
    val place = rememberReadingPlace(chat)
    val start = place.start(chat)
    if (actions is OpenedChat) {
        val work = chat.lines.lastOrNull()?.takeIf { it.item is Working }
        val above = with(LocalDensity.current) { gap(work?.gap ?: Gap.None).roundToPx() }
        DisposableEffect(actions, place) {
            actions.reading = place
            onDispose {
                actions.showsWork = false
                actions.reading = null
            }
        }
        LaunchedEffect(actions, place, work?.key, above) {
            snapshotFlow {
                val layout = place.list.layoutInfo
                work != null &&
                    layout.visibleItemsInfo.any {
                        val center = it.offset + (above + it.size) / 2
                        it.key == work.key && center >= layout.viewportStartOffset &&
                            center < layout.viewportEndOffset - layout.afterContentPadding
                    }
            }.collect { actions.showsWork = it }
        }
    }
    // Before the new lines are measured, so nothing is ever drawn at the wrong place.
    DisposableEffect(place, chat, start) {
        place.show(chat, start)
        onDispose {}
    }
    LoadOlder(place, state, start, actions::loadOlder)
    GoTo(goal, place, state, actions::loadOlder)
    // There is no screen behind a selection that a swipe could show.
    BackHandler(held.selecting != null) { held.stopSelecting() }

    val bottom = remember { mutableFloatStateOf(Float.POSITIVE_INFINITY) }
    val below = with(LocalDensity.current) { maxOf(padding.calculateBottomPadding(), place.quotePadding.toDp()) }
    val covered = with(LocalDensity.current) { below.toPx() }
    val news = animateFloatAsState(if (state.isGettingNews) 1f else 0f, tween(MOVE))
    val hasLoader by remember(news) { derivedStateOf { news.value > 0f } }
    Layout(
        content = {
            LoaderRow(R.string.chat_busy, hasLoader, Modifier.graphicsLayer { alpha = news.value })
            CompositionLocalProvider(
                LocalTextSelectionColors provides ChatSelection,
                LocalChatBottom provides (bottom.floatValue - covered),
            ) {
                LazyColumn(
                    modifier =
                        Modifier
                            .fillMaxSize()
                            .onGloballyPositioned { bottom.floatValue = it.positionInRoot().y + it.size.height }
                            .endsSelection(held, place.list)
                            .messageGround(held, chat, place.list)
                            .lights(goal, chat, place.list)
                            .fadesAtTop(place, chat),
                    state = place.list,
                    contentPadding =
                        PaddingValues(
                            top = padding.calculateTopPadding(),
                            bottom = below,
                        ),
                ) { lines(state, start, place, actions, held, parts) }
            }
        },
        measurePolicy = { (loader, list), constraints ->
            val row = loader.measure(constraints.copy(minHeight = 0))
            val above = (row.height * news.value).roundToInt()
            val size = IntSize(constraints.maxWidth, maxOf(0, constraints.maxHeight - above))
            place.resize(
                IntSize(size.width, (size.height - below.roundToPx()).coerceAtLeast(0)),
                above + padding.calculateTopPadding().roundToPx(),
            )
            val messages = list.measure(Constraints.fixed(size.width, size.height))
            layout(constraints.maxWidth, constraints.maxHeight) {
                messages.place(0, above)
                row.place(0, above - row.height)
            }
        },
    )
    if (!LocalUnderControls.current && place.isAway) {
        Box(Modifier.align(Alignment.BottomEnd).padding(end = 12.dp, bottom = 4.dp)) { ToEnd(place) }
    }
}

private val LocalChatBottom = compositionLocalOf { Float.POSITIVE_INFINITY }

/** A message can still be visible after a button or attachment in it has scrolled under the field. */
@Composable
internal fun ChatAction(content: @Composable () -> Unit) {
    val edge = rememberUpdatedState(LocalChatBottom.current)
    val top = remember { mutableFloatStateOf(Float.NEGATIVE_INFINITY) }
    val hidden by remember { derivedStateOf { top.floatValue >= edge.value } }
    Box(
        Modifier
            .onGloballyPositioned { top.floatValue = it.positionInRoot().y }
            .then(if (hidden) Modifier.clearAndSetSemantics {} else Modifier),
    ) { content() }
}

private fun LazyListScope.lines(
    state: ChatContentState.Messages,
    start: Int,
    place: ReadingPlace,
    actions: ChatActions,
    held: HeldMessage,
    parts: ChatParts,
) {
    val chat = state.chat
    item(key = 0, contentType = 0) {
        val began = chat.page.startedAt
        val row = Modifier.padding(bottom = gap(Gap.Normal))
        when {
            start == 0 && state.isMissingOlder -> {}

            start > 0 || state.hasOlder -> {
                LoaderRow(R.string.chat_loading_older, state.isLoadingOlder, row)
            }

            began != null -> {
                StartedLine(began, parts.clock, row)
            }
        }
    }
    val pale =
        state.changing?.let { id ->
            val first = chat.page.items.firstOrNull() as? Asked
            if (first?.original?.id == id) 0 else chat.place(id)
        } ?: -1
    items(
        count = chat.size - start,
        key = { chat.lines[start + it].key },
        contentType = { chat.lines[start + it].kind },
    ) { index ->
        val line = chat.lines[start + index]
        val appear = remember { Animatable(if (place.isFresh(line.key)) 0f else 1f) }
        LaunchedEffect(appear) { appear.animateTo(1f, tween(APPEAR)) }
        val strength by animateFloatAsState(if (pale in 0..start + index) PALE else 1f, tween(MOVE))
        val top = with(LocalDensity.current) { gap(line.gap).roundToPx() }
        val hidden by remember(place, line.key, top) {
            derivedStateOf {
                val layout = place.list.layoutInfo
                val item = layout.visibleItemsInfo.firstOrNull { it.key == line.key }
                item != null && item.offset + top >= layout.viewportEndOffset - layout.afterContentPadding
            }
        }
        Box(
            Modifier
                .then(if (hidden) Modifier.clearAndSetSemantics {} else Modifier)
                .padding(top = gap(line.gap))
                .graphicsLayer { alpha = appear.value * strength },
        ) {
            val note = LocalOpeningNote.current
            if (note != null && actions is OpenedChat && actions.id == note.chatId &&
                !state.hasOlder && !state.isMissingOlder && line.item is Asked &&
                line.item === chat.page.items.firstOrNull { it is Asked }
            ) {
                Column {
                    Line(line, place, actions, held, parts)
                    note.content()
                }
            } else {
                Line(line, place, actions, held, parts)
            }
        }
    }
}

@Composable
private fun Line(
    line: ShownLine,
    place: ReadingPlace,
    actions: ChatActions,
    held: HeldMessage,
    parts: ChatParts,
) {
    when (val item = line.item) {
        is Asked -> {
            val selection = selectionOf(line.key, held)
            AskedMessage(
                asked = item,
                isHeld = held.menu?.key == line.key,
                selection = selection,
                onFold = { isFolded ->
                    held.stopSelecting()
                    if (isFolded) place.showTop(line.key) else place.stay()
                },
                pictures = parts.pictures,
                onOpen = { actions.open(item, it) },
                onWeb = actions::openWeb,
                onShare = actions::share,
                onMenu =
                    { finger: Offset, bubble: LayoutCoordinates ->
                        val edge = bubble.boundsInRoot()
                        held.open(OpenMenu(line.key, item, item.plain, null, finger, edge.right))
                    }.takeIf { item.hasMenu(parts.canChange) },
                modifier = Modifier.padding(horizontal = 16.dp),
            )
        }

        is Said -> {
            val selection = selectionOf(line.key, held)
            val menu =
                when {
                    selection != null -> {
                        Modifier.sharesSelection(
                            selection,
                            actions::share,
                            onQuote =
                                if (parts.canChange) {
                                    { words ->
                                        place.stayForQuote()
                                        held.stopSelecting()
                                        actions.quote(item.id, words)
                                    }
                                } else {
                                    null
                                },
                        )
                    }

                    // There is nothing to copy yet.
                    item.text.isBlank() -> {
                        Modifier
                    }

                    else -> {
                        Modifier.opensMenu { finger, _ ->
                            held.open(OpenMenu(line.key, item, item.text, place.turn(line.key), finger, null))
                        }
                    }
                }
            Box(Modifier.fillMaxWidth().then(menu).padding(horizontal = 16.dp)) {
                CompositionLocalProvider(LocalCutLists provides line.part?.cutLists.orEmpty()) {
                    parts.answer(line.part?.said ?: item, selection)
                }
            }
        }

        is TurnEnd -> {
            TurnFooter(item.answer, { actions.share(item.answer) })
        }

        is Working -> {
            WorkLine(item, parts.clock, actions::openGroup, showMark = (actions as? OpenedChat)?.showsWork != false)
        }

        is Group -> {
            val turn = item.changedTurn?.let { parts.changes(it) }
            if (turn != null || item.steps.isNotEmpty() || item.counts.isNotEmpty()) {
                WorkLine(item, parts.clock, actions::openGroup, files = turn?.files)
            }
        }

        else -> {
            WorkItem(item, actions, parts.clock, line.notes, parts.helpers)
        }
    }
}

/** Of a long answer only the part that was held can be selected. A selection can't go from one line to the next. */
@Composable
private fun selectionOf(
    key: String,
    held: HeldMessage,
): SelectionState? = if (held.selecting == key) rememberSelection(held::stopSelecting) else null

/** The phone's bar over selected words offers only Copy by itself. */
@Composable
internal fun Modifier.sharesSelection(
    selection: SelectionState,
    onShare: (String) -> Unit,
    onQuote: ((String) -> Unit)? = null,
): Modifier {
    val share = stringResource(R.string.chat_share)
    val add = stringResource(R.string.chat_add_to_chat)

    fun selected() = selection.selectedTexts.joinToString("\n") { it.text }.asWritten()
    return appendTextContextMenuComponents {
        if (onQuote != null) {
            item(QuotedWords, add) {
                val words = selected()
                close()
                if (words.isNotBlank()) onQuote(words)
            }
        }
        item(SharedWords, share) {
            onShare(selected())
            close()
        }
    }
}

private data object QuotedWords

private data object SharedWords

/** A tap beside the message whose words are being selected ends that, and does nothing else. */
private fun Modifier.endsSelection(
    held: HeldMessage,
    list: LazyListState,
): Modifier =
    pointerInput(held, list) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            val key = held.selecting ?: return@awaitEachGesture
            val line = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == key }
            val y = down.position.y + list.layoutInfo.viewportStartOffset
            if (line != null && y >= line.offset && y < line.offset + line.size) return@awaitEachGesture
            val up = waitForUpOrCancellation(PointerEventPass.Initial) ?: return@awaitEachGesture
            up.consume()
            held.stopSelecting()
        }
    }

/** A soft ground behind the answer whose menu is open, and behind the line of work that led to it. */
@Composable
private fun Modifier.messageGround(
    held: HeldMessage,
    chat: ShownChat,
    list: LazyListState,
): Modifier {
    val menu = held.menu?.takeIf { it.item is Said }
    val strength by animateFloatAsState(if (menu == null) 0f else 1f, tween(MOVE))
    // While it goes, it stays where it was.
    val shown = remember { LastKey() }
    if (menu != null) shown.key = menu.key
    val space = gap(Gap.Normal)
    return drawWithContent {
        val place = chat.place(shown.key)
        if (strength > 0f && place >= 0) {
            val message = chat.message(place)
            val before = message.first - 1
            val work = if (chat.lines.getOrNull(before)?.item is Group) list.seen(chat, before..before) else null
            val seen = list.seen(chat, message)
            if (seen != null) {
                val isAtStart = chat.lines[if (work == null) message.first else before].gap == Gap.None
                val top = (work ?: seen).start + (if (isAtStart) 0f else space.toPx()) - 8.dp.toPx()
                drawGround(top, seen.endInclusive + 4.dp.toPx(), strength)
            }
        }
        drawContent()
    }
}

/** From where to where these lines of the chat are seen. What goes on beyond an edge of the list ends far outside. */
private fun LazyListState.seen(
    chat: ShownChat,
    lines: IntRange,
): ClosedFloatingPointRange<Float>? {
    val all = layoutInfo
    val seen = all.visibleItemsInfo.filter { chat.place(it.key as? String) in lines }
    if (seen.isEmpty()) return null
    val first = seen.first()
    val last = seen.last()
    val isCut = chat.place(first.key as? String) > lines.first
    val goesOn = chat.place(last.key as? String) < lines.last
    val top = if (isCut) -FAR else first.offset - all.viewportStartOffset.toFloat()
    val bottom = if (goesOn) FAR else last.offset + last.size - all.viewportStartOffset.toFloat()
    return top..bottom
}

/** It stays inside the list, but for the little that stands out around the first line and the last one. */
private fun DrawScope.drawGround(
    top: Float,
    bottom: Float,
    alpha: Float,
) {
    val side = 6.dp.toPx()
    val most = 8.dp.toPx()
    clipRect(
        top = if (top < -most) 0f else top,
        bottom = if (bottom > size.height + most) size.height else bottom,
    ) {
        drawRoundRect(
            color = ZerosColors.bg3,
            topLeft = Offset(side, top),
            size = Size(size.width - 2 * side, bottom - top),
            cornerRadius = CornerRadius(16.dp.toPx()),
            alpha = alpha,
        )
    }
}

/** A short light behind the message that the person wanted to see. */
@Composable
private fun Modifier.lights(
    goal: Goal?,
    chat: ShownChat,
    list: LazyListState,
): Modifier {
    val key = goal?.line
    val strength = remember { Animatable(0f) }
    LaunchedEffect(goal, key) {
        if (key == null || goal.wasLit) return@LaunchedEffect
        goal.wasLit = true
        strength.snapTo(1f)
        strength.animateTo(0f, tween(LIGHT, delayMillis = LIGHT))
    }
    return drawBehind {
        val place = chat.place(key)
        if (strength.value == 0f || place < 0) return@drawBehind
        val seen = list.seen(chat, chat.message(place)) ?: return@drawBehind
        drawGround(seen.start, seen.endInclusive + 8.dp.toPx(), strength.value)
    }
}

private class LastKey {
    var key: String? = null
}

/** The upper edge is soft at the end of the chat, and further up where it cuts through a message. */
@Composable
private fun Modifier.fadesAtTop(
    place: ReadingPlace,
    chat: ShownChat,
): Modifier {
    val space = gap(Gap.Normal)
    val atEnd by animateFloatAsState(if (place.isFollowing) 1f else 0f, tween(MOVE))
    return drawWithContent {
        drawContent()
        val lines = place.list.layoutInfo
        val first = lines.visibleItemsInfo.firstOrNull { it.offset + it.size > lines.viewportStartOffset }
        if (first == null) return@drawWithContent
        val height = FADE.toPx()
        val above = lines.viewportStartOffset.toFloat() - first.offset
        val below = first.size - above
        // Between two parts of an answer it cuts through that answer.
        val line = chat.place(first.key as? String)
        val hasAbove = if (chat.goesOn(line - 1)) height else above - space.toPx()
        val hasBelow = if (chat.goesOn(line)) height else below
        val cut = minOf(hasAbove, hasBelow) / height
        val hidden = if (first.index == 0) above / height else 1f
        val strength = maxOf(cut, minOf(atEnd, hidden)).coerceIn(0f, 1f)
        if (strength > 0f) {
            val ground = Brush.verticalGradient(listOf(ZerosColors.bg1, Color.Transparent), endY = height)
            drawRect(ground, size = Size(size.width, height), alpha = strength)
        }
    }
}

/** The app looks for something. It has no words. */
@Composable
private fun LoaderRow(
    label: Int,
    isShown: Boolean,
    modifier: Modifier = Modifier,
) {
    val words = stringResource(label)
    Box(modifier.fillMaxWidth().height(40.dp), Alignment.Center) {
        AnimatedVisibility(isShown, enter = fadeIn(FADES), exit = fadeOut(FADES)) {
            ZerosLoader(Modifier.semantics { contentDescription = words })
        }
    }
}

/** Leads to the newest message, for somebody who reads further up. It says when something new came. */
@Composable
internal fun ToEnd(place: ReadingPlace) {
    val scope = rememberCoroutineScope()
    val label = stringResource(if (place.hasNews) R.string.chat_new_activity else R.string.chat_to_end)
    Box(
        Modifier
            .size(48.dp)
            .clickable(
                null,
                ripple(bounded = false, radius = 20.dp),
                role = Role.Button,
            ) { scope.launch { place.goToEnd() } }
            .semantics {
                contentDescription = label
                liveRegion = LiveRegionMode.Polite
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(Modifier.floats().size(40.dp), Alignment.Center) {
            Icon(painterResource(R.drawable.ic_chat_to_end), null, Modifier.size(19.dp), ZerosColors.fg1)
        }
        if (place.hasNews) {
            Box(
                Modifier
                    .align(Alignment.TopEnd)
                    .padding(5.dp)
                    .size(10.dp)
                    .background(ZerosColors.bg1, CircleShape)
                    .padding(2.dp)
                    .background(ZerosColors.fg1, CircleShape),
            )
        }
    }
}

internal fun Modifier.floats(): Modifier =
    dropShadow(CircleShape, Shadow(18.dp, Color.Black, offset = DpOffset(0.dp, 6.dp), alpha = .4f))
        .background(ZerosColors.bg2, CircleShape)
        .border(1.dp, ZerosColors.composerBorder, CircleShape)

private val FADE = 26.dp

/** Further than any screen, in pixels. */
private const val FAR = 10_000f
private const val PALE = .4f
private const val APPEAR = 200
private const val MOVE = 200
private const val LIGHT = 700
private val FADES: FiniteAnimationSpec<Float> = tween(150)
