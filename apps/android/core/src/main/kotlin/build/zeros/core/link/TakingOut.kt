package build.zeros.core.link

import build.zeros.core.CloudFailure
import build.zeros.core.chat.CutHistory
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import kotlin.time.Duration.Companion.seconds

/** Ask on the very socket that will make the cut, including when this edit waited through a restart. */
private suspend fun LinkSocket.canCheckHistory(chatId: String): Boolean {
    val window =
        buildJsonObject {
            put("op", LinkProtocol.WINDOW)
            putJsonObject("params") {
                put("chatId", chatId)
                put("limit", 1)
                put("maxBytes", 64 * 1024)
            }
        }
    return try {
        val reply =
            ask(LinkProtocol.OPERATION, window, 10.seconds) as? JsonObject
                ?: throw CloudFailure(CloudFailure.Reason.Unreadable)
        reply["cutRevision"] == JsonPrimitive(true)
    } catch (failure: CloudFailure) {
        if (failure.code != "CLOUD_V2_UNSUPPORTED") throw failure
        false
    }
}

/** A missing target removes nothing. The caller can still submit the replacement after a lost reply. */
internal suspend fun WorkspaceConnection.takeOut(
    chatId: String,
    messageId: String,
    history: CutHistory?,
    check: suspend (guarded: Boolean) -> Boolean,
): Boolean =
    withSocket { link ->
        suspend fun cut(expected: CutHistory?): Boolean {
            val message =
                buildJsonObject {
                    put("op", "messages.truncateFrom")
                    putJsonObject("params") {
                        put("chatId", chatId)
                        put("fromMsgId", messageId)
                        if (expected != null) {
                            putJsonObject("expectedHistory") {
                                put("revision", expected.revision)
                                put("lastMsgId", expected.lastMsgId)
                            }
                        }
                    }
                }
            if (!check(expected != null)) return false
            link.ask(LinkProtocol.OPERATION, message, timeout = 30.seconds)
            return true
        }

        if (link.canCheckHistory(chatId)) {
            if (history == null) throw CloudFailure(CloudFailure.Reason.Refused, code = "CHAT_HISTORY_CHANGED")
            try {
                return@withSocket cut(history)
            } catch (failure: CloudFailure) {
                // Only an explicit lack of support permits a legacy cut after another read.
                if (failure.code != "CLOUD_V2_UNSUPPORTED") throw failure
            }
        }
        cut(null)
    }
