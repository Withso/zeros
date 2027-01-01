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
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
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
import kotlinx.serialization.json.add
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
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CopyOnWriteArraySet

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
internal class SampleCloud(
    private val scope: () -> CoroutineScope,
) : HttpTransport,
    StreamTransport {
    private val content = SampleContent(Instant.now().truncatedTo(ChronoUnit.SECONDS))
    val running = content.running
    val asleep = content.asleep
    val viewOnly = content.viewOnly
    val workspaces = mutableListOf(running, asleep, viewOnly)

    var actingUserId: String? = null

    // The app writes these from its own threads while a test reads them.

    /** Every request that reached the server, also those for a stream or a socket. */
    val requests: MutableList<SampleRequest> = CopyOnWriteArrayList()

    /** Every frame that the app sent on a socket. */
    val frames: MutableList<JsonObject> = CopyOnWriteArrayList()

    /** What the app asked and nothing here answers. */
    val unanswered: MutableSet<String> = CopyOnWriteArraySet()

    private val streams = CopyOnWriteArrayList<SampleStream>()
    private val events = CopyOnWriteArrayList<List<String>>()
    private val tickets = mutableSetOf<String>()

    /** Questions and approvals that nobody has answered. */
    private val asks = mutableListOf<JsonObject>()
    private var starts = 1
    private val pending = mutableSetOf<SampleChat>()
    private val pacing = mutableSetOf<SampleChat>()

    val composer = SampleComposer()
    var creation: SampleCreation? = null

    /** The messages that the app sent. */
    val prompts = SamplePrompts(this)

    /** What the agent does with a message or an answer that reached it. Nothing by itself: a test decides. */
    var onTurn: (SampleChat) -> Unit = {}

    val routes: MutableMap<String, suspend (SampleRequest) -> JsonObject> =
        mutableMapOf(
            "POST /user_management/authenticate" to { signIn(it) },
            "POST /auth/android-revoke" to { JsonObject(emptyMap()) },
            "GET /v1/me" to { SampleAccount.me() },
            "GET /v1/auth/snapshot" to { buildJsonObject { put("cursor", events.size) } },
            "GET /v1/cloud-v2/workspaces" to { list(it) },
            "GET /v1/cloud-v2/workspaces/{id}" to { buildJsonObject { put("workspace", workspace(it).document()) } },
            "POST /v1/cloud-v2/workspaces/{id}/history" to { it.history() },
            "POST /v1/cloud-v2/workspaces/{id}/connect" to { connect(it) },
            "POST /v1/cloud-v2/workspaces/{id}/start" to {
                prompts.checkWake(workspace(it), it)
                start(workspace(it))
            },
            POST_PROMPT to { prompts.take(workspace(it), prompts.checkWake(workspace(it), it)) },
            "GET /v1/cloud-v2/workspaces/{id}/prompts" to
                { prompts.list(workspace(it), it) },
            "POST /v1/cloud-v2/workspaces/{id}/prompts/stop" to { prompts.stop(workspace(it), it) },
            "GET /v1/cloud-v2/organizations/{id}/repository-icons" to { icons() },
            "GET /v1/organizations/{id}/extensions" to {
                buildJsonObject {
                    putJsonArray("extensions") {
                        add(
                            buildJsonObject {
                                put("id", SAMPLE_FIGMA)
                                put("revision", 1)
                                putJsonObject("config") { put("auth", "oauth") }
                            },
                        )
                    }
                }
            },
            "POST /v1/organizations/{id}/extensions/mcp/oauth/start" to {
                buildJsonObject { put("authorizationUrl", "https://example.com/sign-in") }
            },
            "GET /v1/organizations/{id}/members" to { SampleAccount.members },
            "GET /v1/cloud-v2/workspaces/{id}/chats/{id}/tools" to {
                if (!it.hasFeature("chat-tools-v1") || !chats.exists(it)) {
                    throw SampleRefusal(NOT_FOUND, "not_found")
                }
                composer.savedTools
            },
            "GET /v1/cloud-v2/workspaces/{id}/agent-options" to
                { composer.options(workspace(it), it.hasFeature("plan-usage-v1"), it.hasFeature("prompt-speed-v1")) },
        )

    /** By operation, what a workspace answers to its parameters. */
    val operations: MutableMap<String, (SampleWorkspace, JsonObject) -> JsonElement> =
        composer.operations.toMutableMap().apply {
            put("messages.window") { workspace, params -> workspace.messages(params, changes = false) }
            put("messages.changes") { workspace, params -> workspace.messages(params, changes = true) }
            put("messages.truncateFrom") { workspace, message -> prompts.takeOut(workspace, message) }
        }

    /** By type, what happens on a frame of the app. */
    val answers: MutableMap<String, SampleStream.(JsonObject) -> Unit> =
        mutableMapOf(
            "subscribe" to { subscribe(it) },
            "unsubscribe" to { unsubscribe(it) },
            "CONNECTED" to {},
            "AGENT_LOAD_SESSION" to { load(it) },
            "WORKSPACE_REQUEST" to { operate(it) },
            "AGENT_BACKGROUND_TASK_OUTPUT" to { onTask(it) { _, task -> put("output", task.printed) } },
            "AGENT_STOP_BACKGROUND_TASK" to { onTask(it) { chat, task -> background(chat, chat.tasks - task) } },
            "AGENT_QUESTION_RESPONSE" to { settle(it, "questionId") },
            "AGENT_PERMISSION_RESPONSE" to { settle(it, "permissionId") },
        )

    // What stands around a session. Each adds its own to the three above.
    val chats = SampleChats(this)
    val git = SampleGit(this)
    val github = SampleGithub(this)
    val setup = SampleSetup(this)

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

    var holdHistory = false
    var takesPlanReviews = false

    /** Stores [messages] in one step and announces it. One with the ID of a stored message replaces that. */
    fun say(
        chat: SampleChat,
        vararg messages: SampleMessage,
        at: Instant = Instant.now(),
    ) {
        if (holdHistory) return
        if (messages.isEmpty()) {
            chat.store(emptyList(), at)
        } else {
            chat.store(messages.asList(), at, workspace(chat).feed.changed(chat, messages))
            pending -= chat
            changed(chat)
        }
        announce(chat, "messages") { put("revision", chat.revision) }
    }

    private fun SampleWorkspace.messages(
        params: JsonObject,
        changes: Boolean,
    ): JsonObject {
        val id = params.requiredString("chatId")
        val chat = chats.find { it.id == id }
        val window =
            chat?.window(params, feed.epoch, historyReplacement)
                ?: SampleWindow(
                    emptyList(),
                    params,
                    feed.epoch,
                    history =
                        if (historyReplacement) {
                            buildJsonObject {
                                put("revision", 0)
                            }
                        } else {
                            null
                        },
                )
        return if (changes) window.changes(chat != null) else window.window()
    }

    /** The worker announces the first edit immediately and the latest one in each quarter second. */
    fun stream(
        chat: SampleChat,
        vararg messages: SampleMessage,
        at: Instant = Instant.now(),
    ) {
        chat.write(messages.asList(), at, workspace(chat).feed.changed(chat, messages))
        if (!pacing.add(chat)) {
            pending += chat
            return
        }
        changed(chat)
        scope().launch {
            while (true) {
                delay(250)
                if (!pending.remove(chat)) break
                changed(chat)
            }
            pacing -= chat
        }
    }

    private fun changed(
        chat: SampleChat,
        replaced: Boolean = false,
    ) {
        val workspace = workspace(chat)
        val feed = workspace.feed
        if (replaced) feed.chatSequence++
        links(workspace).forEach { link ->
            link.tell("DB_CHANGED") {
                putJsonArray("kinds") {
                    if (replaced) add("chats")
                    add("messages")
                    if (replaced) add("conversationContext")
                }
                putJsonArray("chatIds") { add(chat.id) }
                if (replaced) {
                    putJsonArray("chats") { add(chat.workerChat("/home/user/${workspace.repository}")) }
                    putJsonObject("chatFeed") {
                        put("epoch", feed.epoch)
                        put("sequence", feed.chatSequence)
                    }
                }
            }
        }
    }

    var holdReplacement = false

    fun replaced(chat: SampleChat) {
        pending -= chat
        changed(chat, replaced = true)
        if (!holdReplacement) say(chat, at = chat.updatedAt)
    }

    /** What the agent of [chat] does from now on. */
    fun status(
        chat: SampleChat,
        state: LiveState,
    ) {
        chat.become(state)
        announce(chat, "live") { putLive(chat) }
        // The workspace itself also tells it, to every phone that is connected.
        update(chat, "turn_state") {
            put("turnId", "turn-${chat.id}")
            if (state != LiveState.Idle) actingUserId?.let { put("actingUserId", it) }
            put("state", if (state == LiveState.Idle) "completed" else "running")
        }
        if (state == LiveState.Idle) {
            asks.filter { it.text("chatId") == chat.id }.forEach { settle(chat, it, CANCELLED) }
            prompts.finished(chat)
        }
    }

    /** What the agent of [chat] has running in the background from now on. */
    fun background(
        chat: SampleChat,
        tasks: List<SampleTask>,
    ) {
        chat.tasks = tasks
        update(chat, "background_tasks_update") { putTasks(chat) }
    }

    private fun update(
        chat: SampleChat,
        what: String,
        fields: JsonObjectBuilder.() -> Unit,
    ) = links(workspace(chat)).forEach { link ->
        link.tell("AGENT_SESSION_UPDATE") {
            put("agentId", chat.agentId)
            put("chatId", chat.id)
            put("executionId", "execution-${chat.id}")
            putJsonObject("notification") {
                putSession(chat)
                putJsonObject("update") {
                    put("sessionUpdate", what)
                    fields()
                }
            }
        }
    }

    private fun JsonObjectBuilder.putTasks(chat: SampleChat) {
        put("tasks", JsonArray(chat.tasks.map { it.document() }))
        put("waiting", false)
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
        val key = if ("questionId" in sent) "questionId" else "permissionId"
        if (key in sent) {
            val index = asks.indexOfFirst { it[key] == sent[key] && it["chatId"] == sent["chatId"] }
            if (index < 0) asks += sent else asks[index] = sent
        }
        links(workspace(chat)).forEach { it.tell(sent) }
    }

    /** The person answers what [chat] asks on another device. */
    fun declineElsewhere(chat: SampleChat) {
        val decline = buildJsonObject { put("outcome", "declined") }
        asks.filter { it.text("chatId") == chat.id }.forEach { settle(chat, it, decline, "elsewhere") }
    }

    var loseNextApprovalReceipt = false

    fun answerElsewhere(chat: SampleChat) {
        asks.filter { it.text("chatId") == chat.id }.forEach { settle(chat, it, ANSWERED, "elsewhere") }
        status(chat, LiveState.Working)
    }

    /** Whether a phone is connected to it. */
    fun isConnected(workspace: SampleWorkspace): Boolean = links(workspace).isNotEmpty()

    /** The machine stops, and with it what the agents do and the connections to it. */
    fun sleep(workspace: SampleWorkspace) {
        prompts.slept(workspace)
        change(workspace, WorkspaceState.Stopped)
        workspace.chats.filter { it.state != LiveState.Idle }.forEach { status(it, LiveState.Idle) }
        links(workspace).forEach { it.end(SocketClosed(MACHINE_STOPPED)) }
    }

    /** The machine runs again, with a new process that knows nothing of the connections before. */
    fun wake(workspace: SampleWorkspace) {
        starts++
        workspace.feed = SampleFeed()
        workspace.chats.forEach(SampleChat::restart)
        change(workspace, WorkspaceState.Running)
        workspace.chats.forEach(prompts::goOn)
    }

    /** As if somebody had begun to make it at [since]: it has no machine and no session yet. */
    fun make(
        workspace: SampleWorkspace,
        since: Instant,
    ) {
        workspace.chats = emptyList()
        workspace.createdAt = since
        change(workspace, WorkspaceState.Creating)
    }

    /** Its machine didn't start, so what waited for it doesn't go any more. It can start again. */
    fun fail(workspace: SampleWorkspace) {
        workspace.errorCode = "execution_first_boot_failed"
        change(workspace, WorkspaceState.Failed)
        workspace.chats.forEach(prompts::drop)
    }

    /** Its owner deletes it. */
    fun delete(workspace: SampleWorkspace) {
        workspaces -= workspace
        change(workspace, WorkspaceState.Stopped, "deleted")
        links(workspace).forEach { it.end(SocketClosed(MACHINE_STOPPED)) }
    }

    /** Its machine takes a moment, until [wake]. */
    fun start(workspace: SampleWorkspace): JsonObject {
        val rests = workspace.state == WorkspaceState.Stopped || workspace.state == WorkspaceState.Failed
        workspace.errorCode = null
        if (rests) change(workspace, WorkspaceState.Starting)
        return buildJsonObject { put("workspace", workspace.document()) }
    }

    var serverTime: Long? = null

    override suspend fun send(request: HttpRequest): HttpResponse {
        if (request.url.substringBefore('?').endsWith("/prompts") && (request.body?.size ?: 0) > MOST_BYTES) {
            return HttpResponse(TOO_LARGE, emptyMap(), "Payload Too Large".encodeToByteArray())
        }
        val received = received(request)
        val route = routes[received.route] ?: unanswered("$received")
        return try {
            val isFirst =
                received.route == POST_PROMPT && prompts.sent.none { it.id == received.body.text("userMessageId") }
            val body = route(received)
            // It may have been held back until the network was gone.
            if (!isOnline) throw IOException(NO_NETWORK)
            val creates = received.route == "POST /v1/cloud-v2/workspaces"
            val response = reply(if (isFirst || creates) CREATED else OK, body)
            val time = serverTime ?: return response
            val date =
                java.time.format.DateTimeFormatter.RFC_1123_DATE_TIME.format(
                    java.time.Instant
                        .ofEpochMilli(time)
                        .atZone(java.time.ZoneOffset.UTC),
                )
            HttpResponse(response.status, response.headers + ("date" to date), response.body)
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
                request.onProtocol?.invoke(protocols.find { it == "zeros.cloud.v2.explicit-wake" })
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

    private var unavailable: String? = null

    fun interrupt(
        workspace: SampleWorkspace?,
        code: Int,
        reason: String,
    ) {
        unavailable = if (workspace == null) NEWS else LINK
        streams.filter { it.request.route == unavailable }.forEach { it.end(SocketClosed(code, reason)) }
    }

    fun restoreLinks() {
        unavailable = null
    }

    private fun open(
        stream: SampleStream,
        protocols: List<String>,
    ) {
        if (stream.request.route == unavailable) throw IOException(NO_NETWORK)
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

    fun workspace(request: SampleRequest): SampleWorkspace =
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

    /** Every phone reads the list of the workspaces again. */
    fun change(
        workspace: SampleWorkspace,
        state: WorkspaceState = workspace.state,
        what: String = "lifecycle",
    ) {
        workspace.state = state
        val now = Instant.now()
        if (what != "document") workspace.updatedAt = now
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
                    put("change", what)
                }
                put("createdAt", "$now")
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
            val listed = workspaces.filter { it.isArchived == (request.query["archived"] == "only") }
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

    private fun SampleRequest.history(): JsonObject {
        val request = this
        val workspace = workspace(request)
        val parameters = request.body.getValue("params").jsonObject
        val number = { name: String -> parameters.getValue(name).jsonPrimitive }
        val chat = { chat(workspace, parameters.text("chatId")) }
        val result =
            when (val operation = request.body.text("op")) {
                "chats.list" -> {
                    chats(workspace)
                }

                "messages.range" -> {
                    chat().range(number("fromIndex").int, number("toIndex").int)
                }

                "messages.since" -> {
                    chat().since(number("revision").long)
                }

                "messages.senders" -> {
                    senders(
                        workspace.creatorId,
                        chat(),
                        parameters.getValue("userMessageIds").jsonArray,
                    )
                }

                else -> {
                    unanswered("$request with $operation")
                }
            }
        return buildJsonObject {
            put("result", result)
            putJsonObject("workspace") {
                put("id", workspace.id)
                put("organizationId", SampleAccount.ORGANIZATION)
            }
        }
    }

    private fun senders(
        creator: String,
        chat: SampleChat,
        ids: JsonArray,
    ): JsonObject =
        buildJsonObject {
            putJsonObject("senders") {
                for (value in ids) {
                    val id = value.jsonPrimitive.content
                    val sender = chat.senders.getOrDefault(id, creator)
                    if (sender == null) put(id, JsonNull) else putJsonObject(id) { put("userId", sender) }
                }
            }
        }

    private fun chat(
        workspace: SampleWorkspace,
        id: String?,
    ): SampleChat = workspace.chats.find { it.id == id } ?: throw SampleRefusal(NOT_FOUND, "chat_not_found")

    private fun SampleRequest.chats(workspace: SampleWorkspace): JsonObject {
        val dates = chats.supportsClosedAt && hasFeature("chat-closed-at-v1")
        val summaries =
            workspace.chats.sortedByDescending { it.updatedAt }.map { chat ->
                val closed = chat.closedAt?.takeIf { dates && chat.isArchived }
                if (closed == null) {
                    chat.summary()
                } else {
                    JsonObject(chat.summary() + ("closedAt" to JsonPrimitive(closed)))
                }
            }
        return buildJsonObject {
            put("chats", JsonArray(summaries))
            put("chatDeletions", buildJsonArray { })
        }
    }

    // The connection to a workspace

    /** What the phones have open to it. */
    fun links(workspace: SampleWorkspace): List<SampleStream> =
        streams.filter { it.request.route == LINK && workspace.id in it.request.ids }

    private fun connect(request: SampleRequest): JsonObject {
        val workspace = workspace(request)
        when {
            !workspace.canWrite -> throw SampleRefusal(CONFLICT, "workspace_read_only")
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
            putJsonArray("capabilities") { if (takesPlanReviews) add("plan-review-v1") }
        }
    }

    private fun SampleStream.load(frame: JsonObject) {
        val chatId = frame.text("chatId")
        val chat = workspace(request).chats.first { it.id == chatId }
        tell("AGENT_SESSION_LOADED", to = frame) {
            put("agentId", chat.agentId)
            putSession(chat)
            putJsonObject("response") {
                putSession(chat)
                putJsonObject("backgroundTasks") { putTasks(chat) }
            }
            put("promptActive", chat.state != LiveState.Idle)
        }
        asks.filter { it.text("chatId") == chatId }.forEach { tell(it) }
    }

    /** What the agent itself calls the session. */
    private fun JsonObjectBuilder.putSession(chat: SampleChat) {
        put("sessionId", "session-${chat.id}")
        put("executionId", "execution-${chat.id}")
    }

    private fun SampleStream.onTask(
        frame: JsonObject,
        answer: JsonObjectBuilder.(SampleChat, SampleTask) -> Unit,
    ) {
        val chat = workspace(request).chats.first { "execution-${it.id}" == frame.text("executionId") }
        val task = chat.tasks.find { it.id == frame.text("taskId") }
        if (task == null) {
            tell("AGENT_ERROR", to = frame) {
                put("code", "VALIDATION_FAILED")
                put("message", "This task is not there.")
            }
            return
        }
        tell("WORKSPACE_RESPONSE", to = frame) {
            put("op", frame.getValue("type"))
            putJsonObject("result") { answer(chat, task) }
        }
    }

    private fun SampleStream.operate(frame: JsonObject) {
        val name = frame.text("op")
        val operation = operations[name] ?: unanswered("the operation $name")
        try {
            if (name == "workspace.rerunSetup") setup.attempts++
            if (name == "workspace.rerunSetup" &&
                (!setup.supportsRerun || !request.hasFeature("setup-rerun-v1"))
            ) {
                throw SampleRefusal(400, "CLOUD_V2_UNSUPPORTED")
            }
            val workspace = workspace(request)
            val params = frame.getValue("params").jsonObject
            if (name == "messages.truncateFrom" && "expectedHistory" in params && !workspace.supportsCutRevision) {
                throw SampleRefusal(400, "CLOUD_V2_UNSUPPORTED")
            }
            if (name == "attachment.write" && "resume" in params && !request.hasFeature("attachment-resume-v1")) {
                throw SampleRefusal(400, "CLOUD_V2_UNSUPPORTED")
            }
            val response = operation(workspace, params)
            val result =
                if ((name == "messages.window" || name == "messages.changes") && workspace.historyReplacement &&
                    workspace.supportsCutRevision && request.hasFeature("cut-revision-v1")
                ) {
                    val chat = workspace.chats.find { it.id == params.text("chatId") }
                    buildJsonObject {
                        response.jsonObject.forEach { (key, value) -> put(key, value) }
                        if (name == "messages.window") put("cutRevision", true)
                        put("userRevision", chat?.userRevision ?: 0)
                    }
                } else {
                    response
                }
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
        val pending = ask?.get("request")?.jsonObject
        val execution = pending?.text("executionId") ?: pending?.text("sessionId")
        val native = frame.text("nativeRequestId")
        if (ask == null ||
            (execution != null && frame.text("executionId") != execution) ||
            (native != null && pending?.text("nativeRequestId") != native)
        ) {
            tell("AGENT_ERROR", to = frame) {
                put("code", "session-expired")
                put("message", "This is no longer open.")
            }
            return
        }
        val chat = workspace(request).chats.first { it.id == ask.text("chatId") }
        val loseReceipt = key == "permissionId" && loseNextApprovalReceipt
        val winning = frame.text("id")
        settle(chat, ask, frame.getValue("response").jsonObject["outcome"] ?: CANCELLED, winning)
        if (loseReceipt) {
            loseNextApprovalReceipt = false
            return
        }
        tell("WORKSPACE_RESPONSE", to = frame) {
            put("op", frame.getValue("type"))
            putJsonObject("result") { put("accepted", true) }
        }
        if (chat.state != LiveState.Waiting || asks.any { it["chatId"] == ask["chatId"] }) return
        status(chat, LiveState.Working)
        onTurn(chat)
    }

    private fun publicOutcome(
        request: JsonObject?,
        outcome: JsonObject,
    ): JsonObject {
        val questions = request?.get("questions") as? JsonArray ?: return outcome
        val answers = outcome["answers"] as? JsonArray ?: return outcome
        val secrets = questions.map { it.jsonObject }.filter { it.text("secret") == "true" }.map { it.text("id") }
        if (secrets.isEmpty()) return outcome
        val visible =
            answers.map { answer ->
                val id = answer.jsonObject.text("questionId")
                if (id !in secrets) {
                    answer
                } else {
                    buildJsonObject {
                        put("questionId", id)
                        putJsonArray("selectedOptionIds") {}
                        put("freeText", "(secret answer hidden)")
                    }
                }
            }
        return JsonObject(outcome + ("answers" to JsonArray(visible)))
    }

    /** It is over, which every phone hears. */
    private fun settle(
        chat: SampleChat,
        ask: JsonObject,
        outcome: JsonElement,
        winning: String? = null,
    ) {
        asks -= ask
        val isQuestion = "questionId" in ask
        val key = if (isQuestion) "questionId" else "permissionId"
        val request = ask["request"]?.jsonObject
        val visible = publicOutcome(request, outcome.jsonObject)
        val result =
            winning?.let {
                buildJsonObject {
                    put("reason", "answered")
                    put("replyId", it)
                }
            }
        request?.let { SampleMessages.settled(it, visible, result) }?.let { say(chat, it) }
        links(workspace(chat)).forEach { link ->
            link.tell(if (isQuestion) "AGENT_QUESTION_SETTLED" else "AGENT_PERMISSION_SETTLED") {
                put("agentId", chat.agentId)
                put("chatId", chat.id)
                put(key, ask.getValue(key))
                result?.let { put("result", it) }
                if (isQuestion) {
                    put("outcome", visible)
                } else {
                    put("sessionId", request?.text("sessionId") ?: "session-${chat.id}")
                    put("executionId", request?.text("executionId") ?: "execution-${chat.id}")
                }
            }
        }
    }

    private companion object {
        /** How a question ends that got no answer. */
        val CANCELLED = buildJsonObject { put("outcome", "cancelled") }

        /** The first option of the first question. */
        val ANSWERED =
            buildJsonObject {
                put("outcome", "answered")
                putJsonArray("answers") {
                    addJsonObject {
                        put("questionId", "q0")
                        putJsonArray("selectedOptionIds") { add("o0") }
                    }
                }
            }

        const val EVENTS = "GET /v1/auth/events"
        const val NEWS = "GET /v2/cloud/account-stream"
        const val LINK = "GET /v2/cloud/workspaces/{id}/bridge"

        const val NO_NETWORK = "no network"
        const val POST_PROMPT = "POST /v1/cloud-v2/workspaces/{id}/prompts"
        const val OK = 200
        const val CREATED = 201
        const val UNAUTHORIZED = 401
        const val NOT_FOUND = 404
        const val CONFLICT = 409
        const val TOO_LARGE = 413
        const val MOST_BYTES = 256 * 1024

        /** The code of a socket that closes because the machine stopped. */
        const val MACHINE_STOPPED = 4009
        const val PROTOCOL = 22

        /** In seconds. */
        const val TOKEN_LIFE = 3_600
        const val TICKET_LIFE = 60L
    }
}

internal fun SampleRequest.hasFeature(name: String): Boolean =
    headers["X-Zeros-Client-Features"]?.split(',')?.any { it.trim() == name } == true
