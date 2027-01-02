package build.zeros.composer.field

import android.view.KeyEvent
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.TextFieldBuffer
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.selection.LocalTextSelectionColors
import androidx.compose.foundation.text.selection.TextSelectionColors
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.composer.WrittenWords
import build.zeros.composer.intake.Received
import build.zeros.composer.intake.receivesPastes
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.core.composer.Words
import build.zeros.core.composer.written
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType

/** What a person does to the words, beyond writing them. */
internal class WordsTouches(
    /** A pill was held. Its place is in this field. */
    val onHold: (PlacedPill) -> Unit,
    /** A tap on a pill, which doesn't bring the cursor by itself. */
    val onTap: () -> Unit,
    /** The person changes the words. */
    val onInsert: () -> Unit,
    /** A key of a real keyboard. True if it did something. */
    val onKey: (KeyEvent) -> Boolean,
    val onReceive: (Received) -> Unit,
)

/** The words themselves: Android's own text field, with the pills in it. */
@Composable
internal fun WordsField(
    words: WrittenWords,
    hint: String,
    /** As in a page of its own, where nothing is written yet. Below a chat the cursor stands at the end of the hint. */
    isCursorFirst: Boolean,
    /** See [WordsClipboard]. */
    home: String,
    touches: WordsTouches,
    isTall: Boolean,
    /** The place of the pill whose menu is open. */
    held: Int?,
    onLines: (Int) -> Unit,
    modifier: Modifier = Modifier,
    fieldModifier: Modifier = Modifier,
    readOnly: Boolean = false,
) {
    val pills = rememberPills(words)
    val scroll = rememberScrollState()
    val system = LocalClipboard.current
    val clipboard = remember(system, words, home) { WordsClipboard(system, words, home) }
    val now by rememberUpdatedState(touches)
    val haptics = LocalHapticFeedback.current
    val currentOnLines by rememberUpdatedState(onLines)
    BoxWithConstraints(modifier) {
        val width = constraints.maxWidth.toFloat()
        val hintWidth = (maxWidth - 4.dp).coerceAtLeast(0.dp)
        SideEffect {
            pills.lineWidth = width
            pills.held = held
        }
        CompositionLocalProvider(
            LocalClipboard provides clipboard,
            LocalTextSelectionColors provides HANDLES,
        ) {
            BasicTextField(
                state = words.field,
                readOnly = readOnly,
                modifier =
                    fieldModifier
                        .then(if (isTall) Modifier.fillMaxSize() else Modifier.fillMaxWidth())
                        .receivesPastes(AttachmentPolicy::isTooLongToPaste) { now.onReceive(it.written(words)) }
                        .onPreviewKeyEvent { now.onKey(it.nativeKeyEvent) }
                        .pointerInput(pills) {
                            pillTouches(
                                find = { point ->
                                    val inWords = point + Offset(0f, scroll.value.toFloat())
                                    pills.placed().firstOrNull { inWords in it.place }
                                },
                                onTap = {
                                    now.onTap()
                                    words.selectPill(it.index)
                                },
                                onHold = {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    val place = it.place.translate(0f, -scroll.value.toFloat())
                                    now.onHold(it.copy(place = place))
                                },
                            )
                        },
                inputTransformation = remember(words) { WholePills(words) { now.onInsert() } },
                textStyle = ZerosType.body.copy(color = ZerosColors.fg1),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                lineLimits =
                    if (isTall) {
                        TextFieldLineLimits.MultiLine()
                    } else {
                        TextFieldLineLimits.MultiLine(maxHeightInLines = MOST_LINES)
                    },
                onTextLayout = { layout ->
                    pills.layout = layout
                    layout()?.let { currentOnLines(it.lineCount) }
                },
                cursorBrush = SolidColor(ZerosColors.accent),
                outputTransformation = pills,
                decorator = { field ->
                    val shownHint: @Composable (Modifier) -> Unit = {
                        if (words.field.text.isEmpty()) {
                            Text(
                                hint,
                                modifier = it.widthIn(max = hintWidth),
                                color = ZerosColors.fg3,
                                overflow = TextOverflow.Ellipsis,
                                maxLines = 1,
                                style = ZerosType.body,
                            )
                        }
                    }
                    // As wide as the field, so what is drawn and touched lies on it in a line from right to left, too.
                    val shownField: @Composable () -> Unit = {
                        Box(Modifier.fillMaxWidth(), propagateMinConstraints = true) { field() }
                    }
                    val drawn =
                        Modifier.drawBehind {
                            clipRect { translate(top = -scroll.value.toFloat()) { pills.draw(this) } }
                        }
                    // The hint never becomes part of the editable text.
                    if (isCursorFirst) {
                        Box(drawn) {
                            shownHint(Modifier.padding(start = CURSOR))
                            shownField()
                        }
                    } else {
                        Row(drawn) {
                            shownHint(Modifier)
                            shownField()
                        }
                    }
                },
                scrollState = scroll,
            )
        }
    }
}

/** A long text is a file from here on, so its pills are written out. */
private fun Received.written(words: WrittenWords): Received = withText { Words(it, words.pills).written }

/** Before the field itself sees a touch, because it would put the cursor there or select a word. */
private suspend fun PointerInputScope.pillTouches(
    find: (Offset) -> PlacedPill?,
    onTap: (PlacedPill) -> Unit,
    onHold: (PlacedPill) -> Unit,
) {
    awaitEachGesture {
        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
        val pill = find(down.position) ?: return@awaitEachGesture
        down.consume()
        var isUp = false
        val isLong =
            withTimeoutOrNull(viewConfiguration.longPressTimeoutMillis) {
                isUp = waitForUpOrCancellation(PointerEventPass.Initial)?.also { it.consume() } != null
                true
            } == null
        if (isUp) onTap(pill)
        if (isLong) {
            onHold(pill)
            do {
                val event = awaitPointerEvent(PointerEventPass.Initial)
                event.changes.forEach { it.consume() }
            } while (event.changes.any { it.pressed })
        }
    }
}

/** The first press of delete behind a pill selects it, the second takes it away. */
private class WholePills(
    private val words: WrittenWords,
    private val onInsert: () -> Unit,
) : InputTransformation {
    override fun TextFieldBuffer.transformInput() {
        val before = originalText
        val cursor = originalSelection.min
        val isDelete =
            originalSelection.collapsed && cursor > 0 && changes.changeCount == 1 && changes.getRange(0).collapsed &&
                changes.getOriginalRange(0) == TextRange(cursor - 1, cursor)
        if (isDelete && before[cursor - 1] in words.pills) {
            revertAllChanges()
            selection = TextRange(cursor - 1, cursor)
            return
        }
        // Another app can't write a pill.
        for (index in length - 1 downTo 0) {
            if (charAt(index) in Words.Marks && charAt(index) !in words.pills) replace(index, index + 1, "")
        }
        if ((0 until changes.changeCount).any { !changes.getRange(it).collapsed }) onInsert()
    }
}

private const val MOST_LINES = 6

/** As wide as Android draws it. */
private val CURSOR = 2.dp

/** What is selected is drawn with the pills. */
private val HANDLES = TextSelectionColors(handleColor = ZerosColors.accent, backgroundColor = Color.Transparent)
