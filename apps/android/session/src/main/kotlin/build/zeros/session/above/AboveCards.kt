package build.zeros.session.above

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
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
import kotlinx.coroutines.delay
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

    /** Focuses the message field. Returns true if the empty field took over [words]. */
    public fun write(words: String?): Boolean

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
    /** The row between the cards and the message field has the button that wakes the workspace. */
    hasWakeRow: Boolean = false,
    clock: () -> Instant = Instant::now,
) {
    // Until the workspace has told all that waits, one that isn't there can still come back.
    LaunchedEffect(state.asks.cards, state.asks.isComplete) {
        if (state.asks.isComplete) above.drafts.keep(state.asks.cards)
    }
    val front =
        state.asks.cards
            .firstOrNull()
            ?.takeIf { it.mayAnswer }
    LaunchedEffect(front?.ask?.id to front?.shownAt) {
        delay(STILL)
        above.seen = front?.ask?.id
    }
    val cards = if (isHidden) emptySet() else state.cards(above.isNotSaved, hasWakeRow)
    // Two high cards would leave nothing of the chat and push the message field off the screen.
    val isListOpen = above.isQueueOpen && state.send.rows.size > 1 && AboveCard.Queue in cards
    val isShared = isListOpen && cards.size > 1
    val share by animateFloatAsState(if (isShared) BESIDE_LIST else HALF, tween(IN))
    val listShare by animateFloatAsState(if (isShared) LIST else HALF, tween(IN))
    Column(modifier) {
        val waiting = state.asks.cards
        CompositionLocalProvider(LocalCardShare provides share) {
            AbovePlace(waiting.firstOrNull()?.takeIf { AboveCard.Asks in cards }) { front ->
                key(front.ask.id) {
                    AskedCard(front, waiting.size, above, actions, isWriting, words, names.root, clock)
                }
            }
            AbovePlace(Unit.takeIf { AboveCard.NotSaved in cards }) { NotSavedCard(actions::saveAgain) }
            AbovePlace(Unit.takeIf { AboveCard.NotSureIfStopped in cards }) { NotSureIfStoppedCard(actions::checkStop) }
            AbovePlace(state.trouble?.takeIf { AboveCard.Trouble in cards }) { trouble ->
                OnItsWay(state.doing != null) { look ->
                    TroubleCard(trouble, { actions.act(trouble, it) }, look, names.trouble)
                }
            }
        }
        CompositionLocalProvider(LocalCardShare provides listShare) {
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
    if (!waiting.mayAnswer) {
        OtherTurn(waiting.ask, root)
        return
    }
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
                    onWrite = { if (actions.write(draft.words)) draft.editingInField() },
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

/** How much of the screen the open list of the messages gets, and the card beside it. */
private const val LIST = .4f
private const val BESIDE_LIST = .3f

// As the other cards.
private const val IN = 120
private const val OUT = 75
