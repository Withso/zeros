package build.zeros.core.rooms

import build.zeros.core.FakeSavedReads
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.auth.AccountKey
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals

/** Which sessions finished while nobody looked, in all workspaces of an organization. */
@OptIn(ExperimentalCoroutinesApi::class)
class RoomUnreadTest {
    private val saved = FakeSavedReads()
    private val account = AccountKey("alpha", "me")
    private var scope: CoroutineScope? = null

    private fun TestScope.start(): RoomUnread {
        scope?.cancel()
        val next = backgroundScope + SupervisorJob()
        scope = next
        return RoomUnread(account, "org", saved, next).also { runCurrent() }
    }

    private fun TestScope.after(change: () -> Unit) {
        change()
        runCurrent()
    }

    private fun turns(vararg turns: Pair<String, LiveState>) = mapOf("w" to turns.toMap())

    @Test
    fun `counts one that finished`() =
        runTest {
            val unread = start()
            after { unread.heard(turns("a" to LiveState.Working, "b" to LiveState.Waiting, "c" to LiveState.Working)) }
            assertEquals(emptyMap(), unread.rooms.value)
            after { unread.heard(turns("a" to LiveState.Failed, "b" to LiveState.Working)) }
            assertEquals(mapOf("w" to setOf("a", "c")), unread.rooms.value)
        }

    @Test
    fun `doesn't count one that was stopped, that waits, or that has a message behind it`() =
        runTest {
            val unread = start()
            after { unread.heard(turns("a" to LiveState.Working, "b" to LiveState.Working, "c" to LiveState.Working)) }
            after { unread.heard(turns("a" to LiveState.Stopping, "b" to LiveState.Waiting, "c" to LiveState.Queued)) }
            after { unread.heard(turns("b" to LiveState.Waiting, "c" to LiveState.Queued)) }
            assertEquals(emptyMap(), unread.rooms.value)
            after { unread.heard(turns()) }
            assertEquals(mapOf("w" to setOf("b", "c")), unread.rooms.value)
        }

    @Test
    fun `a workspace that isn't heard of any more says nothing`() =
        runTest {
            val unread = start()
            after { unread.heard(turns("a" to LiveState.Working)) }
            after { unread.heard(emptyMap()) }
            assertEquals(emptyMap(), unread.rooms.value)
            after { unread.heard(turns()) }
            assertEquals(mapOf("w" to setOf("a")), unread.rooms.value)
        }

    @Test
    fun `the one on screen is read, and only that one`() =
        runTest {
            val unread = start()
            after { unread.show("W", "a") }
            after { unread.heard(turns("a" to LiveState.Working, "b" to LiveState.Working)) }
            after { unread.heard(turns()) }
            assertEquals(mapOf("w" to setOf("b")), unread.rooms.value)
            after { unread.show("w", "b") }
            assertEquals(emptyMap(), unread.rooms.value)
            after { unread.show("another", null) }
            after { unread.heard(turns("b" to LiveState.Working)) }
            after { unread.heard(turns()) }
            assertEquals(emptyMap(), unread.rooms.value)
        }

    @Test
    fun `is there after the next start, also when it finished in between`() =
        runTest {
            val first = start()
            after { first.heard(turns("a" to LiveState.Working, "b" to LiveState.Working)) }
            after { first.heard(turns("b" to LiveState.Working)) }
            val second = start()
            assertEquals(mapOf("w" to setOf("a")), second.rooms.value)
            after { second.heard(turns()) }
            assertEquals(mapOf("w" to setOf("a", "b")), second.rooms.value)
        }

    @Test
    fun `what is forgotten before the copy is read stays forgotten`() =
        runTest {
            val first = start()
            after {
                first.mark("w", "a")
                first.mark("gone", "b")
                first.mark("w", "c")
            }
            scope?.cancel()
            val next = RoomUnread(account, "org", saved, (backgroundScope + SupervisorJob()).also { scope = it })
            next.forget("w", "a")
            next.remove("GONE")
            runCurrent()
            assertEquals(mapOf("w" to setOf("c")), next.rooms.value)
        }

    @Test
    fun `keeps the newest 256`() =
        runTest {
            val unread = start()
            after { repeat(300) { unread.mark("w", "$it") } }
            assertEquals((44 until 300).map { "$it" }.toSet(), unread.rooms.value["w"])
        }

    @Test
    fun `starts anew when the copy can't be read`() =
        runTest {
            val change = SavedReadChange(SavedReadOwner.Organization("org"), "rooms.unread", "not json")
            saved.save(account, listOf(change), Instant.EPOCH)
            val unread = start()
            after { unread.mark("w", "a") }
            assertEquals(mapOf("w" to setOf("a")), start().rooms.value)
        }
}
