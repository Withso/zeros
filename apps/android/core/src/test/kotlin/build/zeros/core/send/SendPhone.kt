package build.zeros.core.send

import build.zeros.core.AgentId
import build.zeros.core.CloudClient
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.FakeHistory
import build.zeros.core.chat.Transcript
import build.zeros.core.home.HomePhone
import build.zeros.core.live.LiveState
import build.zeros.core.trouble.Trouble
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.job
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.serialization.json.jsonObject
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import kotlin.test.assertIs
import kotlin.time.Duration

/** One phone with one session open, which the app is started on again and again. */
@OptIn(ExperimentalCoroutinesApi::class)
internal class SendPhone(
    private val test: TestScope,
    private val sends: Boolean = true,
) {
    val server = FakePrompts()
    var targeted = false
    var transcript: Transcript? = null
    val saved = FakeSavedSends()
    val live = MutableStateFlow<LiveState?>(LiveState.Idle)
    val workspace =
        MutableStateFlow<Workspace?>(
            HomePhone.workspace("a").copy(readOnly = false, state = ServerValue.Known(WorkspaceState.Running)),
        )
    val isOnline = MutableStateFlow(true)
    val foreground = MutableStateFlow<Any?>(null)
    var currentLimit: suspend () -> Trouble.UsageLimit? = { null }
    var stillOpen: (suspend () -> Boolean)? = null
    var shift = 0L

    private val clock =
        object : Clock() {
            override fun getZone(): ZoneId = ZoneOffset.UTC

            override fun withZone(zone: ZoneId): Clock = this

            override fun instant(): Instant = Instant.ofEpochMilli(START + test.currentTime + shift)
        }

    /** The messages that the session has. */
    val chat = mutableSetOf<String>()
    var isChatReadable = true
    var files = MessageFiles { _, content -> content }

    /** Takes messages out of the session, as the workspace does it. */
    var takeOut: suspend (messageId: String) -> Unit = { chat -= server.takeOut(it) }

    /** Opens the session on the server, and says whether it was closed. */
    var open: suspend () -> Boolean = { false }
    private var ids = 0
    private var scope: CoroutineScope? = null
    lateinit var sender: ChatSender
        private set

    /** What the phone needs nothing of any more. */
    val gone = mutableListOf<String>()

    val state: SendState get() = sender.state.value

    init {
        server.onWake = { set(WorkspaceState.Starting) }
        val own = checkNotNull(workspace.value).copy(id = FakeHistory.CHAT.workspace.workspaceId)
        server.workspace = WireJson.encodeToJsonElement(Workspace.serializer(), own).jsonObject
        start()
    }

    /** The app is closed, at whatever it was. */
    fun close() {
        scope?.cancel()
        scope = null
    }

    val isOpen: Boolean get() = scope != null

    /** The app is closed and opened again. */
    fun start() {
        close()
        val scope = test.backgroundScope + SupervisorJob(test.backgroundScope.coroutineContext.job)
        this.scope = scope
        sender =
            ChatSender(
                chat = FakeHistory.CHAT,
                account = AccountKey("alpha", "me"),
                client = if (targeted) CloudClient("https://api.example.com", true, server::send) else server.client,
                saved = saved,
                signs =
                    SendSigns(
                        live = live,
                        workspace = workspace,
                        isOnline = isOnline,
                        isInChat = { (it.id in chat).takeIf { isChatReadable } },
                        open = { open() },
                        stillOpen = stillOpen,
                        foreground = foreground,
                        currentLimit = { currentLimit() },
                        transcript = { transcript },
                    ),
                files = { address, content -> files.prepare(address, content) },
                takeOut = { id, _, check ->
                    val current = check(false)
                    if (current) takeOut(id)
                    current
                },
                sends = sends,
                scope = scope,
                clock = clock,
                onGone = { gone += it.content.text },
                newId = { "m${++ids}" },
            )
        test.runCurrent()
    }

    fun wait(time: Duration) {
        test.advanceTimeBy(time)
        test.runCurrent()
    }

    fun become(
        state: WorkspaceState,
        runs: Boolean = true,
    ) {
        set(state)
        if (runs) test.runCurrent()
    }

    private fun set(state: WorkspaceState) {
        server.workspaceState = state
        workspace.value = workspace.value?.copy(state = ServerValue.Known(state))
    }

    fun live(state: LiveState?) {
        live.value = state
        test.runCurrent()
    }

    /** Does something the person taps, as far as it gets at once. */
    fun <T> tap(action: suspend ChatSender.() -> T): T? {
        val result = checkNotNull(scope).async { sender.action() }
        test.runCurrent()
        return if (result.isCompleted) result.getCompleted() else null
    }

    fun type(
        text: String,
        place: SendPlace = SendPlace.Last,
    ): String = assertIs<SendResult.Saved>(tap { send(MessageContent(text), OPTIONS, place) }, "$text can't be sent").id

    /** Says a message of the session in other words. */
    fun sayAgain(
        text: String,
        to: String,
    ): String {
        val replaced = server[text].id
        val result = tap { send(MessageContent(to, expectedRevision = 1), OPTIONS, replaces = replaced) }
        return assertIs<SendResult.Saved>(result, "$to can't be sent").id
    }

    /** The agent takes the message and works on it. */
    fun begin(text: String) {
        server.begin(text)
        chat += server[text].id
        sender.shows(chat.toSet())
        live(LiveState.Working)
    }

    fun end(
        text: String,
        state: PromptState = PromptState.Completed,
    ) {
        server.end(text, state)
        live(LiveState.Idle)
    }

    /** The card above the message field, as `text: reason`. */
    val card: List<String> get() = state.rows.map { "${it.message.content.text}: ${it.reason.short}" }

    /** The bubbles that the session doesn't have yet. */
    val bubbles: List<String> get() =
        state.outgoing.map {
            if (it.hasArrived) it.content.text else "${it.content.text}…"
        }

    private val WaitReason.short: String
        get() = if (this is WaitReason.Problem) "$problem" else "$this"

    companion object {
        const val START = 1_790_000_000_000
        val OPTIONS = SendOptions(AgentId.Claude, model = "opus", effort = "high")
    }
}
