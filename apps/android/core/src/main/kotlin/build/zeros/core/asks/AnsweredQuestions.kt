package build.zeros.core.asks

import build.zeros.core.chat.Message
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

@Serializable
public data class PlanResult(
    val approved: Boolean,
    val replyId: String? = null,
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

    /** What a step was allowed or not. The server forgets that as soon as the step itself has a result. */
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
    /** A Codex reply is evidence only when it belongs to the recorded decision. */
    public fun read(
        message: Message,
        reply: Message? = null,
        result: PlanResult? = null,
    ): Answered? {
        val row = message.fields
        return when (message.kind) {
            "tool" -> {
                val outcome =
                    when (message.permission?.text("state")) {
                        "allowed" -> Answered.Outcome.Yes
                        "denied" -> Answered.Outcome.No
                        "waiting" -> return null
                        else -> null
                    }
                val reason = message.result?.text("reason")
                if (reason == "parked") return null
                val decision = stopped(Ending.fromResult(reason)) ?: outcome
                val text = row.planText
                if (decision != null && text != null) {
                    return Answered.PlanReview(decision, headline(text), text)
                }
                val questions = questions(row)
                if (questions != null) return decision?.let { questions.copy(outcome = it) } ?: questions
                decision?.let { Answered.Permission(it) } ?: plan(row) ?: permission(row)
            }

            "text" -> {
                if (!row.isCodexPlan) return null
                // A server replyId identifies the winning envelope. Only a local result names a follow-up message.
                val reason = message.result?.text("reason")
                if (reason != null && reason != "answered") return null
                val outcome =
                    when (message.permission?.text("state")) {
                        "allowed" -> {
                            Answered.Outcome.Yes
                        }

                        "denied" -> {
                            Answered.Outcome.No
                        }

                        "waiting" -> {
                            return null
                        }

                        else -> {
                            if (result == null || (result.replyId != null && result.replyId != reply?.id)) return null
                            if (result.approved) Answered.Outcome.Yes else Answered.Outcome.No
                        }
                    }
                val text = row.text("text").orEmpty()
                Answered.PlanReview(outcome, headline(text), text)
            }

            else -> {
                null
            }
        }
    }

    private fun questions(row: JsonObject): Answered.Questions? {
        val stamp = row.child("rawOutput")?.child("zerosQuestion") ?: return null
        val asked = row.child("rawInput")?.children("questions").orEmpty()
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
