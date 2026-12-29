package build.zeros.core.send

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.exception
import build.zeros.core.live.text
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.URI
import java.time.Instant

/** The server's list of messages, which takes, refuses, repeats and stops as the real one does. */
internal class FakePrompts(
    private val chatId: String = "chat",
) {
    class Item(
        val id: String,
        val body: String,
        val sequence: Long,
        val epoch: Long,
        val workspaceState: WorkspaceState,
    ) {
        var state = PromptState.Queued
        var acceptedAt: String? = null
        var startFailed = false
        var cause: CancelCause? = null
        var begun = false

        /** The session doesn't have it any more. */
        var isTakenOut = false

        /** Someone's Stop reached the message while an agent worked on it, which the workspace still has to end. */
        var isCancelRequested = false
        val isSteer: Boolean get() = request.text("mode") == "steer"
        val request: JsonObject get() = WireJson.parseToJsonElement(body).jsonObject
        val text: String
            get() =
                (request.getValue("prompt") as JsonArray)
                    .first()
                    .jsonObject
                    .text("text")
                    .orEmpty()
    }

    var stopCount: String? = null
    val guarded = mutableListOf<String>()
    val items = mutableListOf<Item>()
    var epoch = 0L
        private set
    private var sequence = 0L
    var workspaceState = WorkspaceState.Running

    /** A message brings the workspace back from the archive, and nobody is asked. */
    var isArchived = false
    var isOnline = true

    /** What the next requests come to instead, by the end of their address. */
    val faults = mutableListOf<Fault>()

    sealed interface Fault {
        /** It never reached the server. */
        class Before(
            val cause: IOException,
        ) : Fault

        /** The server did it, and nobody heard. */
        data object After : Fault

        class Answer(
            val status: Int,
            val body: String = "{}",
            val headers: Map<String, String> = emptyMap(),
        ) : Fault
    }

    /** Carries each request to the server and its answer back, in a way of its own. */
    var way: (suspend (HttpRequest, suspend (HttpRequest) -> HttpResponse) -> HttpResponse)? = null

    /** The next requests wait for it before the server sees them, or after. */
    var holdBefore: CompletableDeferred<Unit>? = null
    var holdAfter: CompletableDeferred<Unit>? = null

    /** Each request in short: `post hello`, `read 0`, `stop 0`, `start`. */
    val asked = mutableListOf<String>()
    val features = mutableSetOf<String>()

    /** The workspace was asked to run. */
    var onWake: () -> Unit = {}

    val client = CloudClient("https://api.example.com", ::send)

    val texts: List<String> get() = items.map { it.text }

    operator fun get(text: String): Item = items.last { it.text == text }

    /** Someone else, or another of the person's devices. */
    fun others(text: String): Item = add("other-$text", """{"prompt":[{"type":"text","text":"$text"}]}""")

    private fun add(
        id: String,
        body: String,
    ): Item = Item(id, body, ++sequence, epoch, workspaceState).also { items += it }

    fun begin(text: String) {
        get(text).state = PromptState.Accepted
        get(text).begun = true
    }

    fun end(
        text: String,
        state: PromptState = PromptState.Completed,
    ) {
        get(text).state = state
    }

    /** Someone stops the session. What an agent works on ends only when the workspace says so. */
    fun stop(cause: CancelCause? = CancelCause.Person) {
        epoch++
        for (item in items.filterNot { it.state.isOver }) {
            if (!item.isCancelRequested) item.cause = cause
            item.isCancelRequested = true
            if (item.state == PromptState.Queued ||
                item.state == PromptState.Inboxed
            ) {
                item.state = PromptState.Cancelled
            }
        }
    }

    /**
     * Takes a message and all after it out of the session, and ends everything in it. The workspace does it, over its
     * live connection.
     */
    fun takeOut(id: String): Set<String> {
        asked += "take out ${items.find { it.id == id }?.text}"
        if (!isOnline) throw CloudFailure(CloudFailure.Reason.Unreachable)
        if (workspaceState != WorkspaceState.Running) {
            throw CloudFailure(CloudFailure.Reason.Refused, code = "cloud_workspace_not_running")
        }
        stop(cause = null)
        for (item in items.filterNot { it.state.isOver }) item.state = PromptState.Cancelled
        val from = items.indexOfFirst { it.id == id && !it.isTakenOut }.takeIf { it >= 0 } ?: return emptySet()
        val gone = items.drop(from)
        gone.forEach { it.isTakenOut = true }
        return gone.filter { it.begun }.mapTo(mutableSetOf()) { it.id }
    }

    fun failStart() {
        for (item in items.filterNot { it.state.isOver }) {
            item.state = PromptState.Cancelled
            item.isCancelRequested = true
            item.startFailed = true
        }
    }

    suspend fun send(request: HttpRequest): HttpResponse = way?.invoke(request, ::reply) ?: reply(request)

    private suspend fun reply(request: HttpRequest): HttpResponse {
        check(asked.size < 1000) { "the phone asks on and on: ${asked.takeLast(5)}" }
        if (!isOnline) throw IOException("offline")
        holdBefore?.await()
        val fault = faults.removeFirstOrNull()
        (fault as? Fault.Before)?.let { throw it.cause }
        if (fault is Fault.Answer) {
            asked += "refused"
            throw HttpResponse(fault.status, fault.headers, fault.body.encodeToByteArray()).exception(Instant.EPOCH)
        }
        if ((request.body?.size ?: 0) > MOST_BYTES) refuse(413, "too large", "Payload Too Large")
        val answer =
            try {
                answer(request)
            } catch (refusal: Exception) {
                if (fault == Fault.After) throw IOException("lost")
                throw refusal
            }
        holdAfter?.await()
        if (fault == Fault.After) throw IOException("lost")
        return HttpResponse(200, emptyMap(), "$answer".encodeToByteArray())
    }

    private fun answer(request: HttpRequest): JsonObject {
        val uri = URI(request.url)
        val body = request.body?.decodeToString().orEmpty()
        return when {
            request.method == "GET" && uri.path.endsWith("/prompts") -> {
                list(uri, request)
            }

            request.method == "GET" -> {
                about()
            }

            uri.path.endsWith("/history") -> {
                WireJson
                    .parseToJsonElement(
                        """{"result":{"revision":1,"messageCount":0,"fromIndex":0,"toIndex":0,"rows":[]}}""",
                    ).jsonObject
            }

            uri.path.endsWith("/prompts/stop") -> {
                stop(WireJson.parseToJsonElement(body).jsonObject)
            }

            uri.path.endsWith("/prompts") -> {
                if ("speed" in WireJson.parseToJsonElement(body).jsonObject) {
                    check("prompt-speed-v1" in request.headers.getValue("X-Zeros-Client-Features").split(", "))
                }
                take(guarded(request, body))
            }

            else -> {
                guarded(request, body)
                start(uri.path.substringAfterLast('/'))
            }
        }
    }

    private fun guarded(
        request: HttpRequest,
        body: String,
    ): String {
        if ("prompt-wake-v1" !in request.headers["X-Zeros-Client-Features"].orEmpty()) return body
        val fields = WireJson.parseToJsonElement(body).jsonObject
        val count = checkNotNull(fields.text("expectedStopCount"))
        check(fields.text("chatId") == chatId)
        if (items.none { it.id == fields.text("userMessageId") }) {
            if (count != stopCount) refuse(409, "workspace_stopped")
            guarded += count
        }
        return JsonObject(fields - "expectedStopCount").toString()
    }

    fun take(body: String): JsonObject {
        val message = WireJson.parseToJsonElement(body).jsonObject
        val id = checkNotNull(message.text("userMessageId"))
        check(message.text("chatId") == chatId)
        if ((message.keys - FIELDS).any() || message.values.any { it == JsonNull }) refuse(400, "invalid_request")
        val earlier = items.find { it.id == id }
        if (earlier != null && earlier.body != body) refuse(409, "prompt_conflict")
        if (earlier == null && workspaceState == WorkspaceState.Failed) refuse(409, "workspace_unavailable")
        if (earlier == null && items.count { !it.state.isOver } >= MOST_WAITING) refuse(429, "prompt_outbox_full")
        val item = earlier ?: add(id, body)
        asked += "post ${item.text}"
        if (earlier == null) {
            isArchived = false
            if (workspaceState == WorkspaceState.Stopped) onWake()
        }
        return buildJsonObject { put("receipt", receipt(item)) }
    }

    private fun refuse(
        status: Int,
        code: String,
        body: String = """{"error":{"code":"$code","message":""}}""",
    ): Nothing {
        asked += code
        throw HttpResponse(status, emptyMap(), body.encodeToByteArray()).exception(Instant.EPOCH)
    }

    private fun list(
        uri: URI,
        request: HttpRequest,
    ): JsonObject {
        val query = uri.query.split('&').associate { it.substringBefore('=') to it.substringAfter('=') }
        check(query["chatId"] == chatId && query["includePayload"] == "false")
        features += checkNotNull(request.headers["X-Zeros-Client-Features"]).split(", ")
        val after = checkNotNull(query["after"]).toLong()
        val limit = checkNotNull(query["limit"]).toInt()
        val wake = "prompt-wake-v1" in request.headers["X-Zeros-Client-Features"].orEmpty()
        asked += if (wake && limit == 1) "wake" else "read $after"
        val rest = items.filter { it.sequence > after }
        val page = rest.take(limit)
        return buildJsonObject {
            put("epoch", "$epoch")
            if (wake) {
                stopCount?.let { put("stopCount", it) }
            }
            put("queueRevision", 1)
            if (rest.size > limit) put("nextAfter", "${page.last().sequence}")
            put("items", JsonArray(page.map(::status)))
        }
    }

    private fun status(item: Item) =
        buildJsonObject {
            put("receipt", receipt(item))
            put("state", name(PromptState.serializer(), item.state))
            put("cancelRequested", item.isCancelRequested)
            if (item.startFailed) put("startFailed", true)
            item.cause
                ?.takeIf {
                    item.state == PromptState.Cancelled
                }?.let { put("cancelCause", name(CancelCause.serializer(), it)) }
            if (item.begun && item.state == PromptState.Failed) put("begun", true)
        }

    private fun receipt(item: Item): JsonObject {
        val receipt =
            PromptReceipt(
                workspaceId = "44444444-4444-4444-8444-44444444444a",
                chatId = chatId,
                userMessageId = item.id,
                sequence = item.sequence,
                epoch = item.epoch,
                workspaceState = ServerValue.Known(item.workspaceState),
                acceptedAt = item.acceptedAt,
            )
        // The server writes both numbers as text.
        val numbers =
            mapOf(
                "sequence" to "${item.sequence}",
                "epoch" to "${item.epoch}",
            ).mapValues { JsonPrimitive(it.value) }
        return JsonObject(WireJson.encodeToJsonElement(PromptReceipt.serializer(), receipt).jsonObject + numbers)
    }

    private fun <T> name(
        serializer: kotlinx.serialization.KSerializer<T>,
        value: T,
    ) = WireJson.encodeToJsonElement(serializer, value)

    private fun stop(body: JsonObject): JsonObject {
        val through = checkNotNull(body.text("throughEpoch")).toLong()
        asked += "stop $through"
        if (through > epoch) refuse(409, "prompt_epoch_changed")
        if (through == epoch) stop()
        return buildJsonObject {
            put("chatId", chatId)
            put("epoch", "$epoch")
        }
    }

    private fun start(action: String): JsonObject {
        asked += action
        if (workspaceState == WorkspaceState.Stopped || workspaceState == WorkspaceState.Failed) onWake()
        return buildJsonObject { put("workspace", JsonObject(workspace)) }
    }

    private fun about(): JsonObject {
        asked += "workspace"
        val archivedAt = JsonPrimitive("2026-01-02T00:00:00.000Z").takeIf { isArchived } ?: JsonNull
        return buildJsonObject { put("workspace", JsonObject(workspace + ("archivedAt" to archivedAt))) }
    }

    var workspace: Map<String, kotlinx.serialization.json.JsonElement> = emptyMap()

    private companion object {
        const val MOST_BYTES = 256 * 1024
        const val MOST_WAITING = 128

        /** The server refuses a request with any other. */
        val FIELDS =
            setOf(
                "chatId",
                "userMessageId",
                "agentId",
                "model",
                "effort",
                "speed",
                "mode",
                "permissionMode",
                "planReview",
                "prompt",
                "startedAt",
                "bubble",
            )
    }
}
