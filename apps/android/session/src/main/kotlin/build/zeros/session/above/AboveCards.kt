package build.zeros.session.above

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import build.zeros.core.changes.Wakefulness
import build.zeros.core.trouble.Trouble
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import java.time.Instant

/** What a person can do with the cards. Each action belongs to the request that was shown. */
public interface AboveActions : QueueActions {
    public fun answer(
        waiting: WaitingAsk,
        answer: Answer,
    )

    /** Sends the answer that didn't arrive once more. */
    public fun answerAgain(waiting: WaitingAsk)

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
    val card =
        state
            .layoutAbove(
                isNotSaved = above.isNotSaved,
                wake = Wakefulness.Failed.takeIf { hasWakeRow },
                queueOpen = above.isQueueOpen,
            ).card
            .takeUnless { isHidden }
    SelectedCard(state, above, actions, isWriting, words, card, modifier, names, clock)
}

@Composable
internal fun SelectedCard(
    state: DeskState,
    above: AboveState,
    actions: AboveActions,
    isWriting: Boolean,
    words: String,
    card: AboveCard?,
    modifier: Modifier = Modifier,
    names: AboveNames = AboveNames(),
    clock: () -> Instant = Instant::now,
    active: Boolean = true,
) {
    val waiting = state.asks.cards
    LaunchedEffect(waiting, state.asks.isComplete) {
        if (state.asks.isComplete) above.drafts.keep(waiting)
    }
    val front =
        waiting.firstOrNull()?.takeIf {
            active && !above.isNotSaved && state.send.editing == null &&
                it.mayAnswer &&
                card == AboveCard.Asks
        }
    DisposableEffect(above, front) {
        onDispose { above.seen = null }
    }
    if (front != null) {
        LaunchedEffect(above, front) {
            delay(STILL)
            above.seen = front
        }
    }
    Column(modifier) {
        when (card) {
            AboveCard.Asks -> {
                val first = waiting.first()
                key(first.ask, first.shownAt) {
                    AskedCard(first, waiting.size, above, actions, isWriting, words, names.root, clock)
                }
            }

            AboveCard.NotSaved -> {
                NotSavedCard(actions::saveAgain, waitingCount = state.send.rows.size)
            }

            AboveCard.NotSureIfStopped -> {
                NotSureIfStoppedCard(actions::checkStop, waitingCount = state.send.rows.size)
            }

            AboveCard.Trouble -> {
                state.trouble?.let { trouble ->
                    OnItsWay(state.doing != null) { look ->
                        TroubleCard(
                            trouble,
                            { actions.act(trouble, it) },
                            look,
                            names.trouble,
                            waitingCount = state.send.rows.size,
                            onWaiting = {
                                actions.stopWriting()
                                above.isQueueOpen = true
                            },
                        )
                    }
                }
            }

            AboveCard.Queue -> {
                QueueCard(
                    state = state.send,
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

            else -> {}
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
    val onAnswer: (Answer) -> Unit = { actions.answer(waiting, it) }
    val onRetry = { actions.answerAgain(waiting) }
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

// As the other cards.
private const val IN = 120
private const val OUT = 75
