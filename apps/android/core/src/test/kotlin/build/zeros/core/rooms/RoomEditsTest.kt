package build.zeros.core.rooms

import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import build.zeros.core.rooms.RoomPhone.Companion.addSix
import build.zeros.core.rooms.RoomPhone.Companion.phone
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** Rename, close, undo and reopen: what shows at once, what the server is asked, and what happens when it refuses. */
class RoomEditsTest {
    private val RoomPhone.edits get() = server.news().filter { it.startsWith("edit") || it.startsWith("stop") }

    // Rename.

    @Test
    fun `a new name shows at once and goes to the server without the space around it`() =
        phone { phone ->
            phone.start()
            phone.server.holds["edit"] = CompletableDeferred()
            phone.does { rename("rows", "  Rows\tthat move ") }
            assertEquals("Rows that move", phone.room("rows").title)
            assertEquals(listOf("""edit rows {"title":"Rows that move"}"""), phone.edits)
        }

    @Test
    fun `an empty, a too long and the same name do nothing`() =
        phone { phone ->
            phone.start()
            phone.does {
                rename("rows", "   ")
                rename("rows", "x".repeat(121))
                rename("rows", "Working rows ")
            }
            assertEquals(emptyList(), phone.edits)
            phone.does { rename("rows", "x".repeat(120)) }
            assertEquals(120, phone.room("rows").title?.length)
        }

    @Test
    fun `a name that the server refuses is put back, and the person hears of it`() =
        phone { phone ->
            phone.start()
            phone.server.refusals += Triple("edit", 409, "worker_update_required")
            phone.does { rename("rows", "Other") }
            assertEquals("Working rows", phone.room("rows").title)
            val refusal = assertNotNull(phone.state.refusal)
            assertEquals(RoomEdit.Rename to "worker_update_required", refusal.edit to refusal.failure.code)
            phone.does { forgetRefusal() }
            assertNull(phone.state.refusal)
        }

    @Test
    fun `a rename isn't repeated without a connection`() =
        phone { phone ->
            phone.start()
            phone.server.isOnline = false
            phone.does { rename("rows", "Other") }
            phone.wait(1.minutes)
            assertEquals(1, phone.edits.size)
            assertEquals("Working rows", phone.room("rows").title)
            assertEquals(
                CloudFailure.Reason.Unreachable,
                phone.state.refusal
                    ?.failure
                    ?.reason,
            )
        }

    @Test
    fun `a refused name goes back to the last one the server took, not to one in between`() =
        phone { phone ->
            phone.start()
            phone.does { rename("rows", "One") }
            val hold = CompletableDeferred<Unit>()
            phone.server.holds["edit"] = hold
            phone.server.refusals += Triple("edit", 409, "worker_update_required")
            phone.server.refusals += Triple("edit", 409, "worker_update_required")
            phone.does {
                rename("rows", "Two")
                rename("rows", "Three")
                rename("rows", "Four")
            }
            assertEquals("Four", phone.room("rows").title)
            hold.complete(Unit)
            phone.wait(1.seconds)
            // The one in the middle never went out.
            assertEquals(listOf("One", "Two", "Four"), phone.edits.map { it.substringAfter(":\"").removeSuffix("\"}") })
            assertEquals("One", phone.room("rows").title)
        }

    @Test
    fun `a list from before the change doesn't bring the old name back, and a later one counts again`() =
        phone { phone ->
            phone.start()
            phone.wait(20.seconds)
            val hold = CompletableDeferred<Unit>()
            phone.server.holds["chats"] = hold
            phone.does { heard(LiveNotice.Everything) }
            phone.wait(1.seconds)
            phone.does { rename("rows", "Mine") }
            hold.complete(Unit)
            phone.wait(1.seconds)
            assertEquals("Mine", phone.room("rows").title)

            phone.server.chat("rows").let { it.summary = it.summary.copy(title = "From the Mac") }
            phone.does { heard(LiveNotice.Everything) }
            phone.wait(1.seconds)
            assertEquals("From the Mac", phone.room("rows").title)
        }

    // Close and undo.

    @Test
    fun `closing the one on screen shows the one that was seen before`() =
        phone { phone ->
            phone.start()
            phone.does { show("note") }
            phone.does { show("easing") }
            phone.does { close("easing") }
            assertEquals("note", phone.current)
            assertEquals(ClosedRoom("easing", name = null), phone.state.justClosed)
            assertTrue(phone.server.chat("easing").isClosed)
            assertEquals(listOf("rows", "snapshots", "note"), phone.open)

            phone.does { undo() }
            assertEquals("easing", phone.current)
            assertNull(phone.state.justClosed)
            assertFalse(phone.server.chat("easing").isClosed)
            assertEquals(listOf("rows", "snapshots", "easing", "note"), phone.open)
        }

    @Test
    fun `closing the only one that was seen shows its neighbour`() =
        phone { phone ->
            phone.agents.value = mapOf("snapshots" to LiveState.Waiting)
            phone.start()
            assertEquals("snapshots", phone.current)
            phone.hear()
            phone.does { close("snapshots") }
            assertEquals("easing", phone.current)
        }

    @Test
    fun `closing another one keeps the screen and names the one that closed`() =
        phone { phone ->
            phone.start()
            phone.does { close("snapshots") }
            assertEquals("rows", phone.current)
            assertEquals(ClosedRoom("snapshots", "Snapshots on both phones"), phone.state.justClosed)
            phone.does { undo() }
            assertEquals("rows", phone.current)
            assertEquals(listOf("rows", "snapshots", "easing", "note"), phone.open)
        }

    @Test
    fun `the end of a notice takes back only its own undo`() =
        phone { phone ->
            phone.start()
            phone.does { close("snapshots") }
            val first = checkNotNull(phone.state.justClosed)
            phone.does { close("easing") }
            phone.does { forgetClosed(first) }
            assertEquals("easing", phone.state.justClosed?.id)
            phone.does { forgetClosed(checkNotNull(phone.state.justClosed)) }
            assertNull(phone.state.justClosed)
            phone.server.news()
            phone.does { undo() }
            assertEquals(emptyList(), phone.edits)
        }

    @Test
    fun `who leaves can't undo any more`() =
        phone { phone ->
            phone.start()
            phone.does { close("snapshots") }
            phone.does { leave() }
            assertNull(phone.state.justClosed)
        }

    @Test
    fun `closing the last open one brings a new empty one, which undo takes away again`() =
        phone({ add("only", "The only one") }) { phone ->
            phone.start()
            phone.does { close("only") }
            assertEquals("new-1", phone.current)
            assertTrue(phone.state.current?.isNew == true)
            assertEquals(listOf("new-1"), phone.open)
            phone.does { undo() }
            assertEquals("only", phone.current)
            assertEquals(listOf("only"), phone.open)
        }

    @Test
    fun `a refused close brings the session back where it was`() =
        phone { phone ->
            phone.start()
            phone.server.refusals += Triple("edit", 403, "workspace_read_only")
            phone.does { close("rows") }
            assertEquals("rows", phone.current)
            assertNull(phone.state.justClosed)
            assertEquals(RoomEdit.Close, phone.state.refusal?.edit)
        }

    @Test
    fun `a refused close leaves the person where they went in the meantime`() =
        phone { phone ->
            phone.start()
            val hold = CompletableDeferred<Unit>()
            phone.server.holds["edit"] = hold
            phone.server.refusals += Triple("edit", 403, "workspace_read_only")
            phone.does { close("rows") }
            phone.does { show("note") }
            hold.complete(Unit)
            phone.wait(1.seconds)
            assertEquals("note", phone.current)
            assertEquals(listOf("rows", "snapshots", "easing", "note"), phone.open)
        }

    @Test
    fun `a refused close doesn't take the person out of what they write`() =
        phone({ add("only", "The only one") }) { phone ->
            phone.start()
            val hold = CompletableDeferred<Unit>()
            phone.server.holds["edit"] = hold
            phone.server.refusals += Triple("edit", 403, "workspace_read_only")
            phone.does { close("only") }
            phone.does { keep(setOf("new-1")) }
            hold.complete(Unit)
            phone.wait(1.seconds)
            assertEquals("new-1", phone.current)
            assertEquals(setOf("new-1", "only"), phone.open?.toSet())
        }

    @Test
    fun `what waits in one that the server knows stays, and needs the person`() =
        phone { phone ->
            phone.start()
            phone.waiting["rows"] = "waits"
            phone.does { close("rows") }
            assertEquals("paused", phone.waiting["rows"])
            phone.does { forgetClosed(checkNotNull(state.value.justClosed)) }
            assertEquals("paused", phone.waiting["rows"])
            assertEquals(emptySet(), phone.rooms.dropped.value)
        }

    @Test
    fun `what waited goes on after undo, unless a Stop held it before`() =
        phone { phone ->
            phone.start()
            phone.waiting["rows"] = "waits"
            phone.does { close("rows") }
            phone.does { undo() }
            assertEquals("waits", phone.waiting["rows"])

            phone.waiting["rows"] = "paused"
            phone.does { close("rows") }
            phone.does { undo() }
            assertEquals("paused", phone.waiting["rows"])
        }

    @Test
    fun `what waited goes on when the server didn't close it`() =
        phone { phone ->
            phone.start()
            phone.waiting["rows"] = "waits"
            phone.server.refusals += Triple("edit", 409, "worker_update_required")
            phone.does { close("rows") }
            assertEquals(false, phone.room("rows").isClosed)
            assertEquals("waits", phone.waiting["rows"])
        }

    @Test
    fun `where nobody can start one, the last one closed stays on screen`() =
        phone({ add("only", "The only one") }) { phone ->
            phone.workspace.value =
                phone.workspace.value?.copy(
                    state = ServerValue.Known(WorkspaceState.Failed),
                    recoverable = false,
                    errorCode = null,
                )
            phone.start()
            assertEquals(RoomRights(canStart = false, canEdit = true), phone.state.rights)
            phone.does { close("only") }
            assertEquals("only", phone.current)
            assertTrue(phone.state.current?.isClosed == true)
            assertEquals(emptyList(), phone.open)
        }

    @Test
    fun `undo before the server answered ends with an open session`() =
        phone { phone ->
            phone.start()
            val hold = CompletableDeferred<Unit>()
            phone.server.holds["edit"] = hold
            phone.does { close("rows") }
            phone.does { undo() }
            assertEquals("rows", phone.current)
            hold.complete(Unit)
            phone.wait(1.seconds)
            assertFalse(phone.server.chat("rows").isClosed)
            assertEquals(listOf("""edit rows {"archived":true}""", """edit rows {"archived":false}"""), phone.edits)
        }

    // An agent at work.

    @Test
    fun `asks before it ends the work of an agent`() =
        phone { phone ->
            phone.start()
            phone.hear("rows" to LiveState.Working)
            phone.does { close("rows") }
            assertEquals("rows", phone.state.question?.id)
            assertEquals("rows", phone.current)
            phone.does { answer(false) }
            assertNull(phone.state.question)
            assertEquals(emptyList(), phone.edits)
        }

    @Test
    fun `stops the agent, waits for it and closes`() =
        phone { phone ->
            val chat = phone.server.chat("rows")
            chat.isBusy = true
            chat.epoch = 4
            phone.start()
            phone.hear("rows" to LiveState.Waiting)
            phone.does { close("rows") }
            phone.does { answer(true) }
            assertEquals(listOf("snapshots", "easing", "note"), phone.open)
            assertEquals(ClosedRoom("rows", null), phone.state.justClosed)
            assertFalse(chat.isClosed)
            phone.wait(3.seconds)
            assertTrue(chat.isClosed)
            assertEquals(listOf("stop rows 0", "stop rows 4", """edit rows {"archived":true}"""), phone.edits)
        }

    @Test
    fun `an agent that doesn't stop keeps its session open`() =
        phone { phone ->
            phone.server.chat("rows").isBusy = true
            phone.server.stopWorks = false
            phone.start()
            phone.hear("rows" to LiveState.Working)
            phone.does { close("rows") }
            phone.does { answer(true) }
            phone.wait(20.seconds)
            assertEquals("snapshots", phone.current)
            phone.wait(20.seconds)
            assertEquals("rows", phone.current)
            assertNull(phone.state.question)
            assertEquals(RoomEdit.Close to RoomEdits.BUSY, phone.state.refusal?.let { it.edit to it.failure.code })
            val tries = phone.edits.size
            phone.wait(1.minutes)
            assertEquals(0, phone.edits.size)
            assertTrue(tries in 10..25)
        }

    @Test
    fun `undo while the agent stops keeps the session open`() =
        phone { phone ->
            phone.server.chat("rows").isBusy = true
            phone.server.stopWorks = false
            phone.start()
            phone.hear("rows" to LiveState.Working)
            phone.does { close("rows") }
            phone.does { answer(true) }
            phone.wait(2.seconds)
            phone.does { undo() }
            phone.server.chat("rows").isBusy = false
            phone.wait(1.minutes)
            assertFalse(phone.server.chat("rows").isClosed)
            assertEquals("rows", phone.current)
            assertNull(phone.state.refusal)
        }

    @Test
    fun `a turn that only the server knows of leads to the question too`() =
        phone { phone ->
            phone.server.chat("rows").isBusy = true
            phone.start()
            phone.does { close("rows") }
            assertEquals("rows", phone.current)
            assertEquals("rows", phone.state.question?.id)
            assertNull(phone.state.refusal)
            assertNull(phone.state.justClosed)
        }

    // Reopen.

    @Test
    fun `reopens a closed one, and tries for two minutes`() =
        phone { phone ->
            phone.start()
            phone.server.isOnline = false
            val reopened = async { phone.rooms.reopen("film") }
            phone.wait(50.seconds)
            assertEquals(listOf("film", "rows", "snapshots", "easing", "note").sorted(), phone.open?.sorted())
            phone.server.isOnline = true
            assertTrue(reopened.await())
            assertFalse(phone.server.chat("film").isClosed)
        }

    @Test
    fun `closes it again when that was in vain`() =
        phone { phone ->
            phone.start()
            phone.server.isOnline = false
            val reopened = async { phone.rooms.reopen("film") }
            assertFalse(reopened.await())
            assertEquals(listOf("film", "loader"), phone.closed)
            // The message that opens it waits, and says so itself.
            assertNull(phone.state.refusal)
        }

    @Test
    fun `a message after a new start opens what only the phone took for open`() =
        phone { phone ->
            phone.start()
            phone.server.isOnline = false
            val reopened = async { phone.rooms.reopen("film") }
            phone.does { show("rows") }
            phone.wait(5.seconds)
            phone.start(isShown = false)
            assertFalse(reopened.await())
            phone.wait(1.seconds)
            assertFalse(phone.room("film").isClosed)
            assertEquals(
                CloudFailure.Reason.Unreachable,
                assertFailsWith<CloudFailure> { phone.rooms.openFor("film") }.reason,
            )
            phone.server.isOnline = true
            assertTrue(phone.rooms.openFor("film"))
            assertFalse(phone.server.chat("film").isClosed)
        }

    @Test
    fun `an open one needs no request to be open`() =
        phone { phone ->
            phone.start()
            phone.server.news()
            assertTrue(phone.rooms.reopen("rows"))
            assertEquals(emptyList(), phone.edits)
        }

    @Test
    fun `a message waits for the opening that is under way`() =
        phone { phone ->
            phone.start()
            phone.server.news()
            val hold = CompletableDeferred<Unit>()
            phone.server.holds["edit"] = hold
            val reopened = async { phone.rooms.reopen("film") }
            phone.wait(1.seconds)
            val waited = async { phone.rooms.openFor("film") }
            phone.wait(1.seconds)
            assertFalse(phone.room("film").isClosed)
            assertFalse(waited.isCompleted)
            hold.complete(Unit)
            assertTrue(waited.await())
            assertTrue(reopened.await())
            assertEquals(listOf("""edit film {"archived":false}"""), phone.edits)
            assertFalse(phone.rooms.openFor("film"))
        }

    @Test
    fun `a message opens a closed session itself, and hears why not`() =
        phone { phone ->
            phone.start()
            assertFalse(phone.rooms.openFor("rows"))
            phone.server.refusals += Triple("edit", 409, "session_busy")
            val failure = assertFailsWith<CloudFailure> { phone.rooms.openFor("film") }
            assertEquals("session_busy", failure.code)
            assertTrue(phone.room("film").isClosed)
            assertTrue(phone.rooms.openFor("film"))
            assertFalse(phone.server.chat("film").isClosed)
        }

    @Test
    fun `an ended sign-in needs no words here`() =
        phone { phone ->
            phone.start()
            phone.server.refusals += Triple("edit", 401, "session_revoked")
            phone.does { rename("rows", "Other") }
            assertEquals("Working rows", phone.room("rows").title)
            assertNull(phone.state.refusal)
        }

    @Test
    fun `a change of this phone is saved for the next start`() =
        phone({ addSix() }) { phone ->
            phone.start()
            phone.wait(20.seconds)
            phone.does {
                rename("rows", "Mine")
                close("note")
            }
            phone.wait(5.seconds)
            phone.server.isOnline = false
            phone.start()
            assertEquals("Mine", phone.room("rows").title)
            assertTrue("note" in phone.closed)
        }
}
