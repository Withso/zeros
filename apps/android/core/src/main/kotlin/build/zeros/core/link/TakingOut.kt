package build.zeros.core.link

import build.zeros.core.CloudFailure
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import kotlin.time.Duration.Companion.seconds

/**
 * Takes a message and all after it out of a session, for everyone, and ends what its agent does. The files stay as they
 * are. A message that isn't there any more takes nothing with it. Throws [CloudFailure].
 */
internal suspend fun WorkspaceConnection.takeOut(
    chatId: String,
    messageId: String,
    expectedRevision: Long,
    check: suspend () -> Boolean,
): Boolean {
    val message =
        buildJsonObject {
            put("op", "messages.truncateFrom")
            putJsonObject("params") {
                put("chatId", chatId)
                put("fromMsgId", messageId)
                put("expectedRevision", expectedRevision)
            }
        }
    return withSocket { link ->
        if (!check()) return@withSocket false
        // The workspace waits for the end of the agent first.
        link.ask(LinkProtocol.OPERATION, message, timeout = 30.seconds)
        true
    }
}
