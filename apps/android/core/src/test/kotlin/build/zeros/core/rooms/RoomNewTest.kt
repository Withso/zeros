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
            phone.does { keep("new-2", hasWords = true) }
            phone.does { show("rows") }
            assertTrue(phone.room("new-2").isNew)
            phone.wait(5.seconds)
            phone.start()
            assertTrue(phone.room("new-2").isNew)
            phone.does { keep("new-2", hasWords = false) }
            assertNull(phone.state.room("new-2"))
        }

    @Test
    fun `words written before any list was here bring it back at the next start`() =
        phone { phone ->
            phone.server.isOnline = false
            phone.start()
            phone.does { start() }
            phone.does { keep("new-1", hasWords = true) }
            phone.wait(5.seconds)

            phone.start()
            assertNull(phone.open)
            phone.server.isOnline = true
            phone.wait(1.minutes)
            assertEquals("new-1", phone.current)
            assertTrue(phone.room("new-1").isNew)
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
            phone.does { keep("new-2", hasWords = true) }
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
            assertFalse(phone.server.asked.any { it.startsWith("chat-titles") })
        }

    @Test
    fun `a name for one that the server has already goes there`() =
        phone { phone ->
            phone.start()
            phone.does { start() }
            phone.does { keep("new-1", hasWords = true) }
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
