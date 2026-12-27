package build.zeros.core.asks

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** What the person says to an [Ask]. */
public sealed interface Answer {
    /** To every item of a [Question], by its id. */
    public data class Picks(
        val picks: Map<String, Pick>,
    ) : Answer

    /** To a [Form], by field. */
    public data class Values(
        val values: Map<String, FieldValue>,
    ) : Answer

    /** To an [Approval]. */
    public data class Choose(
        val choice: Approval.Choice,
    ) : Answer

    /** A no to a [Question] or a [Form] that takes one. */
    public data object Decline : Answer

    /** Waves a [Question] or a [Form] away, so the agent goes on without it. */
    public data object Dismiss : Answer

    /** A yes to a [Plan], with words for the agent to go by. */
    public data class Approve(
        val note: String? = null,
    ) : Answer

    /** A no to a [Plan], with what to change. */
    public data class Reject(
        val change: String? = null,
    ) : Answer

    /** Takes a [Plan] to a new session. The plan itself goes on waiting. */
    public data object ImplementInNewChat : Answer
}

/** What the person wrote in the message field for [answer]. Null without words, and without those that are a secret. */
internal fun Ask.wordsIn(answer: Answer): String? =
    when (answer) {
        is Answer.Approve -> {
            answer.note
        }

        is Answer.Reject -> {
            answer.change
        }

        is Answer.Picks -> {
            (this as? Question)
                ?.items
                .orEmpty()
                .filterNot { it.isSecret }
                .mapNotNull { item ->
                    answer.picks[item.id]?.words?.takeIf { it.isNotBlank() && it != item.suggestion }
                }.joinToString("\n")
        }

        is Answer.Values, is Answer.Choose, Answer.Decline, Answer.Dismiss, Answer.ImplementInNewChat -> {
            null
        }
    }?.takeIf { it.isNotBlank() }

/** Whether [answer] is one that this can be answered with. */
public fun Ask.takes(answer: Answer): Boolean =
    when (this) {
        is Question -> {
            when (answer) {
                is Answer.Picks -> replies(answer) != null
                Answer.Decline -> canDecline
                else -> answer == Answer.Dismiss
            }
        }

        is Form -> {
            when (answer) {
                is Answer.Values -> replies(answer.values) != null
                else -> answer == Answer.Decline || answer == Answer.Dismiss
            }
        }

        is Approval -> {
            answer is Answer.Choose && (answer.choice == deny || answer.choice in choices)
        }

        is Plan -> {
            when (answer) {
                is Answer.Approve -> canApprove
                is Answer.Reject -> canReject || answer.words != null
                else -> answer == Answer.ImplementInNewChat && text.isNotBlank()
            }
        }

        is OnlyOnMac, is Unknown -> {
            false
        }
    }

internal val Answer.words: String?
    get() =
        when (this) {
            is Answer.Approve -> note
            is Answer.Reject -> change
            else -> null
        }?.trim()?.takeIf { it.isNotEmpty() }

/** The text of [picks] as the transcript will show it, so without a secret. */
internal fun Question.told(picks: Map<String, Pick>): List<Pair<String, String>> =
    items.map { item ->
        val reply = picks[item.id]?.let(item::reply)
        val labels = item.options.filter { it.id in reply?.options.orEmpty() }.map { it.label }
        item.prompt to if (item.isSecret) SECRET else (labels + listOfNotNull(reply?.words)).joinToString()
    }

/** What stands in the transcript for a secret. */
internal const val SECRET = "(secret answer hidden)"

private fun Question.replies(answer: Answer.Picks): List<Reply>? =
    items.map { it.reply(answer.picks[it.id] ?: return null) ?: return null }

/** Where the answer to one ask goes. The server takes it only with all of [names]. */
internal sealed class Route(
    val type: String,
    private val names: Map<String, String?>,
) {
    /** The server looks at the text of [response] when an answer comes again, so a retry has to have the same one. */
    fun fields(response: JsonObject): JsonObject =
        buildJsonObject {
            for ((name, value) in names) value?.let { put(name, it) }
            put("response", response)
        }

    /** Null for an answer that [ask] doesn't take. */
    abstract fun response(
        ask: Ask,
        answer: Answer,
    ): JsonObject?

    class OfQuestion(
        chatId: String,
        executionId: String,
        questionId: String,
        nativeRequestId: String?,
        /** The one item of an approval that comes as a question. */
        private val approvalId: String?,
    ) : Route(
            "AGENT_QUESTION_RESPONSE",
            mapOf(
                "chatId" to chatId,
                "executionId" to executionId,
                "questionId" to questionId,
                "nativeRequestId" to nativeRequestId,
            ),
        ) {
        override fun response(
            ask: Ask,
            answer: Answer,
        ): JsonObject? {
            if (!ask.takes(answer)) return null
            return when (answer) {
                is Answer.Picks -> (ask as? Question)?.replies(answer)?.let(::answered)
                is Answer.Values -> (ask as? Form)?.replies(answer.values)?.let(::answered)
                is Answer.Choose -> approved(answer.choice.optionId)
                Answer.Decline -> outcome("declined")
                Answer.Dismiss -> outcome("dismissed")
                else -> null
            }
        }

        private fun approved(optionId: String?): JsonObject? =
            when {
                optionId == null -> outcome("declined")
                approvalId == null -> null
                else -> answered(listOf(Reply(approvalId, listOf(optionId), null)))
            }
    }

    class OfPermission(
        chatId: String,
        executionId: String,
        permissionId: String,
        /** What answers a plan. */
        private val yes: String?,
        private val no: String?,
    ) : Route(
            "AGENT_PERMISSION_RESPONSE",
            mapOf("chatId" to chatId, "executionId" to executionId, "permissionId" to permissionId),
        ) {
        override fun response(
            ask: Ask,
            answer: Answer,
        ): JsonObject? {
            if (!ask.takes(answer)) return null
            return when (answer) {
                is Answer.Choose -> selected(answer.choice.optionId)
                is Answer.Approve -> yes?.let(::selected)
                is Answer.Reject -> selected(no)
                else -> null
            }
        }

        /** The server takes a no that it didn't offer, too. */
        private fun selected(optionId: String?): JsonObject =
            if (optionId == null) outcome("cancelled") else outcome("selected") { put("optionId", optionId) }
    }

    protected fun outcome(
        name: String,
        more: JsonObjectBuilder.() -> Unit = {},
    ): JsonObject =
        buildJsonObject {
            putJsonObject("outcome") {
                put("outcome", name)
                more()
            }
        }

    protected fun answered(replies: List<Reply>): JsonObject =
        outcome("answered") {
            putJsonArray("answers") {
                for (reply in replies) {
                    addJsonObject {
                        put("questionId", reply.questionId)
                        putJsonArray("selectedOptionIds") { reply.options.forEach { add(it) } }
                        reply.words?.let { put("freeText", it) }
                    }
                }
            }
        }
}
