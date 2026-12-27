package build.zeros.android.cloud

import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.HttpTransport
import build.zeros.core.SocketClosed
import build.zeros.core.StreamRefused
import build.zeros.core.StreamTransport
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.io.IOException
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.Base64
import java.util.UUID

/**
 * The server in the memory of a test, so that the real core has something to talk to: one account that is signed in, its
 * organization and three workspaces, with the replies, events and sockets of the real server. Use it with [SampleApp].
 *
 * To answer one more request, add a line to [routes] and a small function that returns the reply or throws a
 * [SampleRefusal]. `{id}` stands for each ID in the path, and [SampleRequest.ids] has them:
 *
 *     "POST /v1/cloud-v2/workspaces/{id}/archive" to { archive(workspace(it)) },
 *
 * What the app asks a workspace over its socket goes into [operations], and any other frame into [answers]. A test can
 * change all three as well, such as to hold a reply back or to refuse it. What has no answer fails the test by name.
 */
internal class SampleCloud :
    HttpTransport,
    StreamTransport {
    private val content = SampleContent(Instant.now().truncatedTo(ChronoUnit.SECONDS))
    val running = content.running
    val asleep = content.asleep
    val viewOnly = content.viewOnly
    val workspaces = mutableListOf(running, asleep, viewOnly)

    /** Every request that reached the server, also those for a stream or a socket. */
    val requests = mutableListOf<SampleRequest>()

    /** Every frame that the app sent on a socket. */
    val frames = mutableListOf<JsonObject>()

    /** What the app asked and nothing here answers. */
    val unanswered = mutableSetOf<String>()

    private val streams = mutableListOf<SampleStream>()
    private val events = mutableListOf<List<String>>()
    private val tickets = mutableSetOf<String>()

    /** Questions and approvals that nobody has answered. */
    private val asks = mutableListOf<JsonObject>()
    private var starts = 1

    val routes: MutableMap<String, suspend (SampleRequest) -> JsonObject> =
        mutableMapOf(
            "POST /user_management/authenticate" to { signIn(it) },
            "POST /auth/android-revoke" to { JsonObject(emptyMap()) },
            "GET /v1/me" to { SampleAccount.me },
            "GET /v1/auth/snapshot" to { buildJsonObject { put("cursor", events.size) } },
            "GET /v1/cloud-v2/workspaces" to { list(it) },
            "GET /v1/cloud-v2/workspaces/{id}" to { buildJsonObject { put("workspace", workspace(it).document()) } },
            "POST /v1/cloud-v2/workspaces/{id}/history" to { history(it) },
            "POST /v1/cloud-v2/workspaces/{id}/connect" to { connect(it) },
            "GET /v1/cloud-v2/organizations/{id}/repository-icons" to { icons() },
        )

    /** By operation, what a workspace answers to its parameters. */
    val operations: MutableMap<String, (SampleWorkspace, JsonObject) -> JsonElement> = mutableMapOf()

    /** By type, what happens on a frame of the app. */
    val answers: MutableMap<String, SampleStream.(JsonObject) -> Unit> =
        mutableMapOf(
            "subscribe" to { subscribe(it) },
            "unsubscribe" to { unsubscribe(it) },
            "CONNECTED" to {},
            "AGENT_LOAD_SESSION" to { load(it) },
            "WORKSPACE_REQUEST" to { operate(it) },
            "AGENT_QUESTION_RESPONSE" to { settle(it, "questionId") },
            "AGENT_PERMISSION_RESPONSE" to { settle(it, "permissionId") },
        )

    private val network = MutableStateFlow(true)

    /** What the phone says about its network. */
    val online: StateFlow<Boolean> = network.asStateFlow()

    /** Without a network, no request leaves the phone and every open stream breaks. */
    var isOnline: Boolean
        get() = network.value
        set(value) {
            network.value = value
            if (!value) streams.forEach { it.end(IOException(NO_NETWORK)) }
        }

    /** Stores [messages] in one step and announces it. One with the ID of a stored message replaces that. */
    fun say(
        chat: SampleChat,
        vararg messages: SampleMessage,
    ) {
        chat.store(messages.asList(), Instant.now())
        announce(chat, "messages") { put("revision", chat.revision) }
    }

    /** What the agent of [chat] does from now on. */
    fun status(
        chat: SampleChat,
        state: LiveState,
    ) {
        chat.become(state)
        announce(chat, "live") { putLive(chat) }
    }

    /**
     * Sends [frame] about [chat] to every phone that is connected to its workspace. A question or an approval stays open
     * until the app answers it, so one that connects later gets it with the session.
     */
    fun ask(
        chat: SampleChat,
        frame: JsonObject,
    ) {
        val sent =
            JsonObject(frame + mapOf("agentId" to JsonPrimitive(chat.agentId), "chatId" to JsonPrimitive(chat.id)))
        if ("questionId" in sent || "permissionId" in sent) asks += sent
        links(workspace(chat)).forEach { it.tell(sent) }
    }

    /** Whether a phone is connected to it. */
    fun isConnected(workspace: SampleWorkspace): Boolean = links(workspace).isNotEmpty()

    /** The machine stops, and with it what the agents do and the connections to it. */
    fun sleep(workspace: SampleWorkspace) {
        workspace.chats.filter { it.state != LiveState.Idle }.forEach { status(it, LiveState.Idle) }
        asks.removeAll { ask -> workspace.chats.any { it.id == ask.text("chatId") } }
        links(workspace).forEach { it.end(SocketClosed(MACHINE_STOPPED)) }
        change(workspace, WorkspaceState.Stopped)
    }

    /** The machine runs again, with a new process that knows nothing of the connections before. */
    fun wake(workspace: SampleWorkspace) {
        starts++
        change(workspace, WorkspaceState.Running)
    }

    override suspend fun send(request: HttpRequest): HttpResponse {
        val received = received(request)
        val route = routes[received.route] ?: unanswered("$received")
        return try {
            val body = route(received)
            // It may have been held back until the network was gone.
            if (!isOnline) throw IOException(NO_NETWORK)
            reply(OK, body)
        } catch (refusal: SampleRefusal) {
            refusal.reply()
        }
    }

    override fun lines(request: HttpRequest): Flow<String> = stream(request, emptyList(), Channel())

    override fun messages(
        request: HttpRequest,
        subprotocol: String,
        outgoing: ReceiveChannel<String>,
    ): Flow<String> = stream(request, subprotocol.split(", "), outgoing)

    private fun received(request: HttpRequest): SampleRequest {
        if (!isOnline) throw IOException(NO_NETWORK)
        return SampleRequest(request).also { requests += it }
    }

    /** The app takes it for a server that can't be reached and goes on, so the test has to look at [unanswered]. */
    private fun unanswered(what: String): Nothing {
        unanswered += what
        throw IOException("no answer to $what")
    }

    private fun stream(
        request: HttpRequest,
        protocols: List<String>,
        outgoing: ReceiveChannel<String>,
    ): Flow<String> =
        flow {
            val stream = SampleStream(received(request))
            try {
                open(stream, protocols)
            } catch (refusal: SampleRefusal) {
                throw StreamRefused(refusal.reply())
            }
            streams += stream
            try {
                coroutineScope {
                    launch { for (text in outgoing) answer(stream, text) }
                    for (line in stream.lines) emit(line)
                }
            } finally {
                streams -= stream
            }
        }

    private fun open(
        stream: SampleStream,
        protocols: List<String>,
    ) {
        when (stream.request.route) {
            EVENTS -> openEvents(stream)
            NEWS -> openNews(stream)
            LINK -> openLink(stream, protocols)
            else -> unanswered("${stream.request}")
        }
    }

    private fun answer(
        stream: SampleStream,
        text: String,
    ) {
        val frame = WireJson.parseToJsonElement(text).jsonObject
        frames += frame
        val type = frame.text("type")
        val answer = answers[type] ?: unanswered("the frame $type")
        stream.answer(frame)
    }

    private fun workspace(request: SampleRequest): SampleWorkspace =
        workspaces.find { it.id == request.ids.first() } ?: throw SampleRefusal(NOT_FOUND, "not_found")

    private fun workspace(chat: SampleChat): SampleWorkspace = workspaces.first { chat in it.chats }

    // The account

    private fun signIn(request: SampleRequest): JsonObject {
        val claims =
            buildJsonObject {
                put("sub", SampleAccount.SUBJECT)
                put("sid", SampleAccount.SESSION)
                put("client_id", request.body.getValue("client_id"))
                put("exp", Instant.now().epochSecond + TOKEN_LIFE)
            }
        val payload = Base64.getUrlEncoder().withoutPadding().encodeToString("$claims".encodeToByteArray())
        return buildJsonObject {
            put("access_token", "sample.$payload.sample")
            put("refresh_token", "sample")
            putJsonObject("user") {
                put("id", SampleAccount.SUBJECT)
                put("email", SampleAccount.EMAIL)
                put("email_verified", true)
            }
        }
    }

    // What changed, without saying how

    private fun openEvents(stream: SampleStream) {
        val ready =
            buildJsonObject {
                put("cursor", events.size)
                putJsonArray("features") { add(JsonPrimitive("account-stream-v1")) }
                put("accountStreamUrl", "wss://${stream.request.host}/v2/cloud/account-stream")
            }
        stream.send("event: ready", "data: $ready", "retry: 3000", "")
        val last = stream.request.headers["Last-Event-ID"]?.toInt() ?: events.size
        events.drop(last).forEach { stream.send(*it.toTypedArray()) }
    }

    private fun change(
        workspace: SampleWorkspace,
        state: WorkspaceState,
    ) {
        workspace.state = state
        workspace.updatedAt = Instant.now()
        val number = events.size + 1
        val data =
            buildJsonObject {
                put("sequence", number)
                put("kind", "organization.data_changed")
                put("organizationId", SampleAccount.ORGANIZATION)
                put("workspaceId", JsonNull)
                putJsonObject("payload") {
                    put("resource", "cloud_workspace")
                    put("workspaceId", workspace.id)
                    put("change", "lifecycle")
                }
                put("createdAt", "${workspace.updatedAt}")
            }
        val event = listOf("event: organization.data_changed", "data: $data", "id: $number", "")
        events += event
        streams.filter { it.request.route == EVENTS }.forEach { it.send(*event.toTypedArray()) }
    }

    private fun openNews(stream: SampleStream) {
        val ready =
            buildJsonObject {
                put("type", "ready")
                put("state", "live")
                putJsonArray("features") { add(JsonPrimitive("live-v1")) }
            }
        stream.send("$ready")
    }

    private fun announce(
        chat: SampleChat,
        type: String,
        fields: JsonObjectBuilder.() -> Unit,
    ) {
        val workspace = workspace(chat)
        val frame =
            buildJsonObject {
                put("type", type)
                put("workspaceId", workspace.id)
                put("chatId", chat.id)
                fields()
            }
        streams.filter { workspace.id in it.followed }.forEach { it.send("$frame") }
    }

    private fun JsonObjectBuilder.putLive(chat: SampleChat) {
        put("revision", chat.stateRevision)
        put("state", chat.state.name.lowercase())
    }

    private fun SampleStream.subscribe(frame: JsonObject) {
        val ids = frame.getValue("workspaces").jsonArray.map { it.jsonPrimitive.content }
        val (known, unknown) = ids.partition { id -> workspaces.any { it.id == id } }
        followed += known
        val answer =
            buildJsonObject {
                put("type", "subscribed")
                put("id", frame.getValue("id"))
                putJsonArray("workspaces") {
                    for (workspace in workspaces.filter { it.id in known }) addJsonObject { putChats(workspace) }
                }
                put("refused", JsonArray(unknown.map(::JsonPrimitive)))
                put("more", false)
            }
        send("$answer")
    }

    private fun JsonObjectBuilder.putChats(workspace: SampleWorkspace) {
        put("workspaceId", workspace.id)
        put("history", true)
        put("receipts", true)
        putJsonArray("chats") {
            for (chat in workspace.chats) {
                addJsonObject {
                    put("chatId", chat.id)
                    put("revision", chat.revision)
                    if (chat.state != LiveState.Idle) putJsonObject("live") { putLive(chat) }
                }
            }
        }
    }

    private fun SampleStream.unsubscribe(frame: JsonObject) {
        followed -= frame.getValue("workspaces").jsonArray.map { it.jsonPrimitive.content }
        val answer =
            buildJsonObject {
                put("type", "unsubscribed")
                put("id", frame.getValue("id"))
            }
        send("$answer")
    }

    // The workspaces and their sessions

    private fun list(request: SampleRequest): JsonObject =
        buildJsonObject {
            val listed = if (request.query["archived"] == "only") emptyList() else workspaces
            put("workspaces", JsonArray(listed.map { it.document() }))
            put("teamSharing", 1)
        }

    private fun icons(): JsonObject =
        buildJsonObject {
            putJsonArray("icons") {
                addJsonObject {
                    put("repository", asleep.repository)
                    putJsonObject("icon") {
                        put("kind", "lucide")
                        put("value", "palette")
                    }
                }
            }
        }

    private fun history(request: SampleRequest): JsonObject {
        val workspace = workspace(request)
        val parameters = request.body.getValue("params").jsonObject
        val number = { name: String -> parameters.getValue(name).jsonPrimitive }
        val chat = { chat(workspace, parameters.text("chatId")) }
        val result =
            when (val operation = request.body.text("op")) {
                "chats.list" -> chats(workspace)
                "messages.range" -> chat().range(number("fromIndex").int, number("toIndex").int)
                "messages.since" -> chat().since(number("revision").long)
                else -> unanswered("$request with $operation")
            }
        return buildJsonObject {
            put("result", result)
            putJsonObject("workspace") {
                put("id", workspace.id)
                put("organizationId", SampleAccount.ORGANIZATION)
            }
        }
    }

    private fun chat(
        workspace: SampleWorkspace,
        id: String?,
    ): SampleChat = workspace.chats.find { it.id == id } ?: throw SampleRefusal(NOT_FOUND, "chat_not_found")

    private fun chats(workspace: SampleWorkspace): JsonObject =
        buildJsonObject {
            put("chats", JsonArray(workspace.chats.sortedByDescending { it.updatedAt }.map { it.summary() }))
            put("chatDeletions", buildJsonArray { })
        }

    // The connection to a workspace

    private fun links(workspace: SampleWorkspace) =
        streams.filter { it.request.route == LINK && workspace.id in it.request.ids }

    private fun connect(request: SampleRequest): JsonObject {
        val workspace = workspace(request)
        when {
            workspace.isViewOnly -> throw SampleRefusal(CONFLICT, "workspace_read_only")
            workspace.state != WorkspaceState.Running -> throw SampleRefusal(CONFLICT, "cloud_workspace_not_running")
        }
        val ticket = "ticket.${UUID.randomUUID()}"
        tickets += ticket
        return buildJsonObject {
            put("url", "wss://${request.host}/v2/cloud/workspaces/${workspace.id}/bridge")
            putJsonArray("protocols") { listOf("zeros.cloud.v2", ticket).forEach { add(JsonPrimitive(it)) } }
            put("expiresAt", "${Instant.now().plusSeconds(TICKET_LIFE)}")
        }
    }

    private fun openLink(
        stream: SampleStream,
        protocols: List<String>,
    ) {
        // Each ticket opens one connection.
        if (!tickets.removeAll(protocols.toSet())) throw SampleRefusal(UNAUTHORIZED, "invalid_ticket")
        stream.tell("ENGINE_READY") {
            put("version", "0.0.0")
            put("root", "")
            put("framework", "cloud")
            put("port", 0)
            put("protocolVersion", PROTOCOL)
            put("minProtocolVersion", PROTOCOL)
            put("instanceId", "start-$starts")
            putJsonArray("capabilities") { }
        }
    }

    private fun SampleStream.load(frame: JsonObject) {
        val chatId = frame.text("chatId")
        val chat = workspace(request).chats.first { it.id == chatId }
        tell("AGENT_SESSION_LOADED", to = frame) {
            put("agentId", chat.agentId)
            putSession(chat)
            putJsonObject("response") { putSession(chat) }
            put("promptActive", chat.state != LiveState.Idle)
        }
        asks.filter { it.text("chatId") == chatId }.forEach { tell(it) }
    }

    /** What the agent itself calls the session. */
    private fun JsonObjectBuilder.putSession(chat: SampleChat) {
        put("sessionId", "session-${chat.id}")
        put("executionId", "execution-${chat.id}")
    }

    private fun SampleStream.operate(frame: JsonObject) {
        val name = frame.text("op")
        val operation = operations[name] ?: unanswered("the operation $name")
        try {
            val result = operation(workspace(request), frame.getValue("params").jsonObject)
            tell("WORKSPACE_RESPONSE", to = frame) {
                put("op", name)
                put("result", result)
            }
        } catch (refusal: SampleRefusal) {
            tell("WORKSPACE_ERROR", to = frame) {
                put("op", name)
                put("code", refusal.code)
                put("message", refusal.message)
            }
        }
    }

    /** Every phone hears that the question or approval is over, and then this one that its answer counted. */
    private fun SampleStream.settle(
        frame: JsonObject,
        key: String,
    ) {
        val ask = asks.find { it[key] == frame[key] && it["chatId"] == frame["chatId"] }
        if (ask == null) {
            tell("AGENT_ERROR", to = frame) {
                put("code", "session-expired")
                put("message", "This is no longer open.")
            }
            return
        }
        asks -= ask
        val chat = workspace(request).chats.first { it.id == ask.text("chatId") }
        val isQuestion = key == "questionId"
        links(workspace(chat)).forEach { link ->
            link.tell(if (isQuestion) "AGENT_QUESTION_SETTLED" else "AGENT_PERMISSION_SETTLED") {
                put("agentId", chat.agentId)
                put("chatId", chat.id)
                put(key, ask.getValue(key))
                if (isQuestion) {
                    put("outcome", frame.getValue("response").jsonObject.getValue("outcome"))
                } else {
                    putSession(chat)
                }
            }
        }
        tell("WORKSPACE_RESPONSE", to = frame) {
            put("op", frame.getValue("type"))
            putJsonObject("result") { put("accepted", true) }
        }
    }

    private companion object {
        const val EVENTS = "GET /v1/auth/events"
        const val NEWS = "GET /v2/cloud/account-stream"
        const val LINK = "GET /v2/cloud/workspaces/{id}/bridge"

        const val NO_NETWORK = "no network"
        const val OK = 200
        const val UNAUTHORIZED = 401
        const val NOT_FOUND = 404
        const val CONFLICT = 409

        /** The code of a socket that closes because the machine stopped. */
        const val MACHINE_STOPPED = 4009
        const val PROTOCOL = 22

        /** In seconds. */
        const val TOKEN_LIFE = 3_600
        const val TICKET_LIFE = 60L
    }
}
