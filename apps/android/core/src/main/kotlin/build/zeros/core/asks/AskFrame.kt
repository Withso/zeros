package build.zeros.core.asks

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.link.LinkFrame
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Instant

/** What the link brings that matters for asks. Any other frame is skipped, and none ever throws. */
internal sealed interface AskFrame {
    class Asked(
        val ask: Ask,
        /** Null for one that can't be answered from here. */
        val route: Route?,
        /** The same for one question of the agent, whatever [Ask.id] it comes with. */
        val nativeRequestId: String?,
        val toolCallId: String?,
    ) : AskFrame

    class Settled(
        val askId: String,
        /** Null where the frame doesn't say it. */
        val ending: Ending?,
    ) : AskFrame

    class Turn(
        val id: String,
        val actor: String?,
        val running: Boolean,
    ) : AskFrame

    /** A step of the agent changed. */
    class Step(
        val toolCallId: String,
        val ending: Ending?,
        /** The plan was kept and waits on without the agent. */
        val isParked: Boolean,
        val changes: List<FileChange>,
    ) : AskFrame

    /** The link opened, or another worker took over. Nothing from before counts until it comes again. */
    class Ready(
        val takesPlanReviews: Boolean,
    ) : AskFrame

    /** What waits in this session follows. */
    data object Loaded : AskFrame

    companion object {
        const val QUESTION = "question:"
        const val PERMISSION = "permission:"
        private const val PLAN_REVIEWS = "plan-review-v1"

        /** What concerns the session [chatId]. [changesOf] gives the changes that a step came with earlier. */
        fun of(
            frame: LinkFrame,
            chatId: String,
            now: Instant,
            changesOf: (String) -> List<FileChange>,
        ): AskFrame? {
            val fields = frame.fields
            val chat = fields.text("chatId")
            return when (frame.type) {
                "AGENT_QUESTION_REQUEST" -> {
                    if (chat == chatId) QuestionReader(fields, chatId, now).read() else null
                }

                "AGENT_PERMISSION_REQUEST" -> {
                    if (chat == chatId) PermissionReader(fields, chatId, changesOf).read() else null
                }

                "AGENT_QUESTION_SETTLED" -> {
                    if (chat != null && chat != chatId) return null
                    val outcome = fields.child("outcome")?.text("outcome")
                    val ending = Ending.Answered.takeIf { outcome == "answered" || outcome == "declined" }
                    fields.words("questionId")?.let { Settled(QUESTION + it, ending) }
                }

                "AGENT_PERMISSION_SETTLED" -> {
                    if (chat != null && chat != chatId) return null
                    fields.words("permissionId")?.let { Settled(PERMISSION + it, null) }
                }

                "AGENT_SESSION_UPDATE" -> {
                    if (chat != null && chat != chatId) return null
                    val update = frame.update ?: return null
                    if (chat == chatId && update.text("sessionUpdate") == "turn_state") {
                        Turn(
                            update.words("turnId") ?: return null,
                            update.words("actingUserId"),
                            update.text("state") == "running",
                        )
                    } else {
                        step(update)
                    }
                }

                "AGENT_SESSION_LOADED" -> {
                    Loaded.takeIf { chat == chatId }
                }

                "ENGINE_READY" -> {
                    Ready(PLAN_REVIEWS in fields.texts("capabilities"))
                }

                else -> {
                    null
                }
            }
        }

        private fun step(update: JsonObject?): Step? {
            val kind = update?.text("sessionUpdate")
            if (kind != "tool_call" && kind != "tool_call_update") return null
            return Step(
                toolCallId = update.words("toolCallId") ?: return null,
                ending = Ending.of(update),
                isParked = update.child("rawOutput")?.text(PLAN_REVIEW) != null && update.text("status") == "pending",
                changes = codexChanges(update),
            )
        }

        const val PLAN_REVIEW = "zerosPlanReview"

        /** The files of a Codex patch, from its step in the session. */
        fun codexChanges(step: JsonObject): List<FileChange> =
            step
                .child("rawInput")
                ?.children("changes")
                .orEmpty()
                .mapNotNull(FileChange::ofCodex)

        fun agent(value: JsonElement?): ServerValue<AgentId>? =
            (value as? JsonPrimitive)?.takeIf { it.isString }?.let { WireJson.decodeFromJsonElement(AGENT, it) }

        val AGENT = ServerValue.serializer(AgentId.serializer())
    }
}
