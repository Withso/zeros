package build.zeros.core.rooms

import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.WireJson
import build.zeros.core.auth.exception
import build.zeros.core.chat.ChatList
import build.zeros.core.chat.ChatSize
import build.zeros.core.chat.ChatSummary
import build.zeros.core.chat.HistoryReply
import build.zeros.core.chat.Message
import build.zeros.core.chat.MessagePage
import build.zeros.core.home.HomePhone
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.URLDecoder
import java.time.Instant
import kotlin.time.Duration

/** The server's side of the sessions of one workspace, which refuses and answers as the real one does. */
internal class RoomServer {
    class Chat(
        var summary: ChatSummary,
        val messages: MutableList<Message> = mutableListOf(),
    ) {
        var revision = 0L

        /** How often its turns were stopped, as the server counts. */
        var epoch = 0
        var isBusy = false
        val title get() = summary.title
        val isClosed get() = summary.archived == true
    }

    private val chats = linkedMapOf<String, Chat>()
    val deleted = mutableListOf<String>()
    var isOnline = true

    /** Stop ends a turn, and here is when: it stays busy without. */
    var stopWorks = true

    /** What the next requests of one kind answer instead: a status and a code. */
    val refusals = mutableListOf<Triple<String, Int, String>>()

    /** The answer to the next request of one kind waits. It was made before that. */
    val holds = mutableMapOf<String, CompletableDeferred<Unit>>()

    /** How long each answer takes, and how many of one kind were waited for at once. */
    var takes = Duration.ZERO
    val atOnce = mutableMapOf<String, Int>()
    private val running = mutableListOf<String>()

    /** What each request for a name answers. */
    val titles = mutableListOf<String?>()
    var hits = """{"hits":[]}"""

    /** Each request in short, such as `chats`, `range rows 0`, `edit rows {"archived":true}`. */
    val asked = mutableListOf<String>()

    fun chat(id: String): Chat = chats.getValue(id)

    fun has(id: String): Boolean = id in chats

    fun delete(id: String) {
        chats -= id
        deleted += id
    }

    fun add(
        id: String,
        title: String? = "",
        at: Long = RoomPhone.NOW,
        isClosed: Boolean = false,
        kind: String? = null,
    ): Chat {
        val summary =
            ChatSummary(id, title, size = null, archived = isClosed, kind = kind, createdAt = at, updatedAt = at)
        return Chat(summary).also { chats[id] = it }
    }

    fun say(
        id: String,
        text: String,
        at: Long = RoomPhone.NOW,
        role: String = "agent",
    ): Unit = write(id, "text", at, buildJsonObject { put("role", role).also { put("text", text) } })

    fun write(
        id: String,
        kind: String,
        at: Long,
        payload: JsonObject,
    ) {
        val chat = chat(id)
        chat.revision++
        chat.messages += Message(chat.messages.size, "$id-${chat.messages.size}", kind, payload.toString(), at)
    }

    /** What was asked since the last look. */
    fun news(): List<String> = asked.toList().also { asked.clear() }

    suspend fun send(request: HttpRequest): HttpResponse {
        val body = WireJson.parseToJsonElement(checkNotNull(request.body).decodeToString()).jsonObject
        val path = request.url.substringAfter("/v1/").removePrefix("cloud-v2/workspaces/${HomePhone.id("a")}/")
        val name =
            when {
                path == "history" -> {
                    body
                        .text("op")
                        ?.substringAfter('.')
                        ?.replace("list", "chats")
                        .orEmpty()
                }

                path.endsWith("/edit") -> {
                    "edit"
                }

                else -> {
                    path.substringAfterLast('/')
                }
            }
        val chatId =
            path
                .takeIf { name == "edit" }
                ?.split('/')
                ?.get(1)
                ?.let { URLDecoder.decode(it, "UTF-8") }
        asked += short(name, chatId, body)
        if (!isOnline) throw IOException()
        val refusal = refusals.firstOrNull { it.first == name }?.also { refusals -= it }
        val answer = if (refusal == null) runCatching { answer(name, chatId, body) } else null
        running += name
        atOnce[name] = maxOf(atOnce[name] ?: 0, running.count { it == name })
        try {
            holds.remove(name)?.await()
            delay(takes)
        } finally {
            running -= name
        }
        refusal?.let { (_, status, code) -> refuse(status, code) }
        return HttpResponse(200, emptyMap(), checkNotNull(answer).getOrThrow().encodeToByteArray())
    }

    private fun short(
        name: String,
        chatId: String?,
        body: JsonObject,
    ): String {
        val params = body["params"] as? JsonObject
        val about =
            when (name) {
                "range" -> "${params?.text("chatId")} ${params?.text("fromIndex")}"
                "search" -> params?.text("query")
                "edit" -> "$chatId $body"
                "stop" -> "${body.text("chatId")} ${body.text("throughEpoch")}"
                "chat-titles" -> "${body.text("chatId")} ${body.text("messageId")}: ${body.text("prompt")}"
                else -> null
            }
        return listOfNotNull(name, about).joinToString(" ")
    }

    private fun refuse(
        status: Int,
        code: String,
    ): Nothing =
        throw HttpResponse(status, emptyMap(), """{"error":{"code":"$code"}}""".encodeToByteArray())
            .exception(Instant.EPOCH)

    private fun answer(
        name: String,
        chatId: String?,
        body: JsonObject,
    ): String =
        when (name) {
            "chats" -> {
                val rows = chats.values.map { it.summary.copy(size = ChatSize(it.revision, it.messages.size)) }
                reply(WireJson.encodeToString(ChatList(rows, deleted)))
            }

            "range" -> {
                range(body.getValue("params").jsonObject)
            }

            "search" -> {
                reply(hits)
            }

            "edit" -> {
                edit(checkNotNull(chatId), body)
            }

            "stop" -> {
                stop(body)
            }

            "chat-titles" -> {
                """{"title":${titles.removeFirstOrNull()?.let { JsonPrimitive(it) }}}"""
            }

            else -> {
                refuse(404, "not_found")
            }
        }

    private fun reply(result: String): String {
        val owner = HistoryReply.Owner(HomePhone.id("a"), HomePhone.ORGANIZATION)
        return """{"result":$result,"workspace":${WireJson.encodeToString(owner)}}"""
    }

    private fun range(params: JsonObject): String {
        val chat = chats[params.text("chatId")] ?: refuse(404, "chat_not_found")
        val from = minOf(params.getValue("fromIndex").jsonPrimitive.int, chat.messages.size)
        val to = minOf(params.getValue("toIndex").jsonPrimitive.int, chat.messages.size)
        val rows = chat.messages.subList(from, to)
        val page =
            MessagePage(chat.revision, chat.messages.size, from, to, rows, turnOpening = null, historyState = null)
        return reply(WireJson.encodeToString(page))
    }

    private fun edit(
        id: String,
        body: JsonObject,
    ): String {
        val chat = chats[id] ?: refuse(404, "not_found")
        val archived = body.text("archived")?.toBoolean()
        if (archived == true && chat.isBusy) refuse(409, "session_busy")
        val title = body.text("title")?.trim() ?: chat.summary.title
        chat.summary = chat.summary.copy(title = title, archived = archived ?: chat.isClosed)
        return """{"chat":{"id":"$id","title":${JsonPrimitive(title.orEmpty())},"archived":${chat.isClosed}}}"""
    }

    private fun stop(body: JsonObject): String {
        val chat = chat(checkNotNull(body.text("chatId")))
        val through = checkNotNull(body.text("throughEpoch")).toInt()
        if (through > chat.epoch) refuse(409, "prompt_epoch_changed")
        if (through == chat.epoch) {
            chat.epoch++
            if (stopWorks) chat.isBusy = false
        }
        return """{"chatId":"${body.text("chatId")}","epoch":"${chat.epoch}"}"""
    }
}
