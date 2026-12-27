package build.zeros.core.rooms

import build.zeros.core.CloudClient
import build.zeros.core.FakeSavedReads
import build.zeros.core.Placement
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.home.HomePhone
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import build.zeros.core.send.Cleared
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
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes

/** One phone with one workspace open, and the app started on it again and again. */
@OptIn(ExperimentalCoroutinesApi::class)
internal class RoomPhone(
    private val test: TestScope,
) {
    val server = RoomServer()
    val saved = FakeSavedReads()
    private val account = AccountKey("alpha", "me")
    val clock =
        object : Clock() {
            override fun getZone(): ZoneId = ZoneOffset.UTC

            override fun withZone(zone: ZoneId): Clock = this

            override fun instant(): Instant = Instant.ofEpochMilli(NOW + test.currentTime)
        }

    /** The person's own, so everything is allowed. */
    val workspace =
        MutableStateFlow<Workspace?>(
            HomePhone.workspace("a").copy(chatEdits = 1, readOnly = null, canExecute = null, canManage = null),
        )
    val agents = MutableStateFlow<Map<String, LiveState>>(emptyMap())
    lateinit var unread: RoomUnread
        private set
    lateinit var rooms: WorkspaceRooms
        private set

    /** What became of the messages that wait in a session. */
    val waiting = mutableMapOf<String, String>()

    /** How many messages wait in a session. */
    val unsent = mutableMapOf<String, Int>()
    var isFull = false
    private var scope = newScope()
    private var made = 0

    val state get() = rooms.state.value
    val open get() = state.open?.map { it.id }
    val closed get() = state.closed.map { it.id }
    val current get() = state.current?.id

    fun room(id: String): Room = checkNotNull(state.room(id)) { "no $id" }

    /** It ends with the test, because some of what runs in it never does by itself. */
    private fun newScope(): CoroutineScope =
        test.backgroundScope + SupervisorJob(test.backgroundScope.coroutineContext.job)

    /** Without [isShown] nobody looks at the workspace yet. */
    fun start(isShown: Boolean = true) {
        scope.cancel()
        scope = newScope()
        unread = RoomUnread(account, HomePhone.ORGANIZATION, saved, scope, clock)
        val client = CloudClient("https://api.example.com", server::send)
        rooms =
            WorkspaceRooms(
                account = account,
                address = ADDRESS,
                client = client,
                saved = saved,
                viewerId = "me",
                workspace = workspace,
                agents = agents,
                unread = unread,
                waiting = Waiting(),
                edits = AccountEdits(client, scope).open(ADDRESS),
                scope = scope,
                clock = clock,
                newId = { "new-${++made}" },
            )
        if (isShown) rooms.appear()
        test.runCurrent()
    }

    private inner class Waiting : WaitingMessages {
        override suspend fun count(chat: ChatAddress) = unsent[chat.chatId] ?: 0

        override suspend fun hold(
            chat: ChatAddress,
            isHeld: Boolean,
        ): Boolean {
            note(chat, if (isHeld) "held" else "free")
            return true
        }

        override suspend fun clear(chat: ChatAddress): Cleared {
            if (isFull) return Cleared.NotSaved
            note(chat, "deleted")
            return Cleared.All
        }

        override suspend fun pause(chat: ChatAddress): Boolean {
            val isNew = waiting[chat.chatId] == "waits"
            if (isNew) note(chat, "paused")
            return isNew
        }

        override suspend fun resume(chat: ChatAddress) = note(chat, "waits")

        private fun note(
            chat: ChatAddress,
            now: String,
        ) {
            check(chat.workspace == ADDRESS)
            waiting[chat.chatId] = now
        }
    }

    /** What the agents do now, as the live connection says it to everyone. */
    fun hear(vararg turns: Pair<String, LiveState>) {
        agents.value = turns.toMap()
        unread.heard(mapOf(ADDRESS.workspaceId to turns.toMap()))
        test.runCurrent()
    }

    fun notice(vararg ids: String) {
        val revisions = ids.associateWith { server.chat(it).revision }
        rooms.heard(LiveNotice.ChatsChanged(ADDRESS.workspaceId, revisions))
        test.runCurrent()
    }

    fun follow(id: String): Job {
        val row = test.backgroundScope.launch { rooms.follow(id) }
        test.runCurrent()
        return row
    }

    fun does(change: WorkspaceRooms.() -> Unit) {
        rooms.change()
        test.runCurrent()
    }

    fun wait(time: Duration) {
        test.advanceTimeBy(time)
        test.runCurrent()
    }

    companion object {
        /** In milliseconds. */
        const val NOW = 1_790_000_000_000
        val ADDRESS = WorkspaceAddress(Placement.Cloud, HomePhone.ORGANIZATION, HomePhone.id("a"))

        fun ago(time: Duration): Long = NOW - time.inWholeMilliseconds

        /** Four open and two closed sessions, the newest first. */
        fun RoomServer.addSix() {
            add("rows", "Working rows", ago(10.minutes))
            add("snapshots", "Snapshots on both phones", ago(20.minutes))
            add("easing", "Easing on the desktop", ago(30.minutes))
            add("note", "Release note", ago(40.minutes))
            add("film", "First try with a film", ago(50.minutes), isClosed = true)
            add("loader", "Which loader?", ago(60.minutes), isClosed = true)
        }

        fun phone(
            fill: RoomServer.() -> Unit = { addSix() },
            test: suspend TestScope.(RoomPhone) -> Unit,
        ) = runTest {
            val phone = RoomPhone(this)
            phone.server.fill()
            test(phone)
        }
    }
}
