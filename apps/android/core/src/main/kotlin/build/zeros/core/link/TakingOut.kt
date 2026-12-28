package build.zeros.core.link

import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import build.zeros.core.chat.CutHistory
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import kotlin.time.Duration.Companion.seconds

/** A large text row can arrive as a stub. Only the worker knows who wrote it. */
internal class CutRow(
    val id: String,
    val byPerson: Boolean?,
)

internal class CutRequest(
    val frozen: CutHistory?,
    val prepare: suspend (tail: List<CutRow>) -> CutHistory?,
)

/** Ask on the very socket that will make the cut, including when this edit waited through a restart. */
private suspend fun LinkSocket.cutWindow(chatId: String): List<CutRow>? {
    val window =
        buildJsonObject {
            put("op", LinkProtocol.WINDOW)
            putJsonObject("params") {
                put("chatId", chatId)
                put("limit", 40)
                put("maxBytes", 64 * 1024)
            }
        }
    return try {
        val reply =
            ask(LinkProtocol.OPERATION, window, 10.seconds) as? JsonObject
                ?: throw CloudFailure(CloudFailure.Reason.Unreadable)
        if (reply["cutRevision"] != JsonPrimitive(true)) return null
        (reply["messages"] as? JsonArray)
            ?.map { row ->
                val id = (row as? JsonObject)?.text("msgId") ?: throw CloudFailure(CloudFailure.Reason.Unreadable)
                CutRow(id, if (row.text("kind") == "text") row.userText() else false)
            }.orEmpty()
    } catch (failure: CloudFailure) {
        if (failure.code != "CLOUD_V2_UNSUPPORTED") throw failure
        null
    }
}

private fun JsonObject.userText(): Boolean? {
    val payload = text("payload") ?: return null
    return try {
        (WireJson.parseToJsonElement(payload) as? JsonObject)?.text("role")?.let { it == "user" }
    } catch (_: SerializationException) {
        null
    }
}

/** A missing target removes nothing. The caller can still submit the replacement after a lost reply. */
internal suspend fun WorkspaceConnection.takeOut(
    chatId: String,
    messageId: String,
    history: CutRequest,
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
                                put("userRevision", expected.userRevision)
                                put("sequence", checkNotNull(expected.sequence).toString())
                            }
                        }
                    }
                }
            if (!check(expected != null)) return false
            link.ask(LinkProtocol.OPERATION, message, timeout = 30.seconds)
            return true
        }

        val tail = link.cutWindow(chatId)
        if (history.frozen != null) {
            if (tail == null) throw CloudFailure(CloudFailure.Reason.Refused, code = "CHAT_HISTORY_CHANGED")
            return@withSocket cut(history.frozen)
        }
        if (tail != null) {
            val expected = history.prepare(tail) ?: return@withSocket false
            try {
                return@withSocket cut(expected)
            } catch (failure: CloudFailure) {
                // Only an explicit lack of support permits a legacy cut after another read.
                if (failure.code != "CLOUD_V2_UNSUPPORTED") throw failure
            }
        }
        cut(null)
    }
