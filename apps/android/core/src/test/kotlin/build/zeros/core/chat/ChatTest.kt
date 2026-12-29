package build.zeros.core.chat

import build.zeros.core.CloudFailure
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.FakeHistory.Companion.CHAT
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

@OptIn(ExperimentalCoroutinesApi::class)
class ChatTest {
    @Test
    fun disconnectedWhileGettingOpeningKeepsTheDownloadedPage() =
        phone { p ->
            p.history.add(401)
            p.history.edit(0, """{"role":"user","text":"Original"}""")
            p.history.edit(1, """{"role":"user","text":"Also","steeredTurnId":"message-0"}""")
            p.history.omitOpening = true
            p.history.afterNext = {
                p.history.afterNext = { p.history.isOnline = false }
            }
            p.chat.refresh()
            assertEquals(400, p.shown?.size)
            assertEquals(p.state.transcript, p.saved.saved[CHAT])
            assertNotNull(p.state.failure)
        }

    /** One session on a phone, and the app started on it again and again. */
    private class Phone(
        private val test: TestScope,
    ) {
        val history = FakeHistory()
        val saved = FakeSavedChats()
        private var scope: CoroutineScope = test.backgroundScope + SupervisorJob()
        var chat = start()
        val state get() = chat.state.value
        val shown get() = state.transcript?.messages

        fun start(): Chat {
            scope.cancel()
            scope = test.backgroundScope + SupervisorJob()
            chat = Chat(CHAT, history.client, KeptChats(AccountKey("alpha", "me"), saved, scope), scope, CLOCK)
            return chat
        }

        /** The session is on screen. */
        fun show(): Job {
            val screen = test.backgroundScope.launch { chat.stayCurrent() }
            test.runCurrent()
            return screen
        }

        /** What the app asked for since the last look. */
        fun asked(): List<String> = history.asked.toList().also { history.asked.clear() }

        fun assertShows(first: Int = 0) {
            assertEquals(history.messages.drop(first), shown)
            assertEquals(history.revision, state.transcript?.revision)
            assertEquals(saved.saved[CHAT], state.transcript)
        }
    }

    private fun phone(test: suspend TestScope.(Phone) -> Unit) = runTest { test(Phone(this)) }

    @Test
    fun `a page starting with a steer finds the actual opening`() =
        phone { phone ->
            phone.history.add(401)
            phone.history.edit(0, """{"role":"user","text":"Original"}""")
            phone.history.edit(1, """{"role":"user","text":"Also","steeredTurnId":"message-0"}""")
            phone.history.omitOpening = true
            phone.chat.refresh()
            phone.assertShows()
            assertEquals("message-0", phone.shown?.first()?.id)
        }

    @Test
    fun `a session opens with its newest messages and goes back page by page`() =
        phone { phone ->
            phone.history.add(1_050)
            phone.chat.refresh()
            assertEquals(listOf("range 0-1", "range 650-1150"), phone.asked())
            phone.assertShows(first = 650)
            assertEquals(NOW, phone.state.readAt)

            phone.chat.loadOlder()
            phone.assertShows(first = 150)
            phone.chat.loadOlder()
            assertEquals(listOf("range 150-650", "range 0-150"), phone.asked())
            phone.assertShows()
            assertTrue(assertNotNull(phone.state.transcript).isComplete)

            phone.chat.loadOlder()
            assertEquals(emptyList(), phone.asked(), "there is nothing before the first message")
        }

    @Test
    fun `an empty session is known to be empty`() =
        phone { phone ->
            assertNull(phone.state.transcript)
            phone.chat.refresh()
            assertEquals(emptyList(), phone.shown)
            phone.history.add()
            phone.chat.refresh()
            phone.assertShows()
        }

    @Test
    fun `only what is new is read and saved`() =
        phone { phone ->
            phone.history.add(3)
            phone.chat.refresh()
            val first = phone.state.transcript
            phone.asked()
            phone.history.edit(1, "{}")
            phone.history.add()
            phone.chat.refresh()
            assertEquals(listOf("since 1"), phone.asked())
            phone.assertShows()
            assertEquals(listOf(null, first), phone.saved.lasts)

            phone.chat.refresh()
            assertEquals(2, phone.saved.lasts.size, "nothing changed")
        }

    @Test
    fun `a copy that couldn't be saved is not taken for saved`() =
        phone { phone ->
            phone.history.add(3)
            phone.chat.refresh()
            val first = phone.state.transcript
            phone.saved.isFull = true
            phone.history.edit(1, "{}")
            phone.chat.refresh()
            assertEquals(first, phone.saved.saved[CHAT])
            phone.saved.isFull = false
            phone.history.add()
            phone.chat.refresh()
            phone.assertShows()
            assertEquals(listOf(null, first), phone.saved.lasts, "the edit is written now as well")
        }

    @Test
    fun `an older page that is newer than the messages here brings the changes in between`() =
        phone { phone ->
            phone.history.add(1_050)
            phone.chat.refresh()
            phone.asked()
            phone.history.edit(900, "{}")
            phone.history.edit(200, "{}")
            phone.history.add(2)
            phone.chat.loadOlder()
            assertEquals(listOf("range 150-650", "since 1"), phone.asked())
            phone.assertShows(first = 150)
        }

    @Test
    fun `a session that was cut is read again`() =
        phone { phone ->
            phone.history.add(20)
            phone.chat.refresh()
            phone.history.cut(5)
            phone.history.add(2, "new")
            phone.asked()
            phone.chat.refresh()
            assertEquals(listOf("since 1", "range 0-500"), phone.asked())
            phone.assertShows()
            assertEquals(
                "5",
                phone.state.transcript
                    ?.historyState
                    ?.beforeEpoch,
            )
        }

    @Test
    fun `a session that is read again goes as far back as before`() =
        phone { phone ->
            phone.history.add(2_000)
            phone.chat.refresh()
            phone.chat.loadOlder()
            phone.chat.loadOlder()
            phone.assertShows(first = 600)
            phone.history.cut(1_990)
            phone.history.add(4, "new")
            phone.chat.refresh()
            // Whoever reads message 700 still does, and nothing between it and the end is missing.
            assertTrue(checkNotNull(phone.shown).first().index <= 600)
            phone.assertShows(first = checkNotNull(phone.shown).first().index)
        }

    @Test
    fun `a page that is too much for the phone is read in smaller parts`() =
        phone { phone ->
            phone.history.add(1_000)
            // About 150 messages.
            phone.history.longest = 20_000
            phone.chat.refresh()
            assertEquals(null, phone.state.failure)
            val first = checkNotNull(phone.shown).first().index
            assertTrue(first in 850..999, "$first of ${phone.asked()}")
            phone.assertShows(first)
            phone.chat.loadOlder()
            assertTrue(checkNotNull(phone.shown).first().index < first)
            phone.assertShows(checkNotNull(phone.shown).first().index)

            phone.history.add(400)
            phone.chat.refresh()
            assertEquals(null, phone.state.failure)
            phone.assertShows(checkNotNull(phone.shown).first().index)
        }

    @Test
    fun `the copy of a very long session is its newest part`() =
        phone { phone ->
            phone.history.add(30)
            val long = "x".repeat(1_000_000)
            repeat(30) { phone.history.edit(it, long) }
            phone.chat.refresh()
            val copy = { checkNotNull(phone.saved.saved[CHAT]) }
            assertEquals(30, phone.shown?.size)
            assertEquals(phone.history.messages.takeLast(8), copy().messages)
            // It isn't cut anew for each message.
            phone.history.add(2)
            phone.chat.refresh()
            assertEquals(phone.history.messages.takeLast(10), copy().messages)

            phone.start().refresh()
            assertEquals(phone.history.messages.takeLast(10), phone.shown)
            phone.chat.loadOlder()
            assertEquals(phone.history.messages, phone.shown)
        }

    @Test
    fun `a session that changes again and again while it is read is read only so often`() =
        phone { phone ->
            phone.history.add(2_000)
            phone.chat.refresh()
            phone.chat.loadOlder()
            phone.chat.loadOlder()
            phone.history.cut(1_990)

            fun changeAgain() {
                phone.history.cut(phone.history.messages.size - 1)
                phone.history.afterNext = ::changeAgain
            }
            phone.history.afterNext = ::changeAgain
            phone.asked()
            phone.chat.refresh()
            assertTrue(phone.asked().size < 20)
            phone.history.afterNext = {}
            phone.chat.refresh()
            phone.assertShows(first = checkNotNull(phone.shown).first().index)
        }

    @Test
    fun `a session that gets shorter while it is read is still found`() =
        phone { phone ->
            phone.history.add(2_000)
            phone.history.afterNext = { phone.history.cut(30) }
            phone.chat.refresh()
            assertEquals(listOf("range 0-1", "range 1600-2100", "range 0-500"), phone.asked())
            phone.assertShows()
        }

    @Test
    fun `without an answer what was read stays, and the next answer goes on from there`() =
        phone { phone ->
            phone.history.add(3)
            phone.chat.refresh()
            phone.history.add()
            phone.history.isOnline = false
            phone.chat.refresh()
            assertEquals(3, phone.shown?.size)
            assertEquals(CloudFailure.Reason.Unreachable, phone.state.failure?.reason)
            assertFalse(phone.state.isLoading)

            phone.history.isOnline = true
            phone.chat.refresh()
            phone.assertShows()
            assertNull(phone.state.failure)
        }

    @Test
    fun `a later start shows the saved copy without a network`() =
        phone { phone ->
            phone.history.add(3)
            phone.chat.refresh()
            phone.history.isOnline = false
            phone.start()
            phone.chat.refresh()
            phone.assertShows()
            assertNull(phone.state.readAt, "the server said nothing yet")
            assertNotNull(phone.state.failure)

            phone.history.isOnline = true
            phone.history.add()
            phone.asked()
            phone.chat.refresh()
            assertEquals(listOf("since 1"), phone.asked())
            phone.assertShows()
        }

    @Test
    fun `a session that is gone leaves nothing on the phone`() =
        phone { phone ->
            phone.history.add(3)
            phone.chat.refresh()
            phone.history.refusals += 503
            phone.chat.refresh()
            assertNotNull(phone.saved.saved[CHAT], "not now is not never")
            phone.history.refusals += 404
            phone.chat.refresh()
            assertNull(phone.state.transcript)
            assertEquals(404, phone.state.failure?.status)
            assertEquals(emptyMap(), phone.saved.saved)
        }

    @Test
    fun `after the end of the access nothing is shown, and a late answer brings nothing back`() =
        phone { phone ->
            phone.history.add(3)
            phone.show()
            phone.history.add()
            phone.asked()
            val hold = CompletableDeferred<Unit>()
            phone.history.hold = hold
            phone.chat.announce(phone.history.revision)
            runCurrent()
            phone.chat.end()
            assertNull(phone.state.transcript)
            assertEquals(404, phone.state.failure?.status)

            hold.complete(Unit)
            runCurrent()
            phone.chat.refresh()
            phone.chat.loadOlder()
            assertNull(phone.state.transcript)
            assertFalse(phone.state.isLoading || phone.state.isLoadingOlder)
            assertEquals(1, phone.asked().size)
        }

    @Test
    fun `on screen a session follows what the server says`() =
        phone { phone ->
            phone.history.add(3)
            val screen = phone.show()
            phone.assertShows()
            phone.asked()

            phone.chat.announce(1)
            runCurrent()
            assertEquals(emptyList(), phone.asked(), "that is here already")
            phone.history.add()
            phone.chat.announce(phone.history.revision)
            runCurrent()
            phone.assertShows()
            phone.chat.askAgain()
            runCurrent()
            assertEquals(listOf("since 1", "since 2"), phone.asked())

            screen.cancel()
            phone.history.add()
            phone.chat.announce(phone.history.revision)
            runCurrent()
            assertEquals(emptyList(), phone.asked(), "nobody looks")
            phone.show()
            phone.assertShows()
        }

    @Test
    fun `many announcements during one read take one more read`() =
        phone { phone ->
            phone.history.add(3)
            phone.show()
            phone.asked()
            val hold = CompletableDeferred<Unit>()
            phone.history.hold = hold
            repeat(50) {
                phone.history.add()
                phone.chat.announce(phone.history.revision)
                runCurrent()
            }
            hold.complete(Unit)
            runCurrent()
            assertEquals(listOf("since 1", "since 2"), phone.asked())
            phone.assertShows()
        }

    @Test
    fun `an announcement the server doesn't back isn't asked for again and again`() =
        phone { phone ->
            phone.history.add(3)
            phone.show()
            phone.asked()
            phone.chat.announce(99)
            advanceTimeBy(5.minutes)
            assertEquals(listOf("since 1"), phone.asked())
        }

    @Test
    fun `on screen a read that failed is tried again, less and less often`() =
        phone { phone ->
            phone.history.add(3)
            phone.show()
            phone.history.add()
            phone.asked()
            repeat(3) { phone.history.refusals += 503 }
            phone.chat.announce(phone.history.revision)
            runCurrent()
            assertEquals(1, phone.asked().size)
            advanceTimeBy(3.seconds)
            assertEquals(1, phone.asked().size)
            advanceTimeBy(1.minutes)
            assertEquals(2, phone.asked().size)
            phone.assertShows()

            phone.history.isOnline = false
            phone.chat.askAgain()
            advanceTimeBy(10.minutes)
            phone.history.isOnline = true
            phone.history.add()
            phone.chat.askAgain()
            runCurrent()
            phone.assertShows()
        }

    @Test
    fun `leaving the screen doesn't stop a read that others wait for`() =
        phone { phone ->
            phone.history.add(3)
            val hold = CompletableDeferred<Unit>()
            phone.history.hold = hold
            val screen = phone.show()
            assertTrue(phone.state.isLoading)
            screen.cancel()
            hold.complete(Unit)
            runCurrent()
            assertFalse(phone.state.isLoading)
            phone.assertShows()
        }

    @Test
    fun `older messages can be asked for while new ones arrive`() =
        phone { phone ->
            phone.history.add(1_050)
            phone.show()
            val hold = CompletableDeferred<Unit>()
            phone.history.hold = hold
            backgroundScope.launch { phone.chat.loadOlder() }
            runCurrent()
            assertTrue(phone.state.isLoadingOlder)
            phone.history.add()
            phone.chat.announce(phone.history.revision)
            runCurrent()
            hold.complete(Unit)
            runCurrent()
            assertFalse(phone.state.isLoadingOlder)
            phone.assertShows(first = 150)
        }

    private companion object {
        val NOW: Instant = Instant.ofEpochSecond(1_766_000_000)
        val CLOCK: Clock = Clock.fixed(NOW, ZoneOffset.UTC)
    }
}
