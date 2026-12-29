package build.zeros.core.asks

/** What has to be sent in the ordinary way for an answer to count, because the live link can't carry it. */
public sealed interface FollowUp {
    /** A UUID that stays the same when it is given out again after [AskSession.undelivered]. */
    public val id: String
    public val askId: String

    /** An ordinary message of the person. */
    public data class Message(
        override val id: String,
        override val askId: String,
        val text: String,
        val mode: Mode,
        /** The agent works right now and should hear it at once. Without a turn that runs it is just the next message. */
        val joinsTurn: Boolean,
    ) : FollowUp

    /** A prompt with `planReview` and [text] as its one part. It carries neither a model nor a mode. */
    public data class PlanReview(
        override val id: String,
        override val askId: String,
        val planId: String,
        val isApproved: Boolean,
        val text: String,
        /** Goes after it, and only when the server took it: without the yes it would be read as another task. */
        val note: Message?,
    ) : FollowUp

    /** A new session in the same workspace that starts with [text] and the plan as the file [fileName]. */
    public data class NewChat(
        override val id: String,
        override val askId: String,
        val text: String,
        val fileName: String,
        val plan: String,
    ) : FollowUp

    /** What the agent may do when the message starts a turn. */
    public enum class Mode {
        /** As the session is. */
        Unchanged,
        Plan,
        FullAccess,
    }
}

/** Builds them with the Mac's words. The agent reads these, so they aren't translated. */
internal class FollowUps(
    private val newId: () -> String,
) {
    /** An agent that goes on without the answer doesn't hear it over the link. */
    fun after(
        ask: Question,
        answer: Answer.Picks,
    ): FollowUp {
        val lines = ask.told(answer.picks).map { (prompt, value) -> "- $prompt → $value" }
        val text = (listOf("Answering your question(s):") + lines).joinToString("\n")
        return message(ask, text, FollowUp.Mode.Unchanged, joinsTurn = true)
    }

    /** What is left to send after a live plan took [answer]. */
    fun after(
        ask: Plan,
        answer: Answer,
    ): FollowUp? {
        val mode = if (answer is Answer.Approve) FollowUp.Mode.FullAccess else FollowUp.Mode.Plan
        return answer.words?.let { message(ask, it, mode, joinsTurn = true) }
    }

    /** What decides a plan that no agent waits with. Null for a no that needs no words. */
    fun decision(
        ask: Plan,
        answer: Answer,
    ): FollowUp? {
        val words = answer.words
        val isApproved = answer is Answer.Approve
        return when {
            // Any other message drops a parked plan, and Codex just plans again.
            !isApproved && words != null -> {
                message(ask, words, FollowUp.Mode.Plan, joinsTurn = false)
            }

            ask.source == Plan.Source.Codex -> {
                val text = listOfNotNull(CODEX_APPROVED, words).joinToString("\n\n")
                message(ask, text, FollowUp.Mode.FullAccess, joinsTurn = false).takeIf { isApproved }
            }

            else -> {
                FollowUp.PlanReview(
                    id = newId(),
                    askId = ask.id,
                    planId = ask.id.removePrefix(AskFrame.PERMISSION),
                    isApproved = isApproved,
                    text = if (isApproved) "Approved the plan" else "Rejected the plan",
                    note = words?.let { message(ask, it, FollowUp.Mode.FullAccess, joinsTurn = true) },
                )
            }
        }
    }

    fun newChat(ask: Plan): FollowUp =
        FollowUp.NewChat(newId(), ask.id, "Implement the attached approved plan.", "plan.md", ask.text)

    private fun message(
        ask: Ask,
        text: String,
        mode: FollowUp.Mode,
        joinsTurn: Boolean,
    ) = FollowUp.Message(newId(), ask.id, text, mode, joinsTurn)

    companion object {
        const val CODEX_APPROVED = "Implement the approved plan."
    }
}
