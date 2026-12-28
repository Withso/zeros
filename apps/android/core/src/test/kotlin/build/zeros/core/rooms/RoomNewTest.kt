package build.zeros.core.rooms

import build.zeros.core.live.LiveNotice
import build.zeros.core.rooms.RoomPhone.Companion.phone
import kotlinx.coroutines.CompletableDeferred
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** A new session, from the empty page to its name. */
class RoomNewTest {
    private val RoomPhone.edits get() = server.news().filter { it.startsWith("edit") }

    @Test
    fun onlyALocallyCreatedFirstMessageCanSkipTheList() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { keep(setOf("new-1")) }
            phone.wait(5.seconds)
            phone.server.news()
            assertTrue(phone.rooms.stillOpen("new-1"))
            assertTrue(phone.server.news().isEmpty())
            phone.start()
            phone.server.news()
            assertTrue(phone.rooms.stillOpen("new-1"))
            assertTrue("chats" in phone.server.news())
            phone.does { start() }
            phone.does { accepted("new-2", "first", "Words") }
            phone.server.news()
            assertTrue(phone.rooms.stillOpen("new-2"))
            assertTrue("chats" in phone.server.news())
        }

    @Test
    fun `a new one is only on this phone`() =
        phone { phone ->
            phone.start()
            phone.server.news()
            phone.does { start() }
            assertEquals("new-1", phone.current)
            assertEquals(Room("new-1", title = null, at = phone.clock.instant(), isNew = true), phone.state.current)
            assertEquals("new-1", phone.open?.first())
            phone.wait(20.seconds)
            assertFalse(phone.server.asked.any { "new-1" in it })
        }

    @Test
    fun `it is gone once another one is shown, unless words wait in it`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { show("rows") }
            assertNull(phone.state.room("new-1"))

            phone.does { start() }
            phone.does { keep(setOf("new-2")) }
            phone.does { show("rows") }
            assertTrue(phone.room("new-2").isNew)
            phone.wait(5.seconds)
            phone.start()
            assertTrue(phone.room("new-2").isNew)
            phone.does { keep(emptySet()) }
            assertNull(phone.state.room("new-2"))
        }

    @Test
    fun `words that the phone couldn't send bring it back after it was left`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { keep(setOf("new-1")) }
            phone.does { rename("new-1", "The login") }
            phone.does { keep(emptySet()) }
            phone.does { show("rows") }
            assertNull(phone.state.room("new-1"))
            phone.does { keep(setOf("new-1")) }
            assertTrue(phone.room("new-1").isNew)
            assertEquals("The login", phone.room("new-1").title)
        }

    @Test
    fun `a new one keeps the name that the person gave it when its first message arrives as the app starts`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { keep(setOf("new-1")) }
            phone.does { rename("new-1", "The login") }
            phone.wait(5.seconds)
            phone.server.titles += "Fix The Login Button."
            phone.server.add("new-1")
            phone.saved.gate = CompletableDeferred()
            phone.start()
            phone.does { accepted("new-1", "message", "Please fix the login button") }
            phone.saved.gate.complete(Unit)
            phone.wait(5.seconds)
            assertFalse(phone.room("new-1").isNew)
            assertEquals("The login", phone.room("new-1").title)
            assertEquals("The login", phone.server.chat("new-1").title)
        }

    @Test
    fun `words written before any list was here bring it back at the next start`() =
        phone { phone ->
            phone.server.isOnline = false
            phone.start()
            phone.does { start() }
            phone.does { keep(setOf("new-1")) }
            phone.wait(5.seconds)

            phone.start()
            assertNull(phone.open)
            phone.server.isOnline = true
            phone.wait(1.minutes)
            assertEquals("new-1", phone.current)
            assertTrue(phone.room("new-1").isNew)
        }

    @Test
    fun `words and their session stay together when the app ends right after the first ones`() =
        phone { phone ->
            phone.start()
            phone.wait(5.seconds)
            phone.does { start() }
            phone.does { keep(setOf("new-1")) }
            phone.server.isOnline = false
            phone.start()
            phone.does { keep(setOf("new-1")) }
            assertEquals("new-1", phone.current)
            assertTrue(phone.room("new-1").isNew)
        }

    @Test
    fun `words whose session was never saved bring it back`() =
        phone { phone ->
            phone.start()
            phone.does { keep(setOf("typed", "rows")) }
            assertTrue(phone.room("typed").isNew)
            assertFalse(phone.room("rows").isNew)
            assertEquals("rows", phone.current)

            // Before the list is here, a session that the phone doesn't know can be anyone's.
            phone.server.add("later", "From the Mac")
            phone.server.isOnline = false
            phone.start()
            phone.does { keep(setOf("typed", "later", "other")) }
            assertNull(phone.state.room("later"))
            phone.server.isOnline = true
            phone.wait(5.seconds)
            assertFalse(phone.room("later").isNew)
            assertTrue(phone.room("other").isNew)
        }

    @Test
    fun `a saved one whose words are gone goes too, but not one that was just begun`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { keep(setOf("new-1")) }
            phone.start()
            assertEquals("new-1", phone.current)
            phone.does { keep(emptySet()) }
            assertNull(phone.state.room("new-1"))
            assertEquals("rows", phone.current)

            phone.does { start() }
            phone.does { keep(setOf("new-2")) }
            phone.does { keep(emptySet()) }
            assertEquals("new-2", phone.current)
        }

    @Test
    fun `words in a session that was deleted don't make it a new one`() =
        phone { phone ->
            phone.start()
            phone.does { keep(setOf("easing", "elsewhere")) }
            phone.server.delete("easing")
            phone.server.delete("elsewhere")
            phone.does { heard(LiveNotice.Everything) }
            phone.wait(1.seconds)
            assertNull(phone.state.room("easing"))
            assertNull(phone.state.room("elsewhere"))
        }

    @Test
    fun `the words of a closed one can go once it can't be brought back`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { keep(setOf("new-1")) }
            phone.does { close("new-1") }
            phone.does { keep(setOf("new-1", "rows")) }
            assertNull(phone.state.room("new-1"))
            assertEquals(emptySet(), phone.rooms.dropped.value)
            phone.does { undo() }
            assertEquals("new-1", phone.current)

            phone.does { close("new-1") }
            phone.does { forgetClosed(checkNotNull(state.value.justClosed)) }
            assertEquals(setOf("new-1"), phone.rooms.dropped.value)
            phone.does { keep(setOf("new-1")) }
            assertNull(phone.state.room("new-1"))
        }

    @Test
    fun `one with messages that never left is closed only with a yes`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { rename("new-1", "Planned") }
            phone.does { keep(setOf("new-1")) }
            phone.unsent["new-1"] = 2
            phone.does { close("new-1") }
            assertEquals("new-1", phone.state.question?.id)
            assertEquals(2, phone.state.unsent)
            assertEquals("new-1", phone.current)
            assertEquals(emptyMap(), phone.waiting)

            phone.does { answer(closes = false) }
            assertNull(phone.state.question)
            assertEquals("Planned", phone.room("new-1").title)
            assertEquals(emptyMap(), phone.waiting)

            phone.does { close("new-1") }
            phone.does { answer(closes = true) }
            assertNull(phone.state.question)
            assertNull(phone.state.room("new-1"))
            assertEquals("new-1", phone.state.justClosed?.id)
            assertEquals(mapOf("new-1" to "held"), phone.waiting)
            phone.does { undo() }
            assertEquals(mapOf("new-1" to "free"), phone.waiting)
            assertEquals("new-1", phone.current)
            assertEquals("Planned", phone.room("new-1").title)
        }

    @Test
    fun `it can come back even if its messages weren't told of yet`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.unsent["new-1"] = 1
            phone.does { close("new-1") }
            phone.does { answer(closes = true) }
            assertEquals("new-1", phone.state.justClosed?.id)
            phone.does { undo() }
            assertEquals("new-1", phone.current)
        }

    @Test
    fun `the question goes once the server has the message, and the next close asks nothing`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { keep(setOf("new-1")) }
            phone.unsent["new-1"] = 1
            phone.does { close("new-1") }
            phone.server.add("new-1")
            phone.does { accepted("new-1", "message", "Hello") }
            assertNull(phone.state.question)
            assertEquals(0, phone.state.unsent)
            phone.does { answer(closes = true) }
            assertFalse(phone.room("new-1").isClosed)
        }

    /** Closed while its first message is on its way. */
    private fun closing(test: suspend (RoomPhone) -> Unit) =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { rename("new-1", "Planned") }
            phone.does { keep(setOf("new-1")) }
            phone.does { close("new-1") }
            assertEquals(mapOf("new-1" to "held"), phone.waiting)
            test(phone)
        }

    private fun RoomPhone.arrive() {
        server.add("new-1").isBusy = true
        does { accepted("new-1", "message", "Hello") }
    }

    @Test
    fun `what waits in a closed one is held as long as it can come back`() =
        closing { phone ->
            phone.does { undo() }
            assertEquals(mapOf("new-1" to "free"), phone.waiting)

            phone.does { close("new-1") }
            phone.does { close("note") }
            assertEquals(mapOf("new-1" to "deleted"), phone.waiting)
            assertEquals(setOf("new-1"), phone.rooms.dropped.value)
        }

    @Test
    fun `it comes back when the phone has no room to delete what waits`() =
        closing { phone ->
            phone.isFull = true
            phone.does { forgetClosed(checkNotNull(state.value.justClosed)) }
            assertEquals(mapOf("new-1" to "free"), phone.waiting)
            assertEquals("Planned", phone.room("new-1").title)
            assertEquals(RoomEdit.Close, phone.state.refusal?.edit)
            assertEquals(emptySet(), phone.rooms.dropped.value)
        }

    @Test
    fun `a first message that arrives after all closes its session on the server too`() =
        closing { phone ->
            phone.does { leave() }
            phone.does { appear() }
            phone.arrive()
            assertTrue(phone.room("new-1").isClosed)
            phone.wait(5.seconds)
            assertTrue(phone.server.chat("new-1").isClosed)
            assertFalse(phone.server.chat("new-1").isBusy)
            assertTrue(phone.room("new-1").isClosed)
            assertEquals("rows", phone.current)
        }

    @Test
    fun `the list can have it before the phone hears that its message arrived`() =
        closing { phone ->
            phone.does { forgetClosed(checkNotNull(state.value.justClosed)) }
            phone.server.add("new-1").isBusy = true
            phone.does { heard(LiveNotice.Everything) }
            phone.wait(5.seconds)
            assertTrue(phone.server.chat("new-1").isClosed)
            phone.does { accepted("new-1", "message", "Hello") }
            phone.wait(5.seconds)
            assertTrue(phone.room("new-1").isClosed)
            assertEquals(1, phone.edits.count { "archived" in it })
        }

    @Test
    fun `one that arrives while it can come back waits for that`() =
        closing { phone ->
            phone.arrive()
            phone.wait(2.seconds)
            assertNull(phone.state.room("new-1"))
            assertTrue(phone.server.chat("new-1").isBusy)
            phone.does { undo() }
            assertEquals("new-1", phone.current)
            assertFalse(phone.room("new-1").isNew)
            phone.wait(5.seconds)
            assertEquals("Planned", phone.room("new-1").title)
            assertTrue(phone.server.chat("new-1").isBusy)
        }

    @Test
    fun `one that arrived while it could come back is closed there once it can't`() =
        closing { phone ->
            phone.arrive()
            phone.wait(2.seconds)
            phone.does { forgetClosed(checkNotNull(state.value.justClosed)) }
            assertTrue(phone.room("new-1").isClosed)
            phone.wait(5.seconds)
            assertTrue(phone.server.chat("new-1").isClosed)
            assertEquals(mapOf("new-1" to "deleted"), phone.waiting)
            assertEquals(emptySet(), phone.rooms.dropped.value)
        }

    @Test
    fun `one that can't be closed there is open again and says so`() =
        closing { phone ->
            phone.does { forgetClosed(checkNotNull(state.value.justClosed)) }
            phone.server.refusals += Triple("stop", 409, "worker_update_required")
            phone.arrive()
            phone.wait(5.seconds)
            assertFalse(phone.room("new-1").isClosed)
            assertEquals(RoomEdit.Close, phone.state.refusal?.edit)
        }

    @Test
    fun `another new one takes the place of an empty one`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { start() }
            assertEquals(1, phone.state.open?.count { it.isNew })
        }

    @Test
    fun `closing an empty one is no news, but words in it can be brought back`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { close("new-1") }
            assertEquals("rows", phone.current)
            assertNull(phone.state.justClosed)

            phone.does { start() }
            phone.does { keep(setOf("new-2")) }
            phone.does { close("new-2") }
            assertEquals("new-2", phone.state.justClosed?.id)
            assertNull(phone.state.room("new-2"))
            phone.does { undo() }
            assertEquals("new-2", phone.current)
            assertEquals(emptyList(), phone.edits)
        }

    @Test
    fun `its first message makes it a real one, with a name from the server`() =
        phone { phone ->
            phone.server.titles += "Fix The Login Button."
            phone.start()
            phone.does { start() }
            phone.server.add("new-1")
            phone.does { accepted("new-1", "message", " Please fix the login button ") }
            assertFalse(phone.room("new-1").isNew)
            assertEquals("Please fix the login button", phone.room("new-1").line)
            phone.wait(2.seconds)
            assertEquals("Fix The Login Button", phone.room("new-1").title)
            assertEquals("Fix The Login Button", phone.server.chat("new-1").title)
            assertTrue("onlyIfUntitled" in phone.server.asked.single { it.startsWith("edit ") })
            assertTrue("chat-titles new-1 message: Please fix the login button" in phone.server.news())
        }

    @Test
    fun `it stays in the list while the server's own doesn't have it yet`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { accepted("new-1", "message", "Hello there") }
            phone.does { show("rows") }
            phone.wait(20.seconds)
            assertEquals("Hello there", phone.room("new-1").line)
            phone.server.delete("new-1".also { phone.server.add(it) })
            phone.does { heard(LiveNotice.Everything) }
            phone.wait(1.seconds)
            assertNull(phone.state.room("new-1"))
        }

    @Test
    fun `asks once more for a name and then takes the first words`() =
        phone { phone ->
            phone.server.titles += listOf(null, "Too short")
            phone.start()
            phone.does { start() }
            phone.server.add("new-1")
            phone.does {
                accepted(
                    "new-1",
                    "message",
                    "why does https://example.com/?key=1 fail on `main` so often now?",
                )
            }
            phone.wait(1.seconds)
            assertNull(phone.room("new-1").title)
            phone.wait(3.seconds)
            assertEquals("why does fail on main so", phone.server.chat("new-1").title)
            val asked = phone.server.news().filter { it.startsWith("chat-titles") }
            assertEquals(listOf("message", "message#2"), asked.map { it.split(' ')[2].removeSuffix(":") })
        }

    @Test
    fun `never names one over the name a person gave, here or elsewhere`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.server.add("new-1")
            val hold = CompletableDeferred<Unit>()
            phone.server.holds["chat-titles"] = hold
            phone.server.titles += "What The Server Says"
            phone.does { accepted("new-1", "message", "Hello") }
            phone.does { rename("new-1", "Mine") }
            hold.complete(Unit)
            phone.wait(5.seconds)
            assertEquals("Mine", phone.server.chat("new-1").title)

            phone.does { start() }
            phone.server.add("new-2")
            phone.server.titles += "What The Server Says"
            val second = CompletableDeferred<Unit>()
            phone.server.holds["chat-titles"] = second
            phone.does { accepted("new-2", "message", "Hello") }
            phone.server.chat("new-2").let { it.summary = it.summary.copy(title = "From the Mac") }
            second.complete(Unit)
            phone.wait(5.seconds)
            assertEquals("From the Mac", phone.server.chat("new-2").title)
            assertEquals("From the Mac", phone.room("new-2").title)
        }

    @Test
    fun `a name that was given before the first message goes to the server after it`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { rename("new-1", "Planned") }
            assertEquals("Planned", phone.room("new-1").title)
            assertEquals(emptyList(), phone.edits)
            phone.server.add("new-1")
            phone.does { accepted("new-1", "message", "Hello") }
            phone.wait(1.seconds)
            assertEquals("Planned", phone.server.chat("new-1").title)
            assertFalse("onlyIfUntitled" in phone.server.asked.single { it.startsWith("edit ") })
            assertFalse(phone.server.asked.any { it.startsWith("chat-titles") })
        }

    @Test
    fun `a name for one that the server has already goes there`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { keep(setOf("new-1")) }
            phone.server.add("new-1")
            phone.does { heard(LiveNotice.Everything) }
            phone.wait(5.seconds)
            assertFalse(phone.room("new-1").isNew)
            phone.does { rename("new-1", "My name") }
            assertEquals("My name", phone.server.chat("new-1").title)
        }

    @Test
    fun `only the first message names it`() =
        phone { phone ->
            phone.server.add("old")
            phone.server.say("old", "Earlier")
            phone.start()
            phone.does { accepted("old", "message", "Hello") }
            phone.does { accepted("rows", "message", "Hello") }
            phone.does { start() }
            phone.server.add("new-1")
            phone.does {
                accepted("new-1", "message", "One")
                accepted("new-1", "message", "One")
                accepted("new-1", "other", "Two")
            }
            phone.wait(1.minutes)
            val asked = phone.server.news().filter { it.startsWith("chat-titles") }
            assertEquals(listOf("chat-titles new-1 message: One", "chat-titles new-1 message#2: One"), asked)
        }

    @Test
    fun `saves the name later when the server is away for a moment`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.server.add("new-1")
            phone.does { accepted("new-1", "message", "Count the open windows") }
            phone.server.isOnline = false
            phone.wait(30.seconds)
            phone.server.isOnline = true
            phone.wait(1.minutes)
            assertEquals("Count the open windows", phone.server.chat("new-1").title)
        }
}
