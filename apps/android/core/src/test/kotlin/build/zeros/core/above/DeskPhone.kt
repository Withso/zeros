package build.zeros.core.above

import build.zeros.core.AgentId
import build.zeros.core.ArchivedFilter
import build.zeros.core.CloudClient
import build.zeros.core.FakeSavedReads
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.OrderedSaves
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceListResponse
import build.zeros.core.WorkspaceResponse
import build.zeros.core.WorkspaceState
import build.zeros.core.asks.CHAT
import build.zeros.core.asks.Frames
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.exception
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.ChatList
import build.zeros.core.chat.ChatSummary
import build.zeros.core.chat.FakeSavedChats
import build.zeros.core.chat.HistoryReply
import build.zeros.core.chat.KeptChats
import build.zeros.core.composer.AgentOptions
import build.zeros.core.home.HomePhone.Companion.ORGANIZATION
import build.zeros.core.home.HomePreferences
import build.zeros.core.home.OrganizationHome
import build.zeros.core.link.FakeWorkspace
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import build.zeros.core.rooms.AccountEdits
import build.zeros.core.send.FakeSavedSends
import build.zeros.core.send.SavedSendQueue
import build.zeros.core.send.SavedSends
import build.zeros.core.send.SendOptions
import build.zeros.core.send.SendQueueChange
import build.zeros.core.trouble.Trouble
import build.zeros.core.trouble.TroubledChat
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import java.io.IOException
import java.net.URI
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

internal const val OTHER = "chat-2"

internal fun desk(test: suspend TestScope.(DeskPhone) -> Unit) = runTest { test(DeskPhone(this)) }

/** One phone with one workspace and two sessions, and the server behind it. Time goes by with [pass]. */
@OptIn(ExperimentalCoroutinesApi::class)
internal class DeskPhone(
    private val test: TestScope,
) {
    /** A session on screen, with all that it showed. */
    class Screen(
        val desk: ChatDesk,
        private val job: Job,
        val states: List<DeskState>,
        val events: List<DeskEvent>,
    ) {
        val state get() = desk.state.value
        val trouble get() = state.trouble
        val asks: List<WaitingAsk> get() = state.asks.waiting

        /** Every trouble that was ever seen, in order. */
        val troubles: List<Trouble?> get() = states.map { it.trouble }.distinct()

        fun leaves() = job.cancel()
    }

    /** Where the messages lie, which can take its time. */
    class Disk(
        private val saved: FakeSavedSends,
    ) : SavedSends by saved {
        /** Reading waits for it. */
        var hold: CompletableDeferred<Unit>? = null

        /** Saving takes no time at all, so nobody sees what was before. */
        var isInstant = false

        override suspend fun sendQueue(
            account: AccountKey,
            chat: ChatAddress,
        ): SavedSendQueue? {
            hold?.await()
            return saved.sendQueue(account, chat)
        }

        override suspend fun save(
            account: AccountKey,
            chat: ChatAddress,
            change: SendQueueChange,
        ): Boolean = isInstant || saved.save(account, chat, change)
    }

    val saved = FakeSavedReads()
    val savedChats = FakeSavedChats()
    val savedSends = FakeSavedSends()
    val disk = Disk(savedSends)
    val hasNetwork = MutableStateFlow(true)
    val isCloudOff = MutableStateFlow(false)
    val machine = FakeWorkspace()
    val chats = listOf(CHAT, OTHER).associateWith(::FakeChat)
    val chat = chats.getValue(CHAT)

    /** Null once the account can't see it. */
    var workspace: Workspace? = TroubledChat.workspace { copy(organizationId = ORGANIZATION) }
    val workspaceId = checkNotNull(workspace).id.lowercase()

    /** The workspace list doesn't answer. */
    var isListUnreachable = false

    /** The next start waits for it. */
    var holdStart: CompletableDeferred<Unit>? = null

    /** `start`, `recover` and `restart`, as they were asked for. */
    val starts = mutableListOf<String>()

    /** The machine is just being stopped, and only a restart waits for that. */
    var isStopping = false

    /** What was asked about connected tools, and what the server answers to that, one after the other. */
    val asked = mutableListOf<HttpRequest>()
    val tools = mutableListOf<String>()

    /** The agents that have a login, and how often the phone asked. */
    var logins = setOf("claude")
    var loginsAsked = 0
        private set

    /** What the next start answers instead. */
    var startRefusal: Int? = null

    val now: Instant get() = NOW.plusMillis(test.testScheduler.currentTime)
    private val clock =
        object : Clock() {
            override fun getZone(): ZoneId = ZoneOffset.UTC

            override fun withZone(zone: ZoneId): Clock = this

            override fun instant(): Instant = now
        }

    private lateinit var scope: CoroutineScope
    lateinit var home: OrganizationHome

    /** The app is closed, whatever it was at, and starts again. */
    fun start() {
        if (::scope.isInitialized) scope.cancel()
        scope = test.backgroundScope + SupervisorJob(test.backgroundScope.coroutineContext.job)
        val account = AccountKey("alpha", TroubledChat.ME)
        val saves = OrderedSaves(account, saved, scope, clock)
        val client = CloudClient("https://api.example.com", ::send)
        home =
            OrganizationHome(
                account = account,
                organizationId = ORGANIZATION,
                name = "Zeros",
                slug = null,
                client = client,
                streams = machine.streams,
                accountPictures = { null },
                preferences = HomePreferences(account, saved, saves, scope),
                saved = saved,
                keptChats = KeptChats(account, savedChats, test.backgroundScope),
                savedSends = disk,
                sends = true,
                isOnline = hasNetwork,
                saves = saves,
                edits = AccountEdits(client, scope),
                scope = scope,
                clock = clock,
                isCloudOff = isCloudOff,
            )
        test.runCurrent()
    }

    fun signsOut() {
        scope.cancel()
        test.runCurrent()
    }

    fun desk(chatId: String = CHAT): ChatDesk = home.desk(workspaceId, chatId)

    /** As the app does it. */
    fun opens(
        chatId: String = CHAT,
        options: () -> SendOptions? = { null },
    ): Screen {
        val desk = desk(chatId)
        val states = mutableListOf<DeskState>()
        val events = mutableListOf<DeskEvent>()
        val job =
            test.backgroundScope.launch {
                launch { desk.state.collect { states += it } }
                launch { desk.events.collect { events += it } }
                launch { home.chats.open(workspaceId, chatId).stayCurrent() }
                desk.attend(options = options)
            }
        test.runCurrent()
        return Screen(desk, job, states, events)
    }

    fun pass(time: Duration = 1.seconds) {
        test.advanceTimeBy(time)
        test.runCurrent()
    }

    // What the server tells

    fun live(
        state: LiveState,
        other: LiveState = LiveState.Idle,
    ) {
        home.heard(mapOf(workspaceId to mapOf(CHAT to state, OTHER to other)))
        test.runCurrent()
    }

    /** It is silent about the workspace. */
    fun isSilent() {
        home.heard(emptyMap())
        test.runCurrent()
    }

    fun shows(
        chatId: String = CHAT,
        build: TroubledChat.() -> Unit,
    ) {
        val chat = chats.getValue(chatId)
        chat.shows(build = build)
        home.notice(LiveNotice.ChatsChanged(workspaceId, mapOf(chatId to chat.revision)))
        test.runCurrent()
    }

    fun changes(change: Workspace.() -> Workspace) {
        workspace = workspace?.change()
        home.notice(LiveNotice.WorkspaceChanged(ORGANIZATION, workspaceId))
        test.runCurrent()
    }

    fun changes(state: WorkspaceState): Unit = changes { copy(state = ServerValue.Known(state)) }

    // The live link

    fun connects() {
        machine.socket.send("""{"type":"ENGINE_READY","instanceId":"one","capabilities":["plan-review-v1"]}""")
        test.runCurrent()
    }

    fun says(frame: JsonObject) {
        machine.socket.send(frame.toString())
        test.runCurrent()
    }

    /** What the phone sent of [type] since the last look, which is answered with [fields]. */
    fun hears(
        type: String,
        fields: String? = null,
        reply: String = "AGENT_RECEIPT",
    ): JsonObject {
        val request = machine.socket.received().last { it["type"].toString() == "\"$type\"" }
        if (fields != null) machine.answer(request, reply, fields)
        test.runCurrent()
        return request
    }

    private suspend fun send(request: HttpRequest): HttpResponse {
        if (!hasNetwork.value) throw IOException("offline")
        val uri = URI(request.url)
        val path = uri.path.removePrefix("/v1/cloud-v2/")
        if ("/extensions" in path) {
            asked += request
            val body = tools.removeFirstOrNull() ?: refuse(404)
            return HttpResponse(200, emptyMap(), body.encodeToByteArray())
        }
        if (path.endsWith("/history")) {
            val asked = FakeChat.request(request)
            if (asked.op == "chats.list") {
                val names = chats.keys.map { ChatSummary(it, null, null) }
                val reply = HistoryReply(ChatList(names, emptyList()), HistoryReply.Owner(workspaceId, ORGANIZATION))
                val body = WireJson.encodeToString(reply)
                return HttpResponse(200, emptyMap(), body.encodeToByteArray())
            }
            return chats
                .getValue(
                    checkNotNull(asked.params.chatId),
                ).send(asked, HistoryReply.Owner(workspaceId, ORGANIZATION))
        }
        if ("/prompts" in path) {
            val text = uri.query.orEmpty() + request.body?.decodeToString().orEmpty()
            return chats.values
                .first { it.id in text }
                .prompts
                .send(request)
        }
        if (path.endsWith("/connect")) return machine.send(request)
        if (path.endsWith("/agent-options")) {
            loginsAsked++
            return HttpResponse(200, emptyMap(), options().encodeToByteArray())
        }
        val workspace = workspace
        val body =
            when {
                path == "workspaces" -> {
                    if (isListUnreachable) throw IOException("no list")
                    val isArchived = ARCHIVED in uri.query.orEmpty()
                    val rows = listOfNotNull(workspace).filter { (it.archivedAt != null) == isArchived }
                    WireJson.encodeToString(WorkspaceListResponse(rows, teamSharing = 1, nextCursor = null))
                }

                path.endsWith("repository-icons") -> {
                    """{"icons":[]}"""
                }

                else -> {
                    val action = path.substringAfterLast('/')
                    if (path.endsWith("lost-work/dismiss")) {
                        starts += "lost-work"
                        this.workspace = workspace?.copy(lostWork = null)
                    }
                    if (action == "start" || action == "recover" || action == "restart") {
                        starts += action
                        holdStart?.await()
                        startRefusal?.let(::refuse)
                        val isLeft = isStopping && action != "restart"
                        val next = if (isLeft) WorkspaceState.Stopping else WorkspaceState.Starting
                        this.workspace = workspace?.copy(state = ServerValue.Known(next))
                    }
                    WireJson.encodeToString(WorkspaceResponse(this.workspace ?: refuse(404)))
                }
            }
        return HttpResponse(200, emptyMap(), body.encodeToByteArray())
    }

    private fun options(): String {
        val agents =
            AgentId.entries.map { agent ->
                AgentOptions.Agent(agent.wireName, agent.name, agent.wireName in logins, null, emptyList())
            }
        return WireJson.encodeToString(AgentOptions(workspaceId, agents, emptyList(), "bypass"))
    }

    private fun refuse(status: Int): Nothing =
        throw HttpResponse(status, emptyMap(), "{}".encodeToByteArray()).exception(now)

    companion object {
        val NOW: Instant = Instant.ofEpochMilli(TroubledChat.START + 3_600_000)

        /** Claude's plan after it stopped waiting for the answer. */
        fun TroubledChat.parkedPlan(state: String = """"status":"pending","rawOutput":{"zerosPlanReview":"2b7e"}""") =
            row(
                "p1",
                "tool",
                """{"kind":"tool","toolCallId":"plan-2b7e","title":"ExitPlanMode","toolKind":"switch_mode",
                "rawInput":{"plan":"# Add the change"},$state}""",
            )

        fun TroubledChat.codexPlan() =
            row("c1", "text", """{"kind":"text","role":"agent","text":"# Codex","codexPlanReady":true}""")

        val PLAN = Frames.plan()

        private val ARCHIVED = "archived=${ArchivedFilter.Only.wireName}"
    }
}
