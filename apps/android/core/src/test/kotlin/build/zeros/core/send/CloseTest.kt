package build.zeros.core.send

import build.zeros.core.CloudFailure
import build.zeros.core.WorkspaceState
import build.zeros.core.send.FakePrompts.Fault
import build.zeros.core.send.SendPhone.Companion.OPTIONS
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** Closing a session in which something still waits. */
class CloseTest {
    private fun phone(test: suspend (SendPhone) -> Unit) = runTest { test(SendPhone(this)) }

    /** Offline, so [texts] wait. */
    private fun waiting(
        vararg texts: String,
        test: suspend (SendPhone) -> Unit,
    ) = phone { phone ->
        phone.isOnline.value = false
        texts.forEach { phone.type(it) }
        test(phone)
    }

    private fun SendPhone.online() {
        isOnline.value = true
        wait(1.minutes)
    }

    private val SendPhone.isUnsent: Boolean get() = state.isUnsent

    // One that stays among the closed sessions

    @Test
    fun `what waits needs the person, also after a new start, and goes on with the next message`() =
        waiting("one", "two") { phone ->
            var isNew = false
            phone.tap { isNew = pause() }
            assertTrue(isNew)
            phone.online()
            phone.start()
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.server.texts)
            assertTrue(phone.state.isPaused)
            phone.tap { isNew = pause() }
            assertFalse(isNew)

            phone.type("three")
            phone.wait(1.minutes)
            assertEquals(listOf("one"), phone.server.texts)
        }

    @Test
    fun `it goes on after Undo`() =
        waiting("one") { phone ->
            phone.tap { pause() }
            phone.online()
            phone.tap { resume() }
            assertEquals(listOf("one"), phone.server.texts)
        }

    @Test
    fun `one in which nothing waits isn't held`() =
        phone { phone ->
            var isNew = true
            phone.tap { isNew = pause() }
            assertFalse(isNew)
            phone.type("one")
            assertEquals(listOf("one"), phone.server.texts)
        }

    @Test
    fun `one that the server gives back after a Stop waits as well, though the person said go on before`() =
        phone { phone ->
            phone.type("one")
            phone.tap { stop() }
            phone.tap { resume() }
            var isNew = false
            phone.tap { isNew = pause() }
            assertTrue(isNew)
            phone.wait(5.minutes)
            assertEquals(listOf("one"), phone.server.texts)
            assertTrue(phone.state.isPaused)
            phone.tap { resume() }
            phone.wait(1.minutes)
            assertEquals(listOf("one", "one"), phone.server.texts)
        }

    @Test
    fun `one that should go at once after a Stop waits as well`() =
        waiting("one") { phone ->
            phone.tap { stop() }
            phone.wait(1.minutes)
            phone.type("two", SendPlace.First)
            var isNew = true
            phone.tap { isNew = pause() }
            // Undo doesn't let go what the Stop held.
            assertFalse(isNew)
            phone.online()
            assertEquals(emptyList(), phone.server.texts)
        }

    @Test
    fun `one that is tried again waits as well if the session is closed before its workspace starts`() =
        phone { phone ->
            phone.become(WorkspaceState.Failed)
            phone.type("one")
            assertEquals(listOf("one: WorkspaceDidNotStart"), phone.card)
            phone.server.way = { request, reply ->
                delay(1.seconds)
                reply(request)
            }
            phone.tap { retry("m1") }
            phone.tap { pause() }
            phone.wait(5.seconds)
            phone.become(WorkspaceState.Running)
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.server.texts)
            assertEquals(listOf("one: Paused"), phone.card)
        }

    @Test
    fun `one that is just about to leave waits as well`() =
        waiting("one") { phone ->
            phone.saved.time = { 1.seconds }
            phone.isOnline.value = true
            phone.wait(500.milliseconds)
            phone.tap { pause() }
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.server.texts)
            assertEquals(listOf("one: Paused"), phone.card)
            phone.tap { resume() }
            phone.wait(1.minutes)
            assertEquals(listOf("one"), phone.server.texts)
        }

    // While Undo is there

    @Test
    fun `nothing leaves while closing can be undone, and all of it goes after that`() =
        waiting("one", "two") { phone ->
            phone.tap { hold(true) }
            phone.online()
            assertEquals(emptyList(), phone.server.asked)
            assertEquals(2, phone.state.rows.size + phone.state.outgoing.size)
            phone.tap { hold(false) }
            assertEquals(listOf("one"), phone.server.texts)
            phone.begin("one")
            phone.end("one")
            assertEquals(listOf("one", "two"), phone.server.texts)
        }

    @Test
    fun `a message that is being saved as leaving stays here`() =
        waiting("hello") { phone ->
            phone.saved.time = { 1.seconds }
            phone.isOnline.value = true
            phone.wait(500.milliseconds)
            phone.tap { hold(true) }
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.server.asked)
            phone.tap { hold(false) }
            phone.wait(1.minutes)
            assertEquals(listOf("hello"), phone.server.texts)
        }

    @Test
    fun `a workspace isn't woken for a session that is being closed`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.isOnline.value = false
            phone.tap { send(MessageContent("look", waitsForFiles = true), OPTIONS) }
            phone.tap { hold(true) }
            phone.online()
            assertEquals(emptyList(), phone.server.asked)
            phone.tap { hold(false) }
            assertEquals(listOf("start"), phone.server.asked)
        }

    @Test
    fun `nor if that is found out while the server says how it is`() =
        phone { phone ->
            phone.workspace.value = null
            phone.server.workspaceState = WorkspaceState.Stopped
            phone.server.workspace += "state" to JsonPrimitive("stopped")
            val hold = CompletableDeferred<Unit>()
            phone.server.holdBefore = hold
            phone.tap { send(MessageContent("look", waitsForFiles = true), OPTIONS) }
            phone.wait(10.seconds)
            phone.tap { hold(true) }
            hold.complete(Unit)
            phone.wait(1.minutes)
            assertEquals(listOf("workspace"), phone.server.asked)
            phone.tap { hold(false) }
            assertEquals(listOf("workspace", "workspace", "start"), phone.server.asked)
        }

    @Test
    fun `files on their way are broken off, and start again after Undo`() =
        phone { phone ->
            val asked = mutableListOf<String>()
            val hold = CompletableDeferred<Unit>()
            phone.files =
                MessageFiles { _, content ->
                    asked += content.text
                    hold.await()
                    MessageContent(content.text)
                }
            phone.tap { send(MessageContent("look", waitsForFiles = true), OPTIONS) }
            phone.tap { hold(true) }
            hold.complete(Unit)
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.server.asked)
            phone.tap { hold(false) }
            assertEquals(listOf("look", "look"), asked)
            assertEquals(listOf("look"), phone.server.texts)
        }

    @Test
    fun `nothing is taken out of a session that is being closed`() =
        phone { phone ->
            phone.type("one")
            phone.begin("one")
            phone.tap { hold(true) }
            phone.sayAgain("one", to = "uno")
            phone.wait(1.minutes)
            assertFalse("take out one" in phone.server.asked)
            phone.tap { hold(false) }
            assertTrue("take out one" in phone.server.asked)
        }

    @Test
    fun `if the app ends before the session is closed, everything goes on`() =
        waiting("hello") { phone ->
            phone.tap { hold(true) }
            phone.start()
            phone.online()
            assertEquals(listOf("hello"), phone.server.texts)
        }

    // Closed

    @Test
    fun `what waited in a closed session never goes`() =
        waiting("one", "two", "three") { phone ->
            phone.tap {
                delete(
                    phone.state.rows[1]
                        .message.id,
                )
            }
            phone.tap { hold(true) }
            assertTrue(phone.isUnsent)
            assertEquals(Cleared.All, phone.tap { clear() })
            assertFalse(phone.isUnsent)
            assertEquals(setOf("one", "two", "three"), phone.gone.toSet())
            assertEquals(3, phone.gone.size)
            assertNull(phone.state.deleted)
            phone.tap { undoDelete() }
            phone.online()
            phone.start()
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.server.asked)
            assertEquals(emptyList(), phone.card)
        }

    @Test
    fun `Undo of a deleted message comes too late for a session that is being closed`() =
        waiting("one") { phone ->
            phone.tap {
                delete(
                    phone.state.rows[0]
                        .message.id,
                )
            }
            phone.type("two")
            phone.saved.time = { 1.seconds }
            phone.tap { clear() }
            phone.tap { undoDelete() }
            phone.online()
            assertEquals(emptyList(), phone.card)
            assertEquals(emptyList(), phone.server.asked)
            assertEquals(listOf("one", "two"), phone.gone.sorted())
        }

    @Test
    fun `whoever writes in it again is heard`() =
        waiting("one") { phone ->
            phone.tap { hold(true) }
            phone.tap { clear() }
            phone.online()
            phone.type("again")
            assertEquals(listOf("again"), phone.server.texts)
        }

    @Test
    fun `a pause ends with what was paused`() =
        phone { phone ->
            phone.type("one")
            phone.begin("one")
            phone.type("two")
            phone.tap { stop() }
            assertTrue(phone.state.isPaused)
            phone.tap { clear() }
            assertFalse(phone.state.isPaused)
        }

    @Test
    fun `what the phone can't delete is still there`() =
        waiting("one", "two") { phone ->
            phone.tap { hold(true) }
            phone.saved.isFull = true
            assertEquals(Cleared.NotSaved, phone.tap { clear() })
            assertEquals(emptyList(), phone.gone)
            phone.saved.isFull = false
            phone.online()
            // The person hasn't heard yet that the session is still open.
            assertEquals(emptyList(), phone.server.asked)
            phone.tap { hold(false) }
            phone.wait(1.minutes)
            assertEquals(listOf("one"), phone.server.texts)
        }

    @Test
    fun `a message that is on its way when the session is closed doesn't go again`() {
        val answers =
            mapOf(
                "arrived" to null,
                "busy" to Fault.Answer(503, """{"error":"maintenance"}"""),
                "refused" to Fault.Answer(409, """{"error":{"code":"agent_login_required"}}"""),
                "lost before" to Fault.Before(IOException()),
                "lost after" to Fault.After,
            )
        for ((what, fault) in answers) {
            // The answer comes while the phone waits for it, or later.
            for (time in listOf(1.seconds, 10.seconds)) {
                phone { phone -> closeUnderWay(phone, "$what after $time", fault, time) }
            }
        }
    }

    private fun closeUnderWay(
        phone: SendPhone,
        what: String,
        fault: Fault?,
        time: Duration,
    ) {
        val hold = CompletableDeferred<Unit>()
        phone.server.holdBefore = hold
        fault?.let { phone.server.faults += it }
        phone.type("hello")
        phone.type("later")
        phone.tap { hold(true) }
        var cleared: Cleared? = null
        phone.tap { clear().also { cleared = it } }
        phone.wait(time)
        hold.complete(Unit)
        phone.wait(10.seconds)
        val isGone = time < 3.seconds && fault is Fault.Answer
        assertEquals(if (isGone) Cleared.All else Cleared.NotAll, cleared, what)
        // Closing the session ends what the server has.
        phone.server.stop()
        phone.wait(5.minutes)
        assertEquals(emptyList(), phone.card, what)
        assertEquals(emptyList(), phone.bubbles, what)
        assertEquals(listOf("hello", "later"), phone.gone.sorted(), what)
        val isThere = fault == null || fault == Fault.After
        assertEquals(if (isThere) listOf("hello") else emptyList(), phone.server.texts, what)
    }

    @Test
    fun `changed words don't wait here when the ones before had arrived`() =
        phone { phone ->
            phone.server.faults += Fault.Before(IOException())
            phone.type("old")
            phone.wait(3.seconds)
            phone.server.take(phone.saved.body("m1"))
            val hold = CompletableDeferred<Unit>()
            phone.server.holdBefore = hold
            assertNotNull(phone.tap { edit("m1") })
            phone.tap { saveEdit(MessageContent("new"), OPTIONS) }
            phone.tap { clear() }
            phone.wait(5.seconds)
            hold.complete(Unit)
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.card)
            assertEquals(listOf("old"), phone.server.texts)
        }

    @Test
    fun `a message that the server had waits here again only if the session is still open`() {
        for (isOpen in listOf(true, false)) {
            phone { phone ->
                phone.become(WorkspaceState.Stopped)
                phone.type("hello")
                phone.tap { hold(true) }
                assertEquals(Cleared.NotAll, phone.tap { clear() })
                // The server couldn't close it.
                if (isOpen) phone.tap { hold(false) }
                phone.server.stop()
                phone.wait(1.minutes)
                assertEquals(if (isOpen) listOf("hello: Paused") else emptyList(), phone.card)
                assertEquals(if (isOpen) emptyList() else listOf("hello"), phone.gone)
            }
        }
    }

    @Test
    fun `an edit that takes its message back finds nothing after the session was closed`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.type("hello")
            val id =
                phone.state.rows
                    .single()
                    .message.id
            val hold = CompletableDeferred<Unit>()
            phone.server.holdBefore = hold
            var edited: Result<QueuedMessage?>? = null
            phone.tap { edit(id).also { edited = Result.success(it) } }
            phone.tap { clear() }
            hold.complete(Unit)
            phone.wait(1.minutes)
            assertEquals(Result.success(null), edited)
            assertEquals(emptyList(), phone.card)
            assertEquals(listOf("hello"), phone.server.texts)
        }

    // Writing in a closed session

    @Test
    fun `what is written in a closed session waits until it is open, in its order`() =
        phone { phone ->
            var isOpen = false
            val answer = CompletableDeferred<Unit>()
            phone.open = { !isOpen.also { answer.await() }.also { isOpen = true } }
            phone.type("one")
            phone.type("two")
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.server.asked)
            answer.complete(Unit)
            phone.wait(1.seconds)
            assertEquals(listOf("one"), phone.server.texts)
            phone.begin("one")
            phone.end("one")
            assertEquals(listOf("one", "two"), phone.server.texts)
        }

    @Test
    fun `it is on the disk at once, and a new start of the app opens the session first`() =
        phone { phone ->
            phone.open = { awaitCancellation() }
            phone.type("one")
            phone.close()
            var opened = 0
            phone.open = { opened++ == 0 }
            phone.start()
            phone.wait(1.minutes)
            assertEquals(listOf("one"), phone.server.texts)
            assertEquals(2, opened)
        }

    @Test
    fun `a session that the server doesn't open keeps its message, which can be tried again`() =
        phone { phone ->
            phone.open = { throw CloudFailure(CloudFailure.Reason.Refused, 409, "session_busy") }
            val id = phone.type("one")
            assertEquals(listOf("one: Refused"), phone.card)
            phone.wait(10.minutes)
            assertEquals(emptyList(), phone.server.asked)
            phone.open = { false }
            phone.tap { retry(id) }
            assertEquals(listOf("one"), phone.server.texts)
        }

    @Test
    fun `without an answer it asks again by itself`() =
        phone { phone ->
            var asked = 0
            phone.open = {
                asked++
                if (asked < 3) throw CloudFailure(CloudFailure.Reason.Unreachable)
                asked == 3
            }
            phone.type("one")
            assertEquals(emptyList(), phone.server.asked)
            phone.wait(1.minutes)
            assertEquals(listOf("one"), phone.server.texts)
        }

    @Test
    fun `nothing is opened that the person is closing`() =
        phone { phone ->
            var asked = 0
            phone.open = { false.also { asked++ } }
            phone.isOnline.value = false
            phone.type("one")
            phone.tap { hold(true) }
            phone.isOnline.value = true
            phone.wait(1.minutes)
            assertEquals(0, asked)
        }
}
