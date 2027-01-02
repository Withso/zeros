package build.zeros.composer.voice

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import build.zeros.composer.R
import build.zeros.composer.field.FieldRoom
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosType
import kotlin.math.max
import build.zeros.design.R as DesignR

/**
 * Stands where the field was while a person speaks. What was in the field stays readable, with the new words where the
 * cursor was. It has no room around itself.
 */
@Composable
public fun VoiceBar(
    state: DictationState.On,
    onThrowAway: () -> Unit,
    onDone: () -> Unit,
    modifier: Modifier = Modifier,
    /** The words before the cursor. */
    before: String = "",
    after: String = "",
    /** In place of the field on a page of its own, which has more room. */
    isOnPage: Boolean = false,
    /** The tiles of the message, with the room around them. */
    content: @Composable () -> Unit = {},
) {
    val place = if (isOnPage) FieldRoom.OnPage else FieldRoom.InChat
    val shape = RoundedCornerShape(place.corner)
    Column(
        modifier
            .fillMaxWidth()
            .background(ZerosColors.bg2, shape)
            .border(1.dp, ZerosColors.composerBorder, shape)
            .padding(1.dp),
    ) {
        content()
        Words(
            state,
            before,
            after,
            Modifier.padding(
                start = place.side,
                top = place.above,
                end = place.side,
                bottom = if (isOnPage) place.below else 4.dp,
            ),
        )
        Row(
            Modifier.height(if (isOnPage) 48.dp else 52.dp).padding(horizontal = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ZerosIconButton(
                icon = DesignR.drawable.ic_clear,
                label = stringResource(R.string.composer_voice_throw_away),
                onClick = onThrowAway,
                modifier = Modifier.width(44.dp),
                size = 20.dp,
            )
            Wave(state.levels, Modifier.weight(1f))
            Text(
                time(state.seconds),
                Modifier.padding(horizontal = 4.dp),
                color = ZerosColors.fg3,
                style = ZerosType.small.copy(fontFeatureSettings = "tnum"),
            )
            Done(state.step == DictationState.On.Step.Finishing, onDone)
        }
    }
}

/** A long message shows the part around the new words. */
@Composable
private fun Words(
    state: DictationState.On,
    before: String,
    after: String,
    modifier: Modifier,
) {
    val words = remember(state.sure, state.guess, before, after) { FieldWords(state, before, after) }
    val scroll = rememberScrollState()
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
    val lineHeight = with(LocalDensity.current) { ZerosType.body.lineHeight.toDp() }
    LaunchedEffect(layout, scroll.viewportSize) {
        val end = layout?.let { it.getLineBottom(it.getLineForOffset(minOf(words.end, it.layoutInput.text.length))) }
        scroll.scrollTo(((end ?: 0f) - scroll.viewportSize).toInt() + 1)
    }
    Box(
        modifier
            .heightIn(max = lineHeight * MOST_LINES)
            .verticalScroll(scroll),
    ) {
        if (words.text.isEmpty()) {
            val isStarting = state.step == DictationState.On.Step.Starting
            Text(
                stringResource(if (isStarting) R.string.composer_voice_starting else R.string.composer_voice_listening),
                color = ZerosColors.fg3,
                style = ZerosType.body,
            )
        } else {
            Text(words.text, color = ZerosColors.fg1, style = ZerosType.body, onTextLayout = { layout = it })
        }
    }
}

private class FieldWords(
    state: DictationState.On,
    before: String,
    after: String,
) {
    private val said = spokenBetween(before, state.words, after)
    private val guess = said.trimEnd().length - state.guess.length

    /** Where the new words end. */
    val end = before.length + said.length
    val text: AnnotatedString =
        buildAnnotatedString {
            append(before)
            append(said.substring(0, guess))
            withStyle(SpanStyle(ZerosColors.fg3)) { append(said.substring(guess)) }
            append(after)
        }
}

@Composable
private fun Wave(
    levels: List<Float>,
    modifier: Modifier,
) {
    val label = stringResource(R.string.composer_voice_wave)
    Box(
        modifier.semantics {
            contentDescription = label
            role = Role.Image
        },
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(((BAR + GAP) * levels.size - GAP).dp, 28.dp)) {
            levels.forEachIndexed { index, level ->
                val height = max(BAR.toFloat(), size.height / density * level).dp.toPx()
                drawRoundRect(
                    color = ZerosColors.fg2,
                    topLeft = Offset(((BAR + GAP) * index).dp.toPx(), (size.height - height) / 2),
                    size = Size(BAR.dp.toPx(), height),
                    cornerRadius = CornerRadius(BAR.dp.toPx() / 2),
                )
            }
        }
    }
}

@Composable
private fun Done(
    isFinishing: Boolean,
    onDone: () -> Unit,
) {
    if (isFinishing) {
        val label = stringResource(R.string.composer_voice_finishing)
        Box(Modifier.size(44.dp, 48.dp), contentAlignment = Alignment.Center) {
            ZerosLoader(Modifier.semantics { contentDescription = label }, size = 18.dp)
        }
        return
    }
    ZerosIconButton(stringResource(R.string.composer_voice_done), onDone, Modifier.width(44.dp)) {
        Box(Modifier.size(32.dp).background(ZerosColors.fg1, CircleShape), contentAlignment = Alignment.Center) {
            Icon(painterResource(DesignR.drawable.ic_check), null, Modifier.size(18.dp), ZerosColors.primaryButtonFg)
        }
    }
}

private fun time(seconds: Int): String = "${seconds / 60}:${(seconds % 60).toString().padStart(2, '0')}"

private const val BAR = 3
private const val GAP = 3
private const val MOST_LINES = 6
