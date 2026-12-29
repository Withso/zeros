package build.zeros.core.asks

import build.zeros.core.chat.Message
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

@Serializable
public data class PlanResult(
    val approved: Boolean,
    val replyId: String? = null,
    /** The original ask stays closed until history includes the accepted prompt. */
    internal val pendingAskId: String? = null,
)

/** What was asked and how it ended, as the transcript keeps it. */
public sealed interface Answered {
    public data class Questions(
        val outcome: Outcome,
        val items: List<Item>,
    ) : Answered {
        public data class Item(
            val question: String,
            /** Null without an answer, and for a secret. */
            val answer: String?,
            val isSecret: Boolean,
        )
    }

    /** What the person decided, independently of the tool output. */
    public data class Permission(
        val outcome: Outcome,
    ) : Answered

    public data class PlanReview(
        val outcome: Outcome,
        /** The first heading of the plan. */
        val title: String?,
        /** Markdown. */
        val text: String,
    ) : Answered

    public enum class Outcome {
        /** The questions were answered, or the person said yes. */
        Yes,

        /** The person said no. */
        No,

        /** The person waved it away. */
        Dismissed,

        /** Nobody answered in time. */
        NoTime,

        /** The turn or the workspace stopped, or a new message came instead of an answer. */
        Stopped,
    }
}

/** Reads what was asked and answered from the messages of a session. */
public object AnsweredQuestions {
    /** A recorded server outcome takes precedence over the phone's decision. */
    public fun read(
        message: Message,
        reply: Message? = null,
        result: PlanResult? = null,
    ): Answered? {
        val row = message.fields
        val reason = message.result?.text("reason")
        val permission = message.permission?.text("state")
        val outcome =
            when (permission) {
                "allowed" -> Answered.Outcome.Yes
                "denied" -> Answered.Outcome.No
                else -> null
            }
        val local =
            when {
                result == null -> null
                result.pendingAskId == null && result.replyId != null && result.replyId != reply?.id -> null
                result.approved -> Answered.Outcome.Yes
                else -> Answered.Outcome.No
            }
        return when (message.kind) {
            "tool" -> {
                val ending = stopped(Ending.fromResult(reason))
                val decision = ending ?: outcome
                val text = row.planText
                if (decision != null && text != null) {
                    return Answered.PlanReview(decision, headline(text), text)
                }
                if (reason == "parked" || permission == "waiting" ||
                    (text != null && row.text("status") == "pending")
                ) {
                    if (text == null || local == null) return null
                    return Answered.PlanReview(local, headline(text), text)
                }
                val questions = questions(row, ending)
                if (questions != null) return decision?.let { questions.copy(outcome = it) } ?: questions
                decision?.let { Answered.Permission(it) } ?: plan(row) ?: permission(row)
            }

            "text" -> {
                if (!row.isCodexPlan || (reason != null && reason != "answered")) return null
                val text = row.text("text").orEmpty()
                Answered.PlanReview(outcome ?: local ?: return null, headline(text), text)
            }

            else -> {
                null
            }
        }
    }

    private fun questions(
        row: JsonObject,
        ending: Answered.Outcome?,
    ): Answered.Questions? {
        val asked = row.child("rawInput")?.children("questions").orEmpty()
        if (ending != null && row.text("toolKind") == "question" && asked.isNotEmpty()) {
            return Answered.Questions(ending, asked.map { item(it, null) })
        }
        val stamp = row.child("rawOutput")?.child("zerosQuestion") ?: return null
        val outcome =
            when (stamp.text("outcome")) {
                "answered" -> Answered.Outcome.Yes
                "declined" -> Answered.Outcome.No
                "skipped" -> stopped(Ending.of(row)) ?: Answered.Outcome.Dismissed
                else -> return null
            }
        val answers = stamp.children("answers")
        // They stand in the order of the questions.
        val count = maxOf(asked.size, answers.size)
        return Answered.Questions(outcome, (0 until count).map { item(asked.getOrNull(it), answers.getOrNull(it)) })
    }

    private fun item(
        asked: JsonObject?,
        answer: JsonObject?,
    ): Answered.Questions.Item {
        val value = answer?.text("value")
        val isSecret = asked?.flag("secret") == true || value == SECRET
        val question =
            asked?.child("mcpField")?.words("label")
                ?: answer?.words("prompt")
                ?: asked?.words("prompt")
                ?: asked?.words("question")
        return Answered.Questions.Item(
            question = question.orEmpty(),
            answer = value?.takeUnless { isSecret || it == NO_ANSWER }?.let { shown(it, asked) },
            isSecret = isSecret,
        )
    }

    /** The words of [value] as the card had them. Null for a field that was left empty. */
    private fun shown(
        value: String,
        asked: JsonObject?,
    ): String? {
        val options = asked?.children("options").orEmpty()
        return when {
            value == EMPTY -> ""
            options.any { it.text("id") == Form.OMITTED && it.text("label") == value } -> null
            else -> options.mapNotNull { it.words("label") }.fold(value) { all, it -> all.replace(it, it.plainLabel) }
        }
    }

    private fun plan(row: JsonObject): Answered.PlanReview? {
        val text = row.planText ?: return null
        val outcome =
            when (row.text("status")) {
                "completed" -> stopped(Ending.of(row)) ?: Answered.Outcome.Yes
                "failed" -> stopped(Ending.of(row)) ?: permission(row)?.outcome ?: return null
                else -> return null
            }
        return Answered.PlanReview(outcome, headline(text), text)
    }

    private fun permission(row: JsonObject): Answered.Permission? {
        val output = row.child("rawOutput")?.takeIf { OWN_FIELDS.containsAll(it.keys) } ?: return null
        val outcome =
            when {
                output.text("zerosInputDismissal") != null -> stopped(Ending.of(row)) ?: Answered.Outcome.Stopped
                output.text("message") == "Approved" -> Answered.Outcome.Yes
                output.text("message") == "Denied" -> Answered.Outcome.No
                else -> return null
            }
        return Answered.Permission(outcome)
    }

    private fun stopped(ending: Ending?): Answered.Outcome? =
        when (ending) {
            Ending.NoTime -> Answered.Outcome.NoTime
            Ending.TurnStopped, Ending.WorkspaceStopped, Ending.Unknown -> Answered.Outcome.Stopped
            Ending.Answered, null -> null
        }

    private fun headline(markdown: String): String? {
        val lines = markdown.lineSequence().map { it.trim() }.filter { it.isNotEmpty() }
        val line = lines.firstOrNull { HEADING.containsMatchIn(it) } ?: lines.firstOrNull()
        return line?.replace(HEADING, "")?.trimEnd('#', ' ')?.takeIf { it.isNotEmpty() }
    }

    private const val NO_ANSWER = "(no answer)"
    private const val EMPTY = "(empty string)"
    private val HEADING = Regex("^#{1,6} +")

    /** All that the server itself writes. A tool can say `Approved` too. */
    private val OWN_FIELDS = setOf("message", "zerosInputDismissal", AskFrame.PLAN_REVIEW)
}
