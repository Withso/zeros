package build.zeros.android.cloud

import build.zeros.core.WireJson
import build.zeros.core.live.LiveState
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.text.Normalizer

/**
 * How the [cloud] renames sessions, closes and reopens them, stops their agents, names new ones and finds what was said
 * in them. A name or a close of another device is a change of the [SampleChat] itself: like the real server, this one
 * tells nobody of it, and the app sees it when it reads the list again.
 */
internal class SampleChats(
    private val cloud: SampleCloud,
) {
    /** What the server says to every rename, close and reopen, as long as it is set. */
    var refusal: SampleRefusal? = null

    /** Whether an agent ends its turn when it is told to. */
    var isStopHeard = true
    var supportsClosedAt = true
    var supportsTitleGuard = true

    /** The name for a new session. The real server has none for words that it can't name. */
    var suggestedTitle: String? = "Loader on both phones"

    /** The IDs of the sessions that are gone. */
    private val deleted = mutableSetOf<String>()

    init {
        cloud.workspaces.forEach { it.fields["chatEdits"] = JsonPrimitive(1) }
        val history = cloud.routes.getValue(HISTORY)
        cloud.routes[HISTORY] = { request ->
            if (request.body
                    .getValue("params")
                    .jsonObject
                    .text("chatId") in deleted
            ) {
                throw SampleRefusal(NOT_FOUND, "chat_not_found", "Conversation not found")
            }
            when (request.body.text("op")) {
                "messages.search" -> search(request)
                "chats.list" -> withoutDeleted(history(request))
                else -> history(request)
            }
        }
        cloud.routes["POST /v1/cloud-v2/workspaces/{id}/chats/{id}/edit"] = { edit(it) }
        val stop = cloud.routes.getValue(STOP)
        cloud.routes[STOP] = { if (isStopHeard) stop(it) else unheard(it) }
        cloud.routes["POST /v1/chat-titles"] = { buildJsonObject { put("title", suggestedTitle) } }
    }

    fun exists(request: SampleRequest): Boolean {
        val id = request.ids.last()
        return id !in deleted && cloud.workspace(request).chats.any { it.id == id }
    }

    /** Another device deletes it. */
    fun delete(chat: SampleChat) {
        deleted += chat.id
    }

    private fun withoutDeleted(reply: JsonObject): JsonObject {
        val result = reply.getValue("result").jsonObject
        val left = result.getValue("chats").jsonArray.filter { it.jsonObject.text("id") !in deleted }
        val changed = mapOf("chats" to JsonArray(left), "chatDeletions" to JsonArray(deleted.map(::JsonPrimitive)))
        return JsonObject(reply + ("result" to JsonObject(result + changed)))
    }

    /** Only what the request names changes, and nothing of it moves the session in the list. */
    private fun edit(request: SampleRequest): JsonObject {
        val chat = chat(request, request.ids[1])
        val archived = request.body["archived"]?.jsonPrimitive?.booleanOrNull
        val title = request.body.text("title")?.trim()
        val isAnEdit = if (title == null) archived != null else title.length in 1..LONGEST_TITLE
        if (!isAnEdit) throw SampleRefusal(INVALID, "invalid_request", "Invalid session edit")
        refusal?.let { throw it }
        if (archived == true && chat.isBusy) {
            throw SampleRefusal(CONFLICT, "session_busy", "Cancel the session's current turn before archiving it")
        }
        val guarded = request.body["onlyIfUntitled"] == JsonPrimitive(true)
        if (guarded && !supportsTitleGuard) throw SampleRefusal(INVALID, "invalid_request", "Invalid session edit")
        val apply = !guarded || chat.title.trim() in listOf("", "Untitled", "New chat")
        if (title != null && apply) chat.title = title
        if (archived != null && archived != chat.isArchived) {
            chat.isArchived = archived
            chat.closedAt = if (archived && supportsClosedAt) System.currentTimeMillis() else null
        }
        return buildJsonObject {
            if (guarded) put("applied", apply)
            putJsonObject("chat") {
                put("id", chat.id)
                put("title", chat.title)
                put("archived", chat.isArchived)
                if (chat.isArchived && supportsClosedAt && request.hasFeature("chat-closed-at-v1")) {
                    chat.closedAt?.let { put("closedAt", it) }
                }
            }
        }
    }

    /** The server took the stop, but the turn goes on. */
    private fun unheard(request: SampleRequest): JsonObject {
        val chat = chat(request, request.body.text("chatId"))
        return buildJsonObject {
            put("chatId", chat.id)
            put("epoch", "${request.body.text("throughEpoch")!!.toLong() + 1}")
        }
    }

    /** The messages that have every word that is asked for, each as a whole one. The best one comes first. */
    private fun search(request: SampleRequest): JsonObject {
        val workspace = cloud.workspace(request)
        val parameters = request.body.getValue("params").jsonObject
        val asked = parameters.text("query")!!.words()
        val hits =
            workspace.chats
                .filter { it.id !in deleted }
                .flatMap { chat -> messages(chat) }
                .map { (hit, words) -> hit to words.count { it in asked } * (if (asked.all { it in words }) 1 else 0) }
                .filter { (_, count) -> count > 0 }
                .sortedByDescending { (_, count) -> count }
                .take(parameters.getValue("limit").jsonPrimitive.int)
        return buildJsonObject {
            putJsonObject("result") { put("hits", buildJsonArray { hits.forEach { (hit) -> add(hit) } }) }
            putJsonObject("workspace") {
                put("id", workspace.id)
                put("organizationId", SampleAccount.ORGANIZATION)
            }
        }
    }

    /** Everything that was said in [chat], as a hit and with its words. */
    private fun messages(chat: SampleChat): List<Pair<JsonObject, List<String>>> =
        chat.range(0, Int.MAX_VALUE).getValue("rows").jsonArray.map { row ->
            val message = row.jsonObject
            val payload = WireJson.parseToJsonElement(message.text("payload")!!).jsonObject
            val hit =
                buildJsonObject {
                    put("chatId", chat.id)
                    for (field in listOf("msgId", "payload", "createdAt")) put(field, message.getValue(field))
                }
            hit to (payload.text("text") ?: payload.text("title")).orEmpty().words()
        }

    private fun chat(
        request: SampleRequest,
        id: String?,
    ): SampleChat {
        val workspace = cloud.workspace(request)
        if (workspace.isViewOnly) throw SampleRefusal(FORBIDDEN, "workspace_read_only")
        return workspace.chats.find { it.id == id && it.id !in deleted }
            ?: throw SampleRefusal(NOT_FOUND, "not_found", "Session not found")
    }

    private val SampleChat.isBusy get() = state != LiveState.Idle && state != LiveState.Failed

    /** Without accents and capital letters. */
    private fun String.words(): List<String> =
        Normalizer
            .normalize(lowercase(), Normalizer.Form.NFD)
            .replace(ACCENTS, "")
            .split(BETWEEN_WORDS)
            .filter { it.isNotEmpty() }

    private companion object {
        const val HISTORY = "POST /v1/cloud-v2/workspaces/{id}/history"
        const val STOP = "POST /v1/cloud-v2/workspaces/{id}/prompts/stop"
        const val LONGEST_TITLE = 120
        const val INVALID = 400
        const val FORBIDDEN = 403
        const val NOT_FOUND = 404
        const val CONFLICT = 409

        val ACCENTS = Regex("\\p{Mn}+")
        val BETWEEN_WORDS = Regex("[^\\p{L}\\p{N}]+")
    }
}
