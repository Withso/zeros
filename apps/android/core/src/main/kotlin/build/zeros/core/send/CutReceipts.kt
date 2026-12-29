package build.zeros.core.send

import build.zeros.core.CloudFailure
import build.zeros.core.chat.CutHistory
import build.zeros.core.link.CutRow

/** A send already leaving this phone can arrive before the edit. Never adopt another device's receipt. */
internal fun CutHistory.atSend(
    receipts: List<PromptReceipt>,
    tail: List<CutRow>,
    mine: Set<String>,
    shown: Set<String>,
): CutHistory {
    val before = sequence ?: receipts.lastOrNull { it.userMessageId in visible }?.sequence ?: 0
    val newer = receipts.filter { it.sequence > before }
    val own = newer.mapTo(mutableSetOf()) { it.userMessageId }
    if (own.any { it !in mine || it !in shown }) {
        throw CloudFailure(CloudFailure.Reason.Refused, code = "CHAT_HISTORY_CHANGED")
    }
    val anchor = tail.indexOfFirst { it.id == lastMsgId }
    var end = lastMsgId
    for (row in tail.drop(anchor + 1)) {
        if (row.byPerson == false) continue
        // Beyond the window, only a newer receipt proves that a local row came after the anchor.
        if (row.byPerson == null || (anchor < 0 && row.id !in own)) break
        if (row.id !in mine || row.id !in shown) {
            throw CloudFailure(CloudFailure.Reason.Refused, code = "CHAT_HISTORY_CHANGED")
        }
        end = row.id
    }
    return copy(lastMsgId = end, sequence = newer.lastOrNull()?.sequence ?: before, visible = emptySet())
}
