package build.zeros.session.above

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.Plan
import build.zeros.core.asks.WaitingAsk
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.session.R

/**
 * Asks for a yes to a [Plan], which itself stands in the chat. It stays while the person writes, for both answers take
 * the [words] along.
 */
@Composable
public fun PlanCard(
    waiting: WaitingAsk,
    /** How many wait with it. */
    count: Int,
    /** What stands in the message field. */
    words: String,
    onAnswer: (Answer) -> Unit,
    /** Sends the answer that didn't arrive once more. */
    onRetry: () -> Unit,
    onOpen: () -> Unit,
    onCopy: () -> Unit,
    menu: AboveMenu,
    modifier: Modifier = Modifier,
) {
    val plan = waiting.ask as? Plan ?: return
    AskCard(
        waiting = waiting,
        count = count,
        icon = R.drawable.ic_above_plan,
        title = stringResource(R.string.above_plan_ready),
        modifier = modifier,
        titleAlign = Alignment.CenterVertically,
        beside = {
            TitleButton(R.drawable.ic_above_copy, stringResource(R.string.above_plan_copy), onCopy)
            TitleButton(R.drawable.ic_above_expand, stringResource(R.string.above_plan_open), onOpen, isLast = true)
        },
        foot = { PlanButtons(plan, waiting.delivery, words, onAnswer, onRetry, menu) },
    )
}

/** The two answers to a [plan], and why one of them is off. */
@Composable
internal fun PlanButtons(
    plan: Plan,
    delivery: Delivery,
    words: String,
    onAnswer: (Answer) -> Unit,
    onRetry: () -> Unit,
    menu: AboveMenu,
) {
    val note = words.trim().ifEmpty { null }
    // With other words it is another answer.
    val unsent = (delivery as? Delivery.NotDelivered)?.answer?.takeIf { note == null || note == it.words }
    val again = stringResource(R.string.chat_try_again)
    val why =
        when {
            !plan.canApprove && !plan.canReject -> R.string.above_plan_only_words
            !plan.canApprove -> R.string.above_plan_no_yes
            !plan.canReject && note == null -> R.string.above_plan_no_plain_no
            else -> null
        }
    // Its buttons change their meaning, so each time they wait a moment before they take a tap.
    StillGuard(unsent) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (why != null) {
                Text(
                    stringResource(why),
                    Modifier.padding(horizontal = 12.dp),
                    ZerosColors.fg2,
                    style = ZerosType.small,
                )
            }
            val reject = @Composable { modifier: Modifier ->
                val word = stringResource(R.string.above_plan_reject)
                if (unsent is Answer.Reject) {
                    QuietButton(again, onRetry, modifier)
                } else {
                    QuietButton(word, { onAnswer(Answer.Reject(note)) }, modifier, plan.canReject || note != null)
                }
            }
            val yes = if (note == null) R.string.above_plan_approve else R.string.above_plan_approve_note
            val onApprove = { onAnswer(Answer.Approve(note)) }
            when {
                unsent is Answer.Approve -> {
                    TwoButtons(reject) { MainButton(again, onRetry, it) }
                }

                plan.text.isBlank() -> {
                    TwoButtons(reject) { MainButton(stringResource(yes), onApprove, it, plan.canApprove) }
                }

                else -> {
                    val newChat = stringResource(R.string.above_plan_new_chat)
                    val label = stringResource(yes)
                    val canOffer =
                        plan.canApprove && plan.source != Plan.Source.Parked && delivery !is Delivery.Answering
                    val choices =
                        buildList {
                            if (canOffer) add(AboveChoice(label, R.drawable.ic_above_tick, onClick = onApprove))
                            add(AboveChoice(newChat, R.drawable.ic_above_chat) { onAnswer(Answer.ImplementInNewChat) })
                        }
                    ButtonAndSplit(reject) {
                        SplitButton(label, onApprove, choices, menu, it, plan.canApprove, true)
                    }
                }
            }
        }
    }
}

private val Answer.words: String?
    get() =
        when (this) {
            is Answer.Approve -> note
            is Answer.Reject -> change
            else -> null
        }

/** A small button at the end of a title. The [isLast] one stands nearer to the corner than anything else. */
@Composable
internal fun TitleButton(
    @DrawableRes icon: Int,
    label: String,
    onClick: () -> Unit,
    isLast: Boolean = false,
) {
    Box(
        Modifier.size(if (isLast) 28.dp else 36.dp, 28.dp).wrapContentSize(Alignment.CenterStart, unbounded = true),
    ) { PlainIconButton(icon, label, onClick, height = 28.dp) }
}
