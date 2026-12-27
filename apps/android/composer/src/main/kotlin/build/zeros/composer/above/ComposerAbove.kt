package build.zeros.composer.above

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.composer.ComposerActions
import build.zeros.composer.ComposerLook
import build.zeros.composer.ComposerProblem
import build.zeros.composer.R
import build.zeros.composer.voice.Dictation
import build.zeros.composer.voice.DictationProblem
import build.zeros.composer.voice.rememberMicrophone
import build.zeros.composer.voice.words
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.design.ZerosCard
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosType
import build.zeros.design.R as DesignR

/**
 * What the field itself says, right above it and below every other card: the list for an @, a / or a #, or what went
 * wrong. The other cards make room while the list [isOpen][hasList].
 */
@Composable
public fun ComposerAbove(
    look: ComposerLook,
    actions: ComposerActions,
    dictation: Dictation,
) {
    val list = look.list
    val problem = look.problem
    when {
        list != null -> {
            // Without a keyboard on the screen, the swipe would leave the chat.
            BackHandler(onBack = actions::closeList)
            SuggestionCard(list, actions, Modifier.padding(bottom = GAP))
        }

        problem is ComposerProblem.LeftOut -> {
            LeftOut(problem.count, actions::closeProblem)
        }

        problem is ComposerProblem.NoDictation -> {
            NoDictation(problem.problem, dictation)
        }
    }
}

/** A long list has the place of the other cards. */
public val ComposerLook.hasList: Boolean
    get() = list != null

@Composable
private fun LeftOut(
    count: Int,
    onClose: () -> Unit,
) {
    ProblemCard(
        title = pluralStringResource(R.plurals.composer_left_out, count, count),
        reason = AttachmentPolicy.MAX_COUNT.let { pluralStringResource(R.plurals.composer_left_out_why, it, it) },
        isQuiet = false,
        end = 2,
    ) {
        ZerosIconButton(
            icon = DesignR.drawable.ic_clear,
            label = stringResource(R.string.composer_close),
            onClick = onClose,
            modifier = Modifier.size(38.dp, 44.dp),
            size = 17.dp,
            color = ZerosColors.fg3,
        )
    }
}

@Composable
private fun NoDictation(
    problem: DictationProblem,
    dictation: Dictation,
) {
    val microphone = rememberMicrophone(dictation)
    val words = problem.words
    ProblemCard(
        title = stringResource(words.title),
        reason = words.reason?.let { stringResource(it) },
        // Nothing is broken when nobody spoke.
        isQuiet = problem == DictationProblem.NothingHeard,
        end = 10,
    ) {
        words.action?.let {
            val act = if (problem == DictationProblem.MicrophoneOff) microphone::openSettings else microphone::tap
            ZerosSmallButton(stringResource(it), act)
        }
    }
}

@Composable
private fun ProblemCard(
    title: String,
    reason: String?,
    isQuiet: Boolean,
    end: Int,
    content: @Composable () -> Unit,
) {
    ZerosCard(Modifier.padding(bottom = GAP).semantics { liveRegion = LiveRegionMode.Polite }, padding = 0.dp) {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 58.dp)
                .padding(start = 16.dp, top = 5.dp, end = end.dp, bottom = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    title,
                    color = if (isQuiet) ZerosColors.fg2 else ZerosColors.redText,
                    overflow = TextOverflow.Ellipsis,
                    maxLines = 1,
                    style = if (isQuiet) TITLE else TITLE.copy(fontWeight = ZerosType.label.fontWeight),
                )
                if (reason != null) {
                    Text(
                        reason,
                        color = ZerosColors.fg3,
                        overflow = TextOverflow.Ellipsis,
                        maxLines = 2,
                        style = REASON,
                    )
                }
            }
            Row(Modifier.padding(start = 8.dp).width(IntrinsicSize.Max)) { content() }
        }
    }
}

private val GAP = 6.dp
private val TITLE = ZerosType.text.copy(lineHeight = ZerosType.text.fontSize * LINE)
private val REASON = ZerosType.note.copy(fontSize = ZerosType.note.fontSize * HALF_MORE)
private const val LINE = 1.4f
private const val HALF_MORE = 13.5f / 13f
