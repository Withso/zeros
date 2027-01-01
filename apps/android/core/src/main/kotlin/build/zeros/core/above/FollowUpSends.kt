package build.zeros.core.above

import build.zeros.core.AgentId
import build.zeros.core.asks.FollowUp
import build.zeros.core.asks.FollowUps
import build.zeros.core.asks.Plan
import build.zeros.core.asks.PlanResult
import build.zeros.core.known
import build.zeros.core.send.ChatSender
import build.zeros.core.send.MessageContent
import build.zeros.core.send.PermissionMode
import build.zeros.core.send.PlanDecision
import build.zeros.core.send.PlanReview
import build.zeros.core.send.PromptState
import build.zeros.core.send.SendOptions
import build.zeros.core.send.SendPlace
import build.zeros.core.send.SendResult
import build.zeros.core.send.SendState
import build.zeros.core.send.WaitReason

/** Sends as messages of the person what the live link can't carry. */
internal class FollowUpSends(
    private val chatId: String,
    private val sender: ChatSender,
    private val putAway: KeptPutAway,
    /** What the next message of [AgentId] runs with, or one that joins the turn. */
    private val options: (AgentId?, joinsTurn: Boolean) -> SendOptions?,
    /** True if the original card is still holding this answer for retry. */
    private val keepForRetry: (followUpId: String) -> Boolean,
    /** Nothing else keeps these words. */
    private val returned: (text: String) -> Unit,
) {
    /** The decisions whose card is still there, and that has their words. */
    private val given = HashSet<String>()

    /** By follow-up, as the queue last had them. */
    private var queued = emptyMap<String, QueuedDecision>()

    fun hasCard(followUp: FollowUp) {
        given += followUp.id
    }

    /** The person left the session. */
    fun leave(): Unit = given.clear()

    /** [agent] is the one that asked. */
    suspend fun send(
        followUp: FollowUp.Message,
        agent: AgentId?,
    ) {
        val mode =
            when (followUp.mode) {
                FollowUp.Mode.Unchanged -> null
                FollowUp.Mode.Plan -> PermissionMode.Plan
                FollowUp.Mode.FullAccess -> PermissionMode.FullAccess
            }
        val options = options(agent, followUp.joinsTurn)?.copy(permissionMode = mode)
        if (followUp.joinsTurn) {
            val isSaved =
                options != null && send(MessageContent(followUp.text), options, SendPlace.ThisTurn, id = followUp.id)
            if (!isSaved) {
                undelivered(followUp.id)
                returned(followUp.text)
            }
        } else {
            val isApproved = mode == PermissionMode.FullAccess
            val words = if (isApproved) followUp.text.removePrefix(FollowUps.CODEX_APPROVED) else followUp.text
            val decision = Decision(followUp.id, followUp.askId, isApproved, words.trim().ifEmpty { null })
            if (options == null) giveUp(decision) else decide(decision, followUp.text, options)
        }
    }

    suspend fun send(followUp: FollowUp.PlanReview) {
        val note =
            followUp.note?.let { note ->
                val options = options(AgentId.Claude, true) ?: SendOptions(AgentId.Claude)
                Decision.Note(note.id, note.text, options.copy(permissionMode = PermissionMode.FullAccess))
            }
        decide(
            Decision(followUp.id, followUp.askId, followUp.isApproved, note?.text, note),
            followUp.text,
            SendOptions(AgentId.Claude),
            PlanReview(followUp.planId, if (followUp.isApproved) PlanDecision.Approve else PlanDecision.Reject),
        )
    }

    /** It goes before everything else, because any other message would drop the plan. */
    private suspend fun decide(
        proposed: Decision,
        text: String,
        options: SendOptions,
        review: PlanReview? = null,
    ) {
        val pending = putAway.restored().of(chatId).deciding[proposed.askId]
        val decision = proposed.copy(request = pending?.takeIf { it.id == proposed.id }?.request)
        val others =
            sender.state.value.decisions.filter {
                it.decision.askId == decision.askId &&
                    (it.decision.request == null || it.decision.request == decision.request)
            }
        // One from an earlier start of the app can be on its way.
        if (others.any { !it.isStuck }) return giveUp(decision)
        others.find { it.decision.id == decision.id }?.let { queued ->
            putAway.changeLoaded { it.handedOff(chatId, decision.id) }
            return retry(queued)
        }
        // The person changed the answer that didn't go.
        for (other in others) {
            // Deleting the row can notify the card that the old decision has gone.
            val words = other.decision.words.takeIf { it != decision.words && other.decision.id !in given }
            for (id in listOfNotNull(other.messageId, other.stuckNote)) if (sender.delete(id)) sender.forgetDeleted()
            words?.let(returned)
        }
        val content = decision.mark(MessageContent(text))
        if (send(content, options, SendPlace.First, review, decision.id)) {
            putAway.changeLoaded { it.handedOff(chatId, decision.id) }
        } else {
            giveUp(decision)
        }
    }

    private fun undelivered(id: String) {
        if (!keepForRetry(id)) given -= id
    }

    private fun giveUp(decision: Decision) {
        if (keepForRetry(decision.id)) return
        given -= decision.id
        putAway.changeLoaded { it.handedOff(chatId, decision.id) }
        decision.words?.let(returned)
    }

    suspend fun retry(queued: QueuedDecision) {
        val id = queued.decision.id
        val note = queued.stuckNote
        sender.retry(queued.messageId)
        // It stands behind the decision, so it goes only after that.
        note?.let { sender.retry(it) }
        if (sender.state.value.decisions
                .any { it.decision.id == id && it.isStuck }
        ) {
            undelivered(id)
        }
    }

    /** The server had both and gave both back, because the workspace didn't start. */
    private val QueuedDecision.stuckNote: String?
        get() {
            val id = decision.note?.id ?: return null
            val row =
                sender.state.value.rows
                    .find { id in it.message.earlierIds + it.message.id }
            return row?.takeIf { it.reason is WaitReason.Problem }?.message?.id
        }

    private suspend fun send(
        content: MessageContent,
        options: SendOptions,
        place: SendPlace,
        review: PlanReview? = null,
        id: String,
    ): Boolean = sender.send(content, options, place, review, id) is SendResult.Saved

    /** Follows the decisions through the queue. [shown] are the messages that the session has. */
    suspend fun follow(
        state: SendState,
        shown: Set<String>,
    ) {
        val now = state.decisions.associateBy { it.decision.id }
        val before = queued
        queued = now
        for ((id, last) in before - now.keys) {
            val hasArrived = last.hasArrived || last.messageId in shown
            if (hasArrived) passOn(last, shown, decided = true) else undelivered(id)
        }
        for ((id, next) in now) {
            if (next.hasArrived) {
                // A queued prompt can still come back if the workspace fails to start.
                val status = state.ends.find { it.receipt.userMessageId == next.messageId }
                val decided =
                    status?.begun == true || status?.state?.known in setOf(PromptState.Accepted, PromptState.Completed)
                passOn(next, shown, decided)
            }
            if (next.isStuck && before[id]?.isStuck != true) undelivered(id)
        }
    }

    private suspend fun passOn(
        queued: QueuedDecision,
        shown: Set<String>,
        decided: Boolean,
    ) {
        val decision = queued.decision
        // Codex uses the message ID. A parked review is identified by the permission ID in its tool row.
        val plan = decision.askId.removePrefix(Plan.MESSAGE)
        val pending = decision.askId.takeIf { decided && queued.messageId !in shown }
        val result = PlanResult(decision.isApproved, queued.messageId, pending)
        putAway.change { it.withResult(chatId, plan, result) }
        val note = decision.note ?: return
        if (note.id in putAway.restored().of(chatId).notes) return
        val isSaved = send(MessageContent(note.text), note.options, SendPlace.ThisTurn, id = note.id)
        putAway.change { it.withNote(chatId, note.id) }
        if (!isSaved) returned(note.text)
    }
}
