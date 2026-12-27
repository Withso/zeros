package build.zeros.core.link

import build.zeros.core.CloudFailure
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.time.Duration.Companion.seconds

/**
 * Takes a message and all after it out of a session, for everyone, and ends what its agent does. The files stay as they
 * are. A message that isn't there any more takes nothing with it. Throws [CloudFailure].
 */
internal suspend fun WorkspaceLink.takeOut(
    chatId: String,
    messageId: String,
) {
    val message = mapOf("chatId" to JsonPrimitive(chatId), "fromMsgId" to JsonPrimitive(messageId))
    // The workspace waits for the end of the agent first.
    request("messages.truncateFrom", JsonObject(message), timeout = 30.seconds)
}
