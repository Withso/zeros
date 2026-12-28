package build.zeros.core.link

import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.SendChannel
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Clock
import java.util.UUID
import kotlin.time.Duration

/** A session whose open questions and approvals someone on this phone needs. */
internal data class LinkedChat(
    val chatId: String,
    val agentId: String,
)

/** What was asked and answered on one connection. */
internal class LinkSocket(
    private val outgoing: SendChannel<String>,
    private val clock: Clock,
    private val explicit: () -> Boolean = { false },
) {
    /** By ID, with null once nobody waits for the answer any more. */
    private val asked = HashMap<String, CompletableDeferred<JsonObject>?>()

    /** The session that each request to load one was about, because the answer doesn't say it. */
    private val loads = HashMap<String, String>()
    private var instance: String? = null

    /** The workspace is ready, possibly again and with another process, which knows nothing of what was asked before. */
    fun start(ready: LinkFrame) {
        val next = ready.fields.text("instanceId")
        if (instance != null && next != instance) fail()
        instance = next
        val greeting =
            mapOf("capabilities" to JsonArray(emptyList()), "protocolVersion" to JsonPrimitive(LinkProtocol.VERSION))
        send(LinkProtocol.CONNECTED, JsonObject(greeting))
    }

    /** The workspace answers with the questions and approvals that are open. A session that has ended stays ended. */
    fun load(chat: LinkedChat) {
        val fields =
            mapOf(
                "agentId" to JsonPrimitive(chat.agentId),
                "chatId" to JsonPrimitive(chat.chatId),
                "adoptOnly" to JsonPrimitive(true),
            )
        send(LinkProtocol.LOAD, JsonObject(fields))
    }

    suspend fun ask(
        type: String,
        fields: JsonObject,
        timeout: Duration,
        sent: (String) -> Unit = {},
    ): JsonElement {
        if (type == LinkProtocol.OPERATION && fields.text("op") == "git.mergePreview" && !explicit()) {
            throw CloudFailure(CloudFailure.Reason.Refused)
        }
        val id = UUID.randomUUID().toString()
        val answer = CompletableDeferred<JsonObject>()
        asked[id] = answer
        try {
            send(type, fields, id)
            sent(id)
            return withTimeoutOrNull(timeout) { answer.await() }?.let(::result)
                ?: throw CloudFailure(CloudFailure.Reason.Unreachable)
        } finally {
            // Streaming reads run for hours. Their late answers identify themselves by operation.
            if (fields.isTranscriptRead) asked.remove(id) else asked[id] = null
        }
    }

    fun send(
        type: String,
        fields: JsonObject,
        id: String = fields.text("id") ?: UUID.randomUUID().toString(),
    ) {
        val envelope =
            mapOf(
                "id" to JsonPrimitive(id),
                "source" to JsonPrimitive("browser"),
                "timestamp" to JsonPrimitive(clock.millis()),
                "type" to JsonPrimitive(type),
            )
        val text = JsonObject(fields + envelope).toString()
        if (text.encodeToByteArray().size > LinkProtocol.LARGEST_FRAME) {
            throw CloudFailure(CloudFailure.Reason.Refused, code = "too_large")
        }
        if (type == LinkProtocol.LOAD) fields.text("chatId")?.let { loads[id] = it }
        if (outgoing.trySend(text).isFailure) throw CloudFailure(CloudFailure.Reason.Unreachable)
    }

    /** What [text] says to everyone. Null when it only answers what was asked here, or can't be understood. */
    fun read(text: String): LinkFrame? {
        if (text.length > LinkProtocol.LARGEST_FRAME ||
            (text.length > LinkProtocol.LARGEST_FRAME / 3 && text.encodeToByteArray().size > LinkProtocol.LARGEST_FRAME)
        ) {
            val id = REQUEST_ID.find(text.take(BEGINNING))?.groupValues?.get(1)
            asked[id]?.completeExceptionally(CloudFailure(CloudFailure.Reason.Unreadable))
            return null
        }
        val fields = parsed(text) ?: return null
        val type = fields.text("type") ?: return null
        val request = fields.text("requestId")
        val loaded = loads.remove(request)
        val isAnswer = request in asked || (request != null && fields.isTranscriptRead)
        asked[request]?.complete(fields)
        return when {
            loaded == null -> {
                LinkFrame(type, fields).takeUnless { isAnswer }
            }

            else -> {
                val name = if (type == LinkProtocol.LOADED) type else LinkFrame.NOT_LOADED
                LinkFrame(name, JsonObject(fields + ("chatId" to JsonPrimitive(loaded))))
            }
        }
    }

    /** Nobody answers on this connection any more. */
    fun fail() {
        asked.values.forEach { it?.completeExceptionally(CloudFailure(CloudFailure.Reason.Unreachable)) }
    }

    private val JsonObject.isTranscriptRead: Boolean
        get() =
            when (text("op")) {
                LinkProtocol.WINDOW, LinkProtocol.CHANGES -> true
                else -> false
            }

    private fun parsed(text: String): JsonObject? =
        try {
            WireJson.parseToJsonElement(text) as? JsonObject
        } catch (_: SerializationException) {
            null
        }

    private fun result(answer: JsonObject): JsonElement =
        when (answer.text("type")) {
            LinkProtocol.OPERATION_FAILED, LinkProtocol.AGENT_FAILED -> {
                throw CloudFailure(
                    CloudFailure.Reason.Refused,
                    code = answer.text("code"),
                    explanation = answer.text("message"),
                )
            }

            LinkProtocol.RESULT -> {
                answer["result"] ?: JsonNull
            }

            else -> {
                answer
            }
        }

    private companion object {
        /** The workspace writes the ID before the content. */
        const val BEGINNING = 1_000
        val REQUEST_ID = Regex("\"requestId\"\\s*:\\s*\"([^\"\\\\]+)\"")
    }
}
