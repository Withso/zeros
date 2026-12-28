package build.zeros.core.send

import build.zeros.core.CloudFailure
import build.zeros.core.chat.CutHistory

/** A send already leaving this phone can arrive before the edit. Never adopt another device's receipt. */
internal fun CutHistory.atSend(
    receipts: List<PromptReceipt>,
    tail: List<String>,
    mine: Set<String>,
    shown: Set<String>,
): CutHistory {
    val before = sequence ?: receipts.lastOrNull { it.userMessageId in visible }?.sequence ?: 0
    val newer = receipts.filter { it.sequence > before }
    val own = newer.mapTo(mutableSetOf()) { it.userMessageId }
    if (own.any { it !in mine || it !in shown }) {
        throw CloudFailure(CloudFailure.Reason.Refused, code = "CHAT_HISTORY_CHANGED")
    }
    // Only extend the tail across the exact local messages, never across an unrelated append.
    val anchor = tail.indexOf(lastMsgId)
    val end = if (anchor >= 0 && tail.drop(anchor + 1).all { it in own }) tail.last() else lastMsgId
    return copy(lastMsgId = end, sequence = newer.lastOrNull()?.sequence ?: before, visible = emptySet())
}
