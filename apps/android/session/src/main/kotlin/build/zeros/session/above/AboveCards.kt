package build.zeros.session.above

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.semantics
import build.zeros.core.above.DeskState
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Approval
import build.zeros.core.asks.Form
import build.zeros.core.asks.OnlyOnMac
import build.zeros.core.asks.Plan
import build.zeros.core.asks.Question
import build.zeros.core.asks.Unknown
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.trouble.Trouble
import kotlinx.coroutines.flow.first
import java.time.Instant

/** What a person can do with the cards. Each ask is named by its ID. */
public interface AboveActions : QueueActions {
    public fun answer(
        askId: String,
        answer: Answer,
    )

    /** Sends the answer that didn't arrive once more. */
    public fun answerAgain(askId: String)

    public fun act(
        trouble: Trouble,
        action: Trouble.Action,
    )

    /** Asks whether the Stop arrived. */
    public fun checkStop()

    /** Sends the message once more that the phone had no room for. */
    public fun saveAgain()

    /** Goes into the message field, with [words] in it where nothing stands there yet. */
    public fun write(words: String?)

    /** Leaves the message field, and what stands in it stays there. */
    public fun stopWriting()

    /** Shows the plan or the changed lines of an ask on the whole screen. */
    public fun open(askId: String)

    public fun openPage(address: String)
}

/** What the words of the cards need from elsewhere. */
public data class AboveNames(
    val trouble: TroubleNames = TroubleNames(),
    val queue: QueueNames = QueueNames(),
    /** The folder of the workspace on its computer. */
    val root: String? = null,
)

/** What stands above the message field: what the agent asks, what went wrong and what waits. At most two cards. */
@Composable
public fun AboveCards(
    state: DeskState,
    above: AboveState,
    actions: AboveActions,
    /** The message field has the cursor. The chat needs the room then, so each card is as low as it can be. */
    isWriting: Boolean,
    /** What stands in the message field. It goes along with the answer to a plan. */
    words: String,
    modifier: Modifier = Modifier,
    names: AboveNames = AboveNames(),
    /** Someone looks for something to put into the message, and the list for that takes the place of the cards. */
    isHidden: Boolean = false,
    clock: () -> Instant = Instant::now,
) {
    LaunchedEffect(state.asks.waiting) { above.drafts.keep(state.asks.waiting) }
    val cards = if (isHidden) emptySet() else state.cards(above.isNotSaved)
    Column(modifier) {
        val waiting = state.asks.waiting
        AbovePlace(waiting.firstOrNull()?.takeIf { AboveCard.Asks in cards }) { front ->
            key(front.ask.id) {
                AskedCard(front, waiting.size, above, actions, isWriting, words, names.root, clock)
            }
        }
        AbovePlace(Unit.takeIf { AboveCard.NotSaved in cards }) { NotSavedCard(actions::saveAgain) }
        AbovePlace(Unit.takeIf { AboveCard.NotSureIfStopped in cards }) { NotSureIfStoppedCard(actions::checkStop) }
        AbovePlace(state.trouble?.takeIf { AboveCard.Trouble in cards }) { trouble ->
            val isBusy = state.doing != null
            TroubleCard(
                trouble = trouble,
                onAction = { actions.act(trouble, it) },
                modifier =
                    if (isBusy) Modifier.alpha(ON_ITS_WAY).ignoresTaps().semantics { disabled() } else Modifier,
                names = names.trouble,
            )
        }
        QueueCard(
            state = if (AboveCard.Queue in cards) state.send else state.send.copy(rows = emptyList()),
            isTyping = isWriting,
            isOpen = above.isQueueOpen,
            onOpen = {
                above.isQueueOpen = it
                if (it) actions.stopWriting()
            },
            actions = actions,
            names = names.queue,
            menu = above.menu,
        )
    }
}

/** What the agent asks. While the person writes, it folds to what the words could be the answer to. */
@Composable
private fun AskedCard(
    waiting: WaitingAsk,
    count: Int,
    above: AboveState,
    actions: AboveActions,
    isWriting: Boolean,
    words: String,
    root: String?,
    clock: () -> Instant,
) {
    val id = waiting.ask.id
    val onAnswer: (Answer) -> Unit = { actions.answer(id, it) }
    val onRetry = { actions.answerAgain(id) }
    when (val ask = waiting.ask) {
        is Question -> {
            if (ask.opensPage) {
                Folding(waiting, isWriting, actions) {
                    OpenPageCard(waiting, count, actions::openPage, onAnswer, onRetry)
                }
            } else {
                val draft = above.drafts.of(ask)
                TellWriting(draft, isWriting, actions::stopWriting)
                AskedQuestion(
                    waiting = waiting,
                    count = count,
                    draft = draft,
                    onAnswer = onAnswer,
                    onRetry = onRetry,
                    onWrite = { actions.write(draft.words) },
                    onOpen = actions::stopWriting,
                    clock = clock,
                )
            }
        }

        is Form -> {
            Folding(waiting, isWriting, actions) {
                FormCard(waiting, count, above.drafts.of(ask), onAnswer, onRetry, above.menu)
            }
        }

        is Approval -> {
            Folding(waiting, isWriting, actions) {
                ApprovalCard(
                    waiting = waiting,
                    count = count,
                    onAnswer = onAnswer,
                    onRetry = onRetry,
                    menu = above.menu,
                    onOpenChanges = { actions.open(id) },
                    root = root,
                )
            }
        }

        is Plan -> {
            PlanCard(
                waiting = waiting,
                count = count,
                words = words,
                onAnswer = onAnswer,
                onRetry = onRetry,
                onOpen = { actions.open(id) },
                onCopy = { actions.copy(ask.text) },
                menu = above.menu,
            )
        }

        is OnlyOnMac, is Unknown -> {
            Folding(waiting, isWriting, actions) { OnlyOnMacCard(waiting, count) }
        }
    }
}

@Composable
private fun Folding(
    waiting: WaitingAsk,
    isWriting: Boolean,
    actions: AboveActions,
    content: @Composable () -> Unit,
) {
    AnimatedContent(
        targetState = isWriting,
        transitionSpec = {
            fadeIn(tween(IN)) togetherWith fadeOut(tween(OUT)) using SizeTransform { _, _ -> tween(IN) }
        },
        contentAlignment = Alignment.BottomCenter,
    ) { isFolded -> if (isFolded) FoldedApproval(waiting, actions::stopWriting) else content() }
}

/** Keeps [draft] and the message field in step, because each of them can end the writing. */
@Composable
private fun TellWriting(
    draft: QuestionDraft,
    isWriting: Boolean,
    onStop: () -> Unit,
) {
    val stop = rememberUpdatedState(onStop)
    LaunchedEffect(draft, isWriting) {
        draft.isWriting = isWriting
        if (isWriting) {
            snapshotFlow { draft.isWriting }.first { !it }
            stop.value()
        }
    }
}

// As the other cards.
private const val IN = 120
private const val OUT = 75
