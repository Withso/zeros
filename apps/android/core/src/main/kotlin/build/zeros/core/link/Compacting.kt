package build.zeros.core.link

import build.zeros.core.CloudFailure
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.UUID
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/**
 * Has the agent of a session sum up what was said, which makes room for more. The chat itself shows how that goes.
 * The workspace answers only when it refuses, so this waits for that until [begins] returns, at most [patience].
 * Throws [CloudFailure].
 */
public suspend fun WorkspaceLink.compact(
    chatId: String,
    agentId: String,
    patience: Duration = 10.seconds,
    begins: suspend () -> Unit,
) {
    val session =
        mapOf(
            "agentId" to JsonPrimitive(agentId),
            "chatId" to JsonPrimitive(chatId),
            "adoptOnly" to JsonPrimitive(true),
        )
    // What the workspace calls the session changes when its process starts again.
    val loaded = ask(LinkProtocol.LOAD, JsonObject(session)) as? JsonObject
    val sessionId = loaded?.text("sessionId") ?: throw CloudFailure(CloudFailure.Reason.Unreadable)
    val names = mapOf("agentId" to agentId, "sessionId" to sessionId, "executionId" to loaded.text("executionId"))
    val request = UUID.randomUUID().toString()
    val fields = (names + ("id" to request)).mapNotNull { (name, id) -> id?.let { name to JsonPrimitive(it) } }.toMap()
    val refusal = frames.filter { it.type == LinkProtocol.AGENT_FAILED && it.fields.text("requestId") == request }
    val answers =
        merge(
            refusal,
            flow<LinkFrame?> {
                send("AGENT_COMPACT", JsonObject(fields))
                begins()
                emit(null)
            },
        )
    val refused = withTimeoutOrNull(patience) { answers.first() } ?: return
    throw CloudFailure(CloudFailure.Reason.Refused, code = refused.fields.text("code"))
}
