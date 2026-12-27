package build.zeros.session.above

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.Question
import build.zeros.core.asks.ViewerAsk
import build.zeros.core.asks.WaitingAsk
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import kotlinx.coroutines.delay
import java.time.Duration
import java.time.Instant
import build.zeros.design.R as DesignR

/** A [QuestionCard] that folds to a [FoldedQuestion] while the person writes in the message field. */
@Composable
public fun AskedQuestion(
    waiting: WaitingAsk,
    count: Int,
    draft: QuestionDraft,
    onAnswer: (Answer) -> Unit,
    onRetry: () -> Unit,
    onWrite: () -> Unit,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
    clock: () -> Instant = Instant::now,
) {
    AnimatedContent(
        targetState = draft.isFolded,
        modifier = modifier,
        transitionSpec = {
            fadeIn(tween(IN)) togetherWith fadeOut(tween(OUT)) using SizeTransform { _, _ -> tween(IN) }
        },
        contentAlignment = Alignment.BottomCenter,
    ) { isFolded ->
        if (isFolded) {
            FoldedQuestion(waiting, draft, onOpen)
        } else {
            QuestionCard(waiting, count, draft, onAnswer, onRetry, onWrite, clock = clock)
        }
    }
}

/** What the agent wants to know, one question at a time. Nothing is sent before the button at the end. */
@Composable
public fun QuestionCard(
    waiting: WaitingAsk,
    /** How many wait with it. */
    count: Int,
    draft: QuestionDraft,
    onAnswer: (Answer) -> Unit,
    /** The answer that didn't arrive goes once more. */
    onRetry: () -> Unit,
    /** Opens the message field, where the person's own words are written. */
    onWrite: () -> Unit,
    modifier: Modifier = Modifier,
    /** By which a question that skips by itself counts. */
    clock: () -> Instant = Instant::now,
) {
    val ask = waiting.ask as? Question ?: return
    // Each question is a card of its own: it begins at its top, and a second tap on "Next" can't skip it.
    key(draft.page) {
        val item = draft.item
        AskCard(
            waiting = waiting,
            count = count,
            icon = if (item.isSecret) R.drawable.ic_above_lock else R.drawable.ic_above_question,
            title = item.prompt,
            modifier = modifier,
            onClose = { onAnswer(Answer.Dismiss) },
            closeLabel = stringResource(R.string.above_question_skip),
            foot = {
                val main = @Composable { place: Modifier -> SendButton(waiting, draft, onAnswer, onRetry, place) }
                val decline =
                    @Composable { place: Modifier ->
                        val word = stringResource(R.string.above_question_decline)
                        QuietButton(word, { onAnswer(Answer.Decline) }, place)
                    }
                val isAlone = draft.items.size == 1
                val skipsAt = ask.skipsAt
                if (skipsAt != null && isAlone && !ask.canDecline && !isLargeType()) {
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = CENTER) {
                        SkipsIn(skipsAt, clock, Modifier.weight(1f))
                        main(Modifier.width(168.dp))
                    }
                } else {
                    if (skipsAt != null) SkipsIn(skipsAt, clock)
                    when {
                        !isAlone -> PageButtons(draft, decline.takeIf { ask.canDecline }, main)
                        ask.canDecline -> TwoButtons(decline, second = main)
                        else -> main(Modifier.fillMaxWidth())
                    }
                }
            },
        ) { Answers(draft, onWrite) }
    }
}

@Composable
private fun Answers(
    draft: QuestionDraft,
    onWrite: () -> Unit,
) {
    val item = draft.item
    val pick = draft.pick
    if (item.options.isNotEmpty() || draft.takesFieldWords) {
        ChoiceList {
            for (option in item.options) {
                ChoiceRow(
                    text = option.label,
                    isChosen = option.id in pick.options,
                    onChange = { draft.choose(option.id) },
                    several = item.takesSeveral,
                    isRecommended = option.isRecommended,
                    note = option.description,
                )
            }
            if (draft.takesFieldWords) {
                // With one answer only, an option takes the place of the words.
                OwnWords(draft.words, onWrite, if (item.takesSeveral) draft::removeWords else null)
            }
        }
    }
    draft.secret?.let { state -> SecretField(state, item.prompt, { draft.isTypingSecret = it }) }
    if (item.isSecret) {
        val note = stringResource(R.string.above_secret_note)
        Text(note.withShortWords(), Modifier.padding(horizontal = 12.dp), ZerosColors.fg3, style = ZerosType.small)
    }
}

@Composable
private fun OwnWords(
    words: String?,
    onWrite: () -> Unit,
    onRemove: (() -> Unit)?,
) {
    val label = stringResource(R.string.above_question_write_label)
    ChoiceGround(
        isChosen = words != null,
        touch =
            Modifier
                .clickable(onClickLabel = label, role = Role.Button, onClick = onWrite)
                .semantics { if (words != null) selected = true },
        lead = {
            val color = if (words == null) ZerosColors.fg3 else ZerosColors.fg2
            Icon(painterResource(R.drawable.ic_above_pen), null, Modifier.size(17.dp), color)
        },
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                words?.withShortWords() ?: stringResource(R.string.above_question_write),
                Modifier.weight(1f),
                if (words == null) ZerosColors.fg3 else ZerosColors.fg1,
                overflow = TextOverflow.Ellipsis,
                maxLines = WORDS,
                style = AboveType.choice,
            )
            if (words != null && onRemove != null) {
                val remove = stringResource(R.string.above_question_remove)
                PlainIconButton(DesignR.drawable.ic_clear, remove, onRemove, width = 24.dp, height = 20.dp)
            }
        }
    }
}

/** "Try again" for as long as the answer is still the one that didn't arrive. */
@Composable
private fun SendButton(
    waiting: WaitingAsk,
    draft: QuestionDraft,
    onAnswer: (Answer) -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier,
) {
    val answer = draft.answer
    if (answer != null && waiting.delivery == Delivery.NotDelivered(answer)) {
        MainButton(stringResource(R.string.chat_try_again), onRetry, modifier)
        return
    }
    val item = draft.item
    val chosen = draft.pick.options.size + if (draft.words == null) 0 else 1
    val word =
        when {
            draft.items.size > 1 -> {
                stringResource(R.string.above_question_send_all)
            }

            item.isSecret -> {
                stringResource(R.string.above_secret_send)
            }

            item.takesSeveral && chosen > 0 -> {
                pluralStringResource(R.plurals.above_question_send_count, chosen, chosen)
            }

            else -> {
                stringResource(R.string.above_question_send)
            }
        }
    MainButton(word, { answer?.let(onAnswer) }, modifier, isEnabled = answer != null)
}

/** The ways through several questions, with the answer to all of them behind the last. */
@Composable
private fun PageButtons(
    draft: QuestionDraft,
    /** Has the place of "Back" on the first page, where there is nothing to go back to. */
    decline: (@Composable (Modifier) -> Unit)?,
    send: @Composable (Modifier) -> Unit,
) {
    val start =
        if (draft.page > 0) {
            @Composable { place: Modifier ->
                QuietButton(stringResource(R.string.session_back), draft::back, place)
            }
        } else {
            decline
        }
    val end =
        if (draft.isLast) {
            send
        } else {
            @Composable { place: Modifier ->
                val word = stringResource(R.string.above_question_next)
                MainButton(word, draft::next, place, isEnabled = draft.isAnswered)
            }
        }
    if (isLargeType()) {
        PageDots(draft, Modifier.fillMaxWidth())
        end(Modifier.fillMaxWidth())
        start?.invoke(Modifier.fillMaxWidth())
    } else {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = CENTER) {
            if (start == null) Spacer(Modifier.width(92.dp)) else start(Modifier.widthIn(min = 92.dp))
            PageDots(draft, Modifier.weight(1f))
            end(Modifier.widthIn(min = 92.dp))
        }
    }
}

@Composable
private fun PageDots(
    draft: QuestionDraft,
    modifier: Modifier,
) {
    val place = stringResource(R.string.chat_number_of, draft.page + 1, draft.items.size)
    Row(
        modifier.semantics { contentDescription = place },
        Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
        CENTER,
    ) {
        repeat(draft.items.size) {
            val color =
                when {
                    it == draft.page -> ZerosColors.fg1
                    it < draft.page -> ZerosColors.fg3
                    else -> ZerosColors.border4
                }
            Box(Modifier.size(if (it == draft.page) 16.dp else 6.dp, 6.dp).background(color, CircleShape))
        }
    }
}

/** How long the agent still waits before it goes on by itself. Nothing can stop that but an answer. */
@Composable
private fun SkipsIn(
    at: Instant,
    clock: () -> Instant,
    modifier: Modifier = Modifier,
) {
    val now by rememberUpdatedState(clock)
    var left by remember(at) { mutableLongStateOf(millisUntil(at, clock)) }
    LaunchedEffect(at) {
        while (left > 0) {
            // Until the next full second.
            delay((left - 1) % SECOND + 1)
            left = millisUntil(at, now)
        }
    }
    val seconds = ((left + SECOND - 1) / SECOND).toInt()
    Row(modifier.padding(start = 12.dp), Arrangement.spacedBy(12.dp), CENTER) {
        Box(Modifier.width(20.dp), Alignment.Center) {
            Icon(painterResource(R.drawable.ic_above_clock), null, Modifier.size(16.dp), ZerosColors.fg3)
        }
        Text(
            stringResource(R.string.above_question_skips, seconds / MINUTE, seconds % MINUTE),
            color = ZerosColors.fg3,
            style = ZerosType.small,
        )
    }
}

private fun millisUntil(
    at: Instant,
    clock: () -> Instant,
): Long = Duration.between(clock(), at).toMillis().coerceAtLeast(0)

/** The question in one line, so that there is room to write. The whole line opens it again. */
@Composable
public fun FoldedQuestion(
    waiting: WaitingAsk,
    draft: QuestionDraft,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val item = draft.item
    val isUndelivered = waiting.delivery is Delivery.NotDelivered
    val lines = if (isLargeType()) LARGE_LINES else 1
    OnItsWay(waiting.delivery is Delivery.Answering) { look ->
        AboveLines(
            key = waiting.ask.id to waiting.shownAt,
            modifier = modifier.then(look),
            announcement = item.prompt,
        ) {
            val open = stringResource(R.string.above_question_open)
            CardLine(
                title = item.prompt,
                modifier = Modifier.offOnItsWay().clickable(onClickLabel = open, role = Role.Button, onClick = onOpen),
                note =
                    if (isUndelivered) {
                        stringResource(R.string.above_ask_not_delivered)
                    } else {
                        item.options.joinToString(" · ") { it.label }.ifEmpty { null }
                    },
                red = if (isUndelivered) RedPart.Note else null,
                isStrong = true,
                titleLines = lines,
                noteLines = lines,
                canUnfold = false,
                icon = R.drawable.ic_above_question,
                iconColor = ZerosColors.fg2,
            ) {
                Row(verticalAlignment = CENTER) {
                    if (draft.items.size > 1) {
                        val place = stringResource(R.string.chat_number_of, draft.page + 1, draft.items.size)
                        Text(place, color = ZerosColors.fg3, maxLines = 1, style = ZerosType.note)
                    }
                    Box(Modifier.width(36.dp).height(44.dp), Alignment.Center) {
                        val arrow = painterResource(DesignR.drawable.ic_chevron_down)
                        Icon(arrow, null, Modifier.size(16.dp).rotate(180f), ZerosColors.fg3)
                    }
                }
            }
        }
    }
}

private val CENTER = Alignment.CenterVertically
private const val WORDS = 3
private const val LARGE_LINES = 3
private const val SECOND = 1000L
private const val MINUTE = 60

// As the menus.
private const val IN = 120
private const val OUT = 75

@Composable
internal fun ViewerCard(ask: ViewerAsk) {
    key(ask.id) {
        AboveCard(ask.id) {
            when (ask) {
                is ViewerAsk.Questions -> {
                    for (item in ask.items) {
                        CardTitle(item.prompt, icon = R.drawable.ic_above_question)
                        if (item.options.isNotEmpty()) {
                            ChoiceList(selectable = false) {
                                for (option in item.options) {
                                    ChoiceRow(
                                        option.label,
                                        false,
                                        null,
                                        isRecommended = option.isRecommended,
                                        note = option.description,
                                    )
                                }
                            }
                        }
                    }
                }

                is ViewerAsk.Permission -> {
                    ViewerApproval(ask.action)
                }

                is ViewerAsk.Review -> {
                    CardTitle(stringResource(R.string.above_plan_ready), icon = R.drawable.ic_above_plan)
                    Text(ask.text.withShortWords(), color = ZerosColors.fg1, style = ZerosType.small)
                }
            }
        }
    }
}
