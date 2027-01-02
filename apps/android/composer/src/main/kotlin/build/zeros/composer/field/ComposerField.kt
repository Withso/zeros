package build.zeros.composer.field

import android.net.Uri
import android.os.SystemClock
import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imeAnimationTarget
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import build.zeros.composer.ComposerActions
import build.zeros.composer.ComposerHint
import build.zeros.composer.ComposerLook
import build.zeros.composer.ComposerState
import build.zeros.composer.Over
import build.zeros.composer.R
import build.zeros.composer.SendLook
import build.zeros.composer.above.LocalWorkspaceSleep
import build.zeros.composer.above.usesWorkspace
import build.zeros.composer.voice.Dictation
import build.zeros.composer.voice.DictationState
import build.zeros.composer.voice.VoiceBar
import build.zeros.composer.voice.rememberMicrophone
import build.zeros.core.composer.SuggestionList
import build.zeros.core.composer.label
import build.zeros.design.ZerosBackBeforeKeyboard
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosMotion
import build.zeros.design.ZerosType
import build.zeros.design.zerosMenuButton
import build.zeros.design.zerosMenuClears
import build.zeros.design.zerosMenuGetsBack
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.dropWhile
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import build.zeros.design.R as DesignR

/**
 * Where a person writes to the agent. At rest it is one line, so the chat has the room. With the cursor in it, with
 * something attached, or while it is changed, it is open. It has no room around itself.
 */
@Composable
public fun ComposerField(
    look: ComposerLook,
    state: ComposerState,
    actions: ComposerActions,
    dictation: Dictation,
    modifier: Modifier = Modifier,
    /** What the names of files belong to: the repository, or the workspace when it has several. */
    home: String = "",
    /** Replaces the model controls beside Add while keeping the editor and its cursor. */
    content: (@Composable () -> Unit)? = null,
) {
    // Another chat has another cursor.
    key(state) { Field(look, state, actions, dictation, modifier, home, content) }
}

@Composable
private fun Field(
    look: ComposerLook,
    state: ComposerState,
    actions: ComposerActions,
    dictation: Dictation,
    modifier: Modifier,
    home: String,
    content: (@Composable () -> Unit)?,
) {
    val microphone = rememberMicrophone(dictation)
    val onPage =
        actions is build.zeros.composer.PageField &&
            (actions !is build.zeros.composer.LocalField || actions.onStop == null)
    val place = if (onPage) FieldRoom.OnPage else FieldRoom.InChat
    val voice = look.dictation
    if (voice is DictationState.On) {
        val edited = state.words.edited
        VoiceBar(
            state = voice,
            onThrowAway = dictation::throwAway,
            onDone = dictation::done,
            modifier = modifier,
            before = edited.words.shown(0, edited.start),
            after = edited.words.shown(edited.end, edited.words.text.length),
            isOnPage = onPage,
        ) { if (look.tiles.isNotEmpty()) TileRow(look, state, actions) }
        return
    }
    val isOpen =
        onPage ||
            state.isFocused || state.isWanted || state.hasPhotos ||
            look.tiles.isNotEmpty() ||
            look.isChanging
    CloseWithTheKeyboard(state, look.photos)
    CloseBeforeTheChat(state, look.list != null, actions)
    LaunchedEffect(state.isWanted) {
        if (state.isWanted) {
            state.focus.requestFocus()
            state.isWanted = false
        }
    }
    var lines by remember { mutableIntStateOf(1) }
    val isTall = isOpen && state.isTall
    val open = animateFloatAsState(if (isOpen) 1f else 0f, ZerosMotion.room)
    val tall = animateFloatAsState(if (isTall) 1f else 0f, ZerosMotion.room)
    val way = remember(open, tall) { FieldWay(open::value, tall::value) }
    val isAtRest by remember { derivedStateOf { open.value == 0f } }
    val isAllOpen by remember { derivedStateOf { open.value == 1f } }
    // What is there only when the field is open goes with it, and not before it.
    val hasRow = isOpen || !isAtRest
    val isWritten =
        state.words.field.text
            .isNotEmpty()
    val isSendAtRest =
        state.words.field.text
            .isNotBlank()
    val view = LocalView.current
    val taps = remember(view) { SendTaps(view) }
    val hasDraft = isSendAtRest || look.tiles.isNotEmpty() || look.send == SendLook.Waits
    val showMicrophone = look.stop == null || !hasDraft
    val showSend = look.stop == null || hasDraft
    LaunchedEffect(isOpen) { if (!isOpen) state.isTall = false }
    BackHandler(isTall) { state.isTall = false }
    val shape = RoundedCornerShape(lerp(24.dp, place.corner, open.value))
    FieldLayout(
        way = way,
        place = place,
        isTall = isTall,
        isWritten = isWritten,
        hasStop = look.stop != null,
        isSendAtRest = isSendAtRest,
        showMicrophone = showMicrophone,
        showSend = showSend,
        modifier =
            modifier
                .fillMaxWidth()
                .padding(top = 4.dp * tall.value)
                .clip(shape)
                .background(ZerosColors.bg2)
                .border(1.dp, ZerosColors.composerBorder, shape)
                .usesWorkspace(LocalWorkspaceSleep.current)
                .then(taps.observe)
                .zerosMenuClears(state.plusMenu)
                .zerosMenuClears((actions as? build.zeros.composer.FirstMessage)?.anchor ?: state.agentMenu)
                .zerosMenuClears(state.modeMenu)
                .zerosMenuClears(state.tileMenu)
                .zerosMenuClears(state.pillMenu)
                .then(if (isTall) Modifier.shrinks { state.isTall = false } else Modifier),
        head = { if (look.isChanging) ChangingHead(look.isSentAgain, actions::stopChanging) },
        tiles = { if (look.tiles.isNotEmpty()) TileRow(look, state, actions) },
        words = { WordsPlace(look, state, actions, home, onPage, isAtRest, isTall) { lines = it } },
        restLine = { if (!isAllOpen) RestLine(state) },
        grow = { if ((hasRow && lines >= GROWS_FROM) || isTall) GrowButton(isTall) { state.isTall = !state.isTall } },
        plus = {
            ZerosIconButton(
                icon = R.drawable.ic_composer_plus,
                label = stringResource(R.string.composer_add),
                onClick = { state.over = Over.Plus },
                modifier = Modifier.zerosMenuButton(state.plusMenu),
                size = 20.dp,
                color = if (onPage) ZerosColors.fg2 else ZerosColors.fg1,
            )
        },
        controls = {
            if (hasRow) {
                if (content == null) AgentControls(look.agent, state) else content()
            }
        },
        microphone = {
            if (showMicrophone) {
                ZerosIconButton(
                    icon = R.drawable.ic_composer_mic,
                    label = stringResource(R.string.composer_dictate),
                    onClick = microphone::tap,
                    size = 20.dp,
                )
            }
        },
        stop = {
            look.stop?.let {
                StopButton(it, actions::stopAgent, taps.stop)
            }
        },
        send = {
            if (showSend && (hasRow || isSendAtRest)) {
                val saving = look.isChanging && !look.isSentAgain
                Box(if (look.send == SendLook.Waits) taps.stop else Modifier) {
                    SendButton(look.send, saving) {
                        if (look.send == SendLook.On && !saving) taps.recordSend()
                        actions.send()
                    }
                }
            }
        },
    )
}

/**
 * Android's back swipe puts the keyboard away and leaves the cursor in the field. Here the field closes with it. Only the
 * photos take the place of the keyboard, and give it back.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CloseWithTheKeyboard(
    state: ComposerState,
    photos: List<Uri>,
) {
    // Where the keyboard goes, so the field moves with it and not after it.
    val insets = WindowInsets.imeAnimationTarget
    val density = LocalDensity.current
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(insets, density) {
        var focusedAt = 0L
        launch {
            snapshotFlow { state.isFocused }.collect { if (it) focusedAt = SystemClock.uptimeMillis() }
        }
        snapshotFlow { insets.getBottom(density) > 0 }.drop(1).collectLatest { isThere ->
            if (isThere || !state.isFocused || state.hasPhotos) return@collectLatest
            // Android can still take away the keyboard of before while the one for this cursor comes.
            if (SystemClock.uptimeMillis() - focusedAt < KEYBOARD_COMES) {
                keyboard?.show()
                delay(KEYBOARD_COMES)
            }
            if (state.isFocused && !state.hasPhotos) focus.clearFocus()
        }
    }
    LaunchedEffect(state, keyboard) {
        snapshotFlow { state.hasPhotos }.dropWhile { !it }.collect { hasPhotos ->
            if (hasPhotos) {
                keyboard?.hide()
            } else if (state.isFocused) {
                keyboard?.show()
            }
        }
    }
    if (state.hasPhotos) {
        // Android can restart input after each selection change. Hide it once per change to avoid a loop.
        LaunchedEffect(photos) {
            snapshotFlow { insets.getBottom(density) > 0 }.dropWhile { it }.first { it }
            if (state.hasPhotos) keyboard?.hide()
        }
    }
}

/**
 * The keyboard closes itself when a person goes back. While it is still on its way, or stands on a desk, the swipe would
 * leave the chat. Beside one on a desk, Android 17 opens its own without any height, and that would take the first swipe.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CloseBeforeTheChat(
    state: ComposerState,
    hasList: Boolean,
    actions: ComposerActions,
) {
    val focus = LocalFocusManager.current
    val insets = WindowInsets.imeAnimationTarget
    val density = LocalDensity.current
    val isFlat by remember(insets, density) { derivedStateOf { insets.getBottom(density) == 0 } }
    val isWriting = state.isFocused && state.over == null
    BackHandler(isWriting) { focus.clearFocus() }
    ZerosBackBeforeKeyboard(isWriting && isFlat && WindowInsets.isImeVisible) {
        if (hasList) actions.closeList() else focus.clearFocus()
    }
}

@Composable
private fun WordsPlace(
    look: ComposerLook,
    state: ComposerState,
    actions: ComposerActions,
    home: String,
    onPage: Boolean,
    isAtRest: Boolean,
    isTall: Boolean,
    onLines: (Int) -> Unit,
) {
    val density = LocalDensity.current
    // A field that goes with its focus tells nobody.
    DisposableEffect(state) { onDispose { state.isFocused = false } }
    var held by remember { mutableStateOf(Rect.Zero) }
    val touches =
        WordsTouches(
            onHold = {
                held = it.place
                state.over = Over.OnPill(it.index)
            },
            onTap = { state.write() },
            onInsert = actions::inserted,
            onKey = { realKey(it, look, actions, state.isCovered) },
            onReceive = actions::take,
        )
    val hint = hint(look)
    Box {
        val words = state.words
        // The line at rest says them then.
        val hidesWords = isAtRest && words.field.text.isNotEmpty()
        WordsField(
            words = words,
            readOnly = (actions as? build.zeros.composer.PageField)?.locked == true,
            hint = hint,
            isCursorFirst = onPage,
            home = home,
            touches = touches,
            isTall = isTall,
            held = (state.over as? Over.OnPill)?.index,
            onLines = onLines,
            // Not with an alpha of 0, which would hide them from TalkBack, too.
            modifier = Modifier.drawWithContent { if (!hidesWords) drawContent() },
            fieldModifier =
                Modifier
                    .focusRequester(state.focus)
                    .then(if (state.hasPhotos) Modifier.leavePhotosOnTap(state) else Modifier)
                    .onFocusChanged { state.isFocused = it.isFocused }
                    .zerosMenuGetsBack { actions !is build.zeros.composer.PageField && state.isCovered },
        )
        if (state.over is Over.OnPill) {
            Box(
                Modifier
                    .absoluteOffset { IntOffset(held.left.toInt() - 16.dp.roundToPx(), held.top.toInt()) }
                    .size(with(density) { held.width.toDp() }, with(density) { held.height.toDp() })
                    .zerosMenuButton(state.pillMenu),
            )
        }
    }
}

/** Observe the tap without taking cursor placement or selection away from the text field. */
private fun Modifier.leavePhotosOnTap(state: ComposerState): Modifier =
    pointerInput(state) {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            if (waitForUpOrCancellation(PointerEventPass.Initial) != null) state.write()
        }
    }.semantics {
        onClick {
            state.write()
            true
        }
    }

/** One line of the words with an end, which the field itself can't draw. A touch on it opens the field. */
@Composable
private fun RestLine(state: ComposerState) {
    val written = state.words.words
    Text(
        written.shown(0, written.text.length).replace('\n', ' '),
        Modifier
            .pointerInput(state) { detectTapGestures { state.write() } }
            .clearAndSetSemantics {},
        ZerosColors.fg1,
        overflow = TextOverflow.Ellipsis,
        maxLines = 1,
        style = ZerosType.body,
    )
}

@Composable
private fun hint(look: ComposerLook): String =
    stringResource(
        when {
            look.hint == ComposerHint.Plan -> R.string.composer_hint_changes
            look.agent.choice?.isPlan == true -> R.string.composer_hint_plan
            look.hint == ComposerHint.Shared -> R.string.composer_hint_shared
            look.hint == ComposerHint.NewChat -> R.string.composer_hint_new
            look.hint == ComposerHint.Answer -> R.string.composer_hint_answer
            else -> R.string.composer_hint_follow_up
        },
    )

/** As on the Mac: Return sends or takes the row, Shift and Return makes a line, Escape closes. Only real keys. */
private fun realKey(
    event: KeyEvent,
    look: ComposerLook,
    actions: ComposerActions,
    covered: Boolean,
): Boolean {
    val isReal = event.device?.isVirtual == false
    if (!isReal || !event.hasNoModifiers()) return false
    val rows = (look.list?.list as? SuggestionList.Rows)?.rows
    val act: (() -> Unit)? =
        when (event.keyCode) {
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                {
                    when {
                        rows != null -> actions.pick(rows.last())
                        look.send != SendLook.Off -> actions.send()
                    }
                }
            }

            KeyEvent.KEYCODE_TAB -> {
                rows?.let { { actions.pick(it.last()) } }
            }

            KeyEvent.KEYCODE_ESCAPE -> {
                when {
                    look.list != null -> actions::closeList
                    look.isChanging -> actions::stopChanging
                    else -> null
                }
            }

            else -> {
                null
            }
        }
    if (!covered && act != null && event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) act()
    return act != null
}

@Composable
private fun ChangingHead(
    isSentAgain: Boolean,
    onStop: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 40.dp).padding(start = 16.dp, end = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(R.drawable.ic_composer_pencil), null, Modifier.size(15.dp), ZerosColors.fg3)
        Text(
            stringResource(if (isSentAgain) R.string.composer_changing_sent else R.string.composer_changing),
            Modifier.weight(1f).padding(start = 8.dp),
            ZerosColors.fg2,
            style = ZerosType.small,
        )
        ZerosIconButton(
            icon = DesignR.drawable.ic_clear,
            label = stringResource(R.string.composer_changing_stop),
            onClick = onStop,
            modifier = Modifier.size(40.dp),
            size = 17.dp,
            color = ZerosColors.fg2,
        )
    }
    HorizontalDivider(Modifier, 1.dp, ZerosColors.border2)
}

@Composable
private fun GrowButton(
    isTall: Boolean,
    onClick: () -> Unit,
) {
    ZerosIconButton(
        icon = if (isTall) R.drawable.ic_composer_shrink else R.drawable.ic_composer_expand,
        label = stringResource(if (isTall) R.string.composer_shrink else R.string.composer_grow),
        onClick = onClick,
        modifier = Modifier.size(44.dp),
        size = 16.dp,
        color = ZerosColors.fg2,
    )
}

/** A swipe down makes the high field small again. */
private fun Modifier.shrinks(onShrink: () -> Unit): Modifier =
    pointerInput(onShrink) {
        var way = 0f
        detectVerticalDragGestures(onDragStart = { way = 0f }) { _, by ->
            way += by
            if (way > SHRINKS_AFTER.toPx()) {
                way = 0f
                onShrink()
            }
        }
    }

/** From [start] to [end], with each pill by its name. */
internal fun build.zeros.core.composer.Words.shown(
    start: Int,
    end: Int,
): String = text.substring(start, end).map { pills[it]?.label ?: "$it" }.joinToString("")

private const val GROWS_FROM = 3

/** In milliseconds after the cursor. A swipe that puts the keyboard away takes longer. */
private const val KEYBOARD_COMES = 500L

private val SHRINKS_AFTER = 48.dp
