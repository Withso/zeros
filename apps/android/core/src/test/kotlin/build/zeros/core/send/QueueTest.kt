package build.zeros.core.send

import build.zeros.core.CloudFailure
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import build.zeros.core.send.FakePrompts.Fault
import build.zeros.core.send.SendPhone.Companion.OPTIONS
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.runTest
import java.io.IOException
import java.net.ConnectException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** What waits on the phone, and everything a person does with it. */
class QueueTest {
    @Test
    fun aNewSendAcknowledgesTheStopThatTheFirstReadFound() =
        phone { phone ->
            phone.stillOpen = { true }
            phone.start()
            phone.isOnline.value = false
            phone.type("A")
            phone.server.others("Mac")
            phone.server.end("Mac", PromptState.Cancelled)
            phone.server.stopCount = "2.0.0"
            phone.isOnline.value = true
            phone.wait(10.seconds)
            assertTrue(phone.state.isPaused)
            phone.type("B")
            phone.wait(10.seconds)
            assertEquals(listOf("Mac", "A"), phone.server.texts)
            assertEquals(listOf("2.0.0"), phone.server.guarded)
        }

    @Test
    fun offlineResumeKeepsTheCountThatPausedTheQueueAcrossRestart() =
        phone { phone ->
            phone.stillOpen = { true }
            phone.start()
            phone.server.stopCount = "1.0.0"
            phone.tap { readWake() }
            phone.isOnline.value = false
            phone.type("A")
            phone.server.stopCount = "2.0.0"
            phone.isOnline.value = true
            phone.wait(10.seconds)
            assertTrue(phone.state.isPaused)
            phone.isOnline.value = false
            phone.start()
            phone.tap { resume() }
            phone.server.stopCount = "3.0.0"
            phone.isOnline.value = true
            phone.wait(10.seconds)
            assertTrue(phone.state.isPaused)
            assertTrue(phone.server.texts.isEmpty())
            phone.isOnline.value = false
            phone.start()
            phone.tap { resume() }
            phone.isOnline.value = true
            phone.wait(10.seconds)
            assertEquals(listOf("A"), phone.server.texts)
            assertEquals(listOf("3.0.0"), phone.server.guarded)
        }

    @Test
    fun aStopAfterResumeWhileTheAgentIsBusyStillWins() =
        phone { phone ->
            phone.server.stopCount = "1.0.0"
            phone.tap { readWake() }
            phone.live(LiveState.Working)
            phone.type("A")
            phone.tap { pause() }
            phone.server.stopCount = "2.0.0"
            phone.tap { resume() }
            phone.server.stopCount = "3.0.0"
            phone.live(LiveState.Idle)
            phone.wait(10.seconds)
            assertTrue(phone.state.isPaused)
            assertTrue(phone.server.texts.isEmpty())
        }

    @Test
    fun aLegacyServerStillHasSequencesForAStopAfterAnOfflineTap() =
        phone { phone ->
            phone.stillOpen = { true }
            phone.start()
            phone.tap { readWake() }
            phone.isOnline.value = false
            phone.type("A")
            phone.server.others("Mac")
            phone.server.end("Mac", PromptState.Cancelled)
            phone.start()
            phone.isOnline.value = true
            phone.wait(10.seconds)
            assertTrue(phone.state.isPaused)
            assertEquals(listOf("Mac"), phone.server.texts)
            phone.tap { resume() }
            phone.wait(3.seconds)
            assertEquals(listOf("Mac", "A"), phone.server.texts)
        }

    @Test
    fun aLostAnswerToStartCannotWakeTwice() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.server.onWake = {}
            phone.server.faults += Fault.After
            phone.tap { send(MessageContent("file", waitsForFiles = true), OPTIONS) }
            phone.wait(30.seconds)
            assertEquals(1, phone.server.asked.count { it == "start" })
            assertTrue(phone.state.isPaused)
        }

    @Test
    fun aNewStopBetweenResumeAndReconnectionStillWins() =
        phone { phone ->
            phone.server.stopCount = "1.0.0"
            phone.tap { readWake() }
            phone.isOnline.value = false
            phone.type("A")
            phone.tap { pause() }
            phone.tap { resume() }
            phone.server.stopCount = "2.0.0"
            phone.isOnline.value = true
            phone.wait(30.seconds)
            assertTrue(phone.state.isPaused)
            assertTrue(phone.server.texts.isEmpty())
        }

    @Test
    fun aStopDuringTheOfflineWaitSurvivesRestartAndResumeReadsAgain() =
        phone { phone ->
            phone.server.stopCount = "1.2.3"
            phone.tap { readEnds() }
            phone.isOnline.value = false
            phone.type("first")
            phone.type("second")
            phone.start()
            phone.server.stopCount = "1.3.4"
            phone.isOnline.value = true
            phone.wait(5.minutes)
            assertTrue(phone.server.texts.isEmpty())
            assertEquals(listOf("first: Paused", "second: Paused"), phone.card)
            phone.start()
            phone.wait(5.minutes)
            assertTrue(phone.server.texts.isEmpty())
            phone.tap { resume() }
            assertEquals(listOf("first"), phone.server.texts)
            phone.begin("first")
            phone.end("first")
            phone.wait(5.seconds)
            assertEquals(listOf("first", "second"), phone.server.texts)
            assertEquals(listOf("1.3.4", "1.3.4"), phone.server.guarded)
        }

    @Test
    fun aStopBetweenTheUploadAndThePostPausesBothMessages() =
        phone { phone ->
            phone.server.stopCount = "0.4.0"
            phone.tap { readEnds() }
            phone.become(WorkspaceState.Stopped)
            phone.tap { send(MessageContent("file", waitsForFiles = true), OPTIONS) }
            phone.type("next")
            phone.files =
                MessageFiles { _, content ->
                    phone.server.stopCount = "0.5.0"
                    content.copy(waitsForFiles = false)
                }
            phone.become(WorkspaceState.Running)
            phone.wait(5.minutes)
            assertTrue(phone.state.isPaused)
            assertTrue(phone.server.texts.isEmpty())
            assertEquals(listOf("0.4.0"), phone.server.guarded)
        }

    @Test
    fun aStopBeforeStartingForFilesHoldsTheQueueUntilAnotherSend() =
        phone { phone ->
            phone.server.stopCount = "4.2.0"
            phone.tap { readWake() }
            phone.become(WorkspaceState.Stopped)
            phone.server.stopCount = "4.3.0"
            phone.tap { send(MessageContent("file", waitsForFiles = true), OPTIONS) }
            phone.wait(3.minutes)
            assertTrue(phone.state.isPaused)
            assertFalse("start" in phone.server.asked)
            phone.type("next")
            phone.become(WorkspaceState.Running)
            assertEquals(listOf("file"), phone.server.texts)
            assertEquals(listOf("4.3.0", "4.3.0"), phone.server.guarded)
        }

    @Test
    fun anEarlierReceiptCountsEvenAfterAStop() =
        phone { phone ->
            phone.server.stopCount = "1.2.3"
            phone.tap { readWake() }
            phone.server.faults += Fault.After
            phone.type("once")
            phone.server.stopCount = "1.3.4"
            phone.start()
            phone.wait(10.seconds)
            assertEquals(listOf("once"), phone.server.texts)
            assertFalse(phone.state.isPaused)
            assertEquals(listOf("1.2.3"), phone.server.guarded)
        }

    @Test
    fun lossOfWriteAccessWhileOfflinePreventsWakeAndAdmission() =
        phone { phone ->
            phone.isOnline.value = false
            phone.become(WorkspaceState.Stopped)
            phone.type("private")
            phone.workspace.value = phone.workspace.value?.copy(readOnly = true)
            phone.isOnline.value = true
            phone.wait(3.minutes)
            assertTrue(phone.server.asked.isEmpty())
            assertEquals(listOf("private: NoAccess"), phone.card)
        }

    @Test
    fun endingTheAppDuringStartCannotWakeASecondTime() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.server.holdAfter = CompletableDeferred()
            phone.tap { send(MessageContent("file", waitsForFiles = true), OPTIONS) }
            assertEquals(listOf("start"), phone.server.asked)
            phone.close()
            phone.server.holdAfter = null
            phone.become(WorkspaceState.Stopped)
            phone.start()
            phone.wait(3.minutes)
            assertEquals(listOf("start"), phone.server.asked)
            assertTrue(phone.state.isPaused)
        }

    @Test
    fun olderServersGetNoSecondWakeEvenAfterRestart() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.tap { send(MessageContent("file", waitsForFiles = true), OPTIONS) }
            phone.close()
            phone.become(WorkspaceState.Stopped)
            phone.start()
            phone.wait(3.minutes)
            assertEquals(listOf("start"), phone.server.asked)
            assertTrue(phone.state.isPaused)
        }

    @Test
    fun onlyAnActiveQueueNeedsBackgroundTime() {
        val empty = SendQueue()
        val file = QueuedMessage("one", MessageContent("one", waitsForFiles = true), OPTIONS, 1)
        val waiting = empty.with(file, SendPlace.Last)
        assertTrue(waiting.changeFrom(empty).schedule)
        val stopped = waiting.held()
        assertFalse(stopped.needsDelivery)
        assertTrue(stopped.resumed().changeFrom(stopped).schedule)
        assertFalse(waiting.copy(editing = file.id).needsDelivery)
        assertFalse(waiting.without(file.id).needsDelivery)
        assertFalse(waiting.notSent(file, Posted.Refused(SendProblem.FilesFailed)).needsDelivery)
        assertTrue(waiting.sending(file.id, "request").restored().needsDelivery)
    }

    @Test
    fun movingAnotherMessageAheadOfAnUploadReleasesItAtOnce() =
        phone { phone ->
            phone.files =
                MessageFiles { _, content ->
                    CompletableDeferred<Unit>().await()
                    content
                }
            phone.isOnline.value = false
            phone.tap { send(MessageContent("file", waitsForFiles = true), OPTIONS) }
            val second = phone.type("next")
            phone.isOnline.value = true
            phone.wait(1.seconds)
            phone.tap { move(second, phone.id("file")) }
            assertEquals(listOf("next"), phone.server.texts)
            phone.start()
            assertEquals(listOf("next"), phone.server.texts)
        }

    @Test
    fun anEarlierBuildsScheduledRetryRequiresAnotherTap() {
        val retry = QueuedMessage("retry", MessageContent("Continue"), OPTIONS, 1, notBefore = 2)
        val restored = SendQueue(messages = listOf(retry)).restored()
        assertNull(restored.next(isBusy = false))
        assertEquals(QueuedMessage.State.NotSent, restored.messages.single().state)
    }

    private fun phone(
        sends: Boolean = true,
        test: suspend (SendPhone) -> Unit,
    ) = runTest { test(SendPhone(this, sends)) }

    /** The agent is at work, so all of [texts] wait. */
    private fun waiting(
        vararg texts: String,
        test: suspend (SendPhone) -> Unit,
    ) = phone { phone ->
        phone.type("first")
        phone.begin("first")
        texts.forEach { phone.type(it) }
        test(phone)
    }

    private val lost = Fault.Before(IOException())
    private val unreachable = Fault.Before(ConnectException())

    private val SendPhone.texts: List<String> get() = state.rows.map { it.message.content.text }

    private fun SendPhone.id(text: String): String =
        (state.rows.map { it.message.content.text to it.message.id } + state.outgoing.map { it.content.text to it.id })
            .first { it.first == text }
            .second

    private fun SendPhone.change(
        text: String,
        to: String,
    ): SendResult? {
        assertNotNull(tap { edit(id(text)) }, "$text can't be changed")
        return tap { saveEdit(MessageContent(to), OPTIONS) }
    }

    /** One turn after the other, until nothing goes any more. */
    private fun SendPhone.finish() {
        while (true) {
            val text = server.items.find { !it.state.isOver }?.text ?: return
            begin(text)
            end(text)
            wait(3.seconds)
        }
    }

    @Test
    fun `a late upload stays paused through a restart until Resume`() =
        phone { phone ->
            val tap = phone.state.stopNumber
            phone.tap { stop() }
            phone.tap { send(MessageContent("late"), OPTIONS, submitted = SubmittedDraft(null, tap)) }
            assertEquals(listOf("late: Paused"), phone.card)
            phone.start()
            assertEquals(listOf("late: Paused"), phone.card)
            phone.tap { resume() }
            assertEquals(listOf("late"), phone.server.texts)
        }

    // How much and in which order

    @Test
    fun `the messages go one at a time in their order`() =
        waiting("one", "two", "three") { phone ->
            assertEquals(listOf("one: Agent", "two: Agent", "three: Agent"), phone.card)
            assertEquals(listOf("first"), phone.server.texts)
            phone.end("first")
            assertEquals(listOf("first", "one"), phone.server.texts)
            assertEquals(listOf("two: Agent", "three: Agent"), phone.card)
            phone.finish()
            assertEquals(listOf("first", "one", "two", "three"), phone.server.texts)
            assertEquals(emptyList(), phone.card)
        }

    @Test
    fun `twenty messages can wait, and no more`() =
        waiting { phone ->
            repeat(20) { phone.type("$it") }
            assertTrue(phone.state.isFull)
            assertEquals(SendResult.TooMany, phone.tap { send(MessageContent("more"), OPTIONS) })
            // What the agent asked for can always be answered.
            phone.type("answer", SendPlace.First)
            phone.tap { delete(phone.id("answer")) }
            phone.start()
            assertTrue(phone.state.isFull)
            phone.tap { delete(phone.id("7")) }
            assertFalse(phone.state.isFull)
            phone.type("more")
            assertEquals(((0..19) - 7).map { "$it" } + "more", phone.texts)
        }

    @Test
    fun `the same message sent twice stands there once`() =
        waiting { phone ->
            phone.saved.time = { 1.seconds }
            phone.tap { send(MessageContent("twice"), OPTIONS, id = "same") }
            phone.tap { send(MessageContent("twice"), OPTIONS, id = "same") }
            phone.wait(5.seconds)
            assertEquals(listOf("twice: Agent"), phone.card)
        }

    @Test
    fun `a message is moved before another or to the end`() =
        waiting("one", "two", "three") { phone ->
            phone.tap { move(phone.id("three"), phone.id("one")) }
            assertEquals(listOf("three", "one", "two"), phone.texts)
            phone.tap { move(phone.id("three"), null) }
            assertEquals(listOf("one", "two", "three"), phone.texts)
            phone.tap { move(phone.id("two"), phone.id("two")) }
            phone.tap { move("unknown", phone.id("one")) }
            assertEquals(listOf("one", "two", "three"), phone.texts)
            phone.tap { move(phone.id("one"), "gone meanwhile") }
            assertEquals(listOf("two", "three", "one"), phone.texts)
            phone.start()
            phone.end("first")
            phone.finish()
            assertEquals(listOf("first", "two", "three", "one"), phone.server.texts)
        }

    @Test
    fun `nothing is moved before what the server has`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.type("sent")
            phone.type("one")
            phone.type("two")
            phone.tap { move(phone.id("two"), phone.id("sent")) }
            assertEquals(listOf("sent", "two", "one"), phone.texts)
            phone.tap { move(phone.id("sent"), null) }
            assertEquals(listOf("sent", "two", "one"), phone.texts)
        }

    // Changing

    @Test
    fun `a changed message keeps its place and goes only as it is now`() =
        waiting("one", "two") { phone ->
            assertEquals("one", phone.tap { edit(phone.id("one")) }?.content?.text)
            assertEquals(listOf("one: Editing", "two: Agent"), phone.card)
            assertEquals(phone.id("one"), phone.state.editing)
            assertEquals(SendResult.Empty, phone.tap { saveEdit(MessageContent(" "), OPTIONS) })
            assertEquals(SendResult.TooLarge, phone.tap { saveEdit(MessageContent("x".repeat(256 * 1024)), OPTIONS) })
            assertEquals(listOf("one: Editing", "two: Agent"), phone.card)
            val plan = OPTIONS.copy(permissionMode = PermissionMode.Plan)
            phone.tap { saveEdit(MessageContent("one, but better"), plan) }
            assertNull(phone.state.editing)
            assertEquals(listOf("one, but better: Agent", "two: Agent"), phone.card)
            phone.end("first")
            phone.finish()
            assertEquals(listOf("first", "one, but better", "two"), phone.server.texts)
            assertTrue("\"permissionMode\":\"plan\"" in phone.server["one, but better"].body)
        }

    @Test
    fun `while the next message is changed, neither it nor what comes after it goes`() =
        waiting("one", "two") { phone ->
            phone.tap { edit(phone.id("one")) }
            phone.end("first")
            phone.wait(10.minutes)
            assertEquals(listOf("first"), phone.server.texts)
            phone.tap { leaveEdit() }
            assertEquals(listOf("first", "one"), phone.server.texts)
        }

    @Test
    fun `leaving one message doesn't release another that is changed now`() =
        waiting("one", "two") { phone ->
            val (one, two) = phone.id("one") to phone.id("two")
            phone.tap { edit(one) }
            phone.tap { edit(two) }
            phone.tap { leaveEdit(one) }
            assertEquals(listOf("one: Agent", "two: Editing"), phone.card)
            phone.end("first")
            phone.end("one")
            phone.wait(1.minutes)
            assertEquals(listOf("first", "one"), phone.server.texts)
            phone.tap { leaveEdit(two) }
            assertEquals(listOf("first", "one", "two"), phone.server.texts)
        }

    @Test
    fun `what comes before a message that is changed goes`() =
        waiting("one", "two", "three") { phone ->
            phone.tap { edit(phone.id("two")) }
            phone.end("first")
            phone.begin("one")
            phone.end("one")
            phone.wait(1.minutes)
            assertEquals(listOf("first", "one"), phone.server.texts)
            assertEquals(listOf("two: Editing", "three: Agent"), phone.card)
        }

    @Test
    fun `words are never saved over those of another message`() =
        waiting("one", "two") { phone ->
            val one = phone.id("one")
            phone.tap { edit(one) }
            phone.tap { edit(phone.id("two")) }
            assertEquals(SendResult.NotSaved, phone.tap { saveEdit(MessageContent("one, changed"), OPTIONS, one) })
            assertEquals(listOf("one: Agent", "two: Editing"), phone.card)
            phone.tap { leaveEdit() }
            assertEquals(SendResult.NotSaved, phone.tap { saveEdit(MessageContent("lost"), OPTIONS) })
            assertEquals(listOf("one", "two"), phone.texts)
        }

    @Test
    fun `the message that was tapped last is the one that is changed`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.type("sent")
            phone.type("two")
            val sent = phone.id("sent")
            phone.server.holdBefore = CompletableDeferred()
            assertNull(phone.tap { edit(sent) })
            phone.tap { edit(phone.id("two")) }
            phone.server.holdBefore?.complete(Unit)
            phone.wait(1.seconds)
            assertEquals(phone.id("two"), phone.state.editing)
        }

    @Test
    fun `a message can't be changed once it leaves, and a change that comes first keeps it here`() =
        phone { phone ->
            phone.isOnline.value = false
            phone.type("hello")
            val id = phone.id("hello")
            phone.saved.time = { 1.seconds }
            phone.isOnline.value = true
            // It is being saved as leaving.
            phone.wait(500.milliseconds)
            var edited: QueuedMessage? = null
            phone.tap { edit(id).also { edited = it } }
            phone.wait(10.seconds)
            assertNull(edited)
            assertEquals(listOf("hello"), phone.server.texts)
            assertNull(phone.state.editing)

            phone.saved.time = { Duration.ZERO }
            phone.begin("hello")
            phone.type("next")
            phone.saved.time = { 1.seconds }
            phone.tap { edit(phone.id("next")) }
            phone.wait(500.milliseconds)
            phone.end("hello")
            phone.wait(1.minutes)
            assertEquals(listOf("next: Editing"), phone.card)
            assertEquals(listOf("hello"), phone.server.texts)
        }

    @Test
    fun `a message that was being changed doesn't go in its old words after the app was closed`() =
        waiting("one", "two") { phone ->
            phone.tap { edit(phone.id("one")) }
            phone.end("first")
            phone.start()
            phone.wait(10.minutes)
            assertEquals(listOf("one: Paused", "two: Paused"), phone.card)
            assertNull(phone.state.editing)
            assertEquals(SendResult.Saved(phone.id("one")), phone.change("one", "one, changed"))
            phone.tap { resume() }
            phone.finish()
            assertEquals(listOf("first", "one, changed", "two"), phone.server.texts)
        }

    @Test
    fun `a message that the server has is taken back to be changed, and what waits behind it goes on`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.type("old")
            phone.type("later")
            phone.live(LiveState.Queued)
            phone.change("old", "new")
            phone.live(LiveState.Idle)
            assertEquals(listOf("old", "new"), phone.server.texts)
            assertEquals(PromptState.Cancelled, phone.server["old"].state)
            assertFalse(phone.state.isPaused)
            phone.become(WorkspaceState.Running)
            phone.finish()
            assertEquals(listOf("old", "new", "later"), phone.server.texts)
        }

    @Test
    fun `a message isn't taken back if that would stop anything else`() {
        fun attempt(
            name: String,
            prepare: (SendPhone) -> Unit,
        ) = phone { phone ->
            phone.become(WorkspaceState.Stopped)
            prepare(phone)
            val id = phone.id("mine")
            phone.server.asked.clear()
            assertNull(phone.tap { edit(id) }, name)
            assertEquals(false, phone.tap { delete(id) }, name)
            assertEquals(0L, phone.server.epoch, name)
        }
        attempt("someone else's turn before it") {
            it.server.others("theirs").state = PromptState.Accepted
            it.type("mine")
        }
        attempt("someone else's message after it") {
            it.type("mine")
            it.server.others("theirs")
        }
        attempt("a turn that it joins") {
            it.type("first")
            it.server.begin("first")
            it.type("mine", SendPlace.ThisTurn)
        }
        attempt("an agent has it") {
            it.type("mine")
            it.server["mine"].state = PromptState.Dispatching
        }
        attempt("no connection") {
            it.type("mine")
            it.server.isOnline = false
        }
    }

    @Test
    fun `taking back works although the answer to it is lost`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.type("old")
            phone.live(LiveState.Queued)
            phone.server.way = { request, reply ->
                val answer = reply(request)
                if (request.url.endsWith("/stop")) throw IOException() else answer
            }
            assertEquals(true, phone.tap { delete(phone.id("old")) })
            phone.wait(10.minutes)
            assertEquals(emptyList(), phone.card)
            assertEquals(listOf("old"), phone.server.texts)
        }

    @Test
    fun `changed words go once, whatever became of the ones before`() {
        for (isThere in listOf(true, false)) {
            phone { phone ->
                phone.server.faults += lost
                phone.type("old")
                phone.wait(3.seconds)
                assertEquals(listOf("old: NotReceived"), phone.card)
                val body = phone.saved.body("m1")
                // It was under way for longer than anyone waits.
                if (isThere) phone.server.take(body)
                phone.server.faults += Fault.After
                phone.change("old", "new")
                phone.wait(10.seconds)
                if (isThere) {
                    assertEquals(listOf("new: EarlierVersionArrived"), phone.card)
                    assertEquals(listOf("old"), phone.server.texts)
                    phone.begin("old")
                    phone.end("old")
                    assertEquals(listOf("new: EarlierVersionArrived"), phone.card)
                    phone.tap { retry(phone.id("new")) }
                    assertEquals(listOf("old", "new"), phone.server.texts)
                } else {
                    assertEquals(emptyList(), phone.card)
                    assertEquals(listOf("new"), phone.server.texts)
                }
            }
        }
    }

    @Test
    fun `the files of a message are needed until nothing can bring it back`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.type("old")
            assertEquals(listOf("old"), phone.server.texts)
            // It is here again, under another name.
            assertNotNull(phone.tap { edit(phone.id("old")) })
            phone.tap { leaveEdit() }
            assertEquals(emptyList(), phone.gone)
            phone.become(WorkspaceState.Running)
            phone.type("two")
            phone.type("three")
            phone.finish()
            assertEquals(listOf("old", "two", "three"), phone.gone)
        }

    // Deleting

    @Test
    fun `the files of a deleted message are needed as long as it can come back`() =
        waiting("one", "two", "three") { phone ->
            phone.tap { delete(phone.id("one")) }
            phone.tap { undoDelete() }
            phone.tap { delete(phone.id("two")) }
            assertEquals(emptyList(), phone.gone)
            phone.tap { delete(phone.id("three")) }
            assertEquals(listOf("two"), phone.gone)
            phone.tap { forgetDeleted() }
            phone.tap { forgetDeleted() }
            assertEquals(listOf("two", "three"), phone.gone)
        }

    @Test
    fun `a deleted message comes back where it was`() =
        waiting("one", "two", "three") { phone ->
            val two = phone.id("two")
            assertEquals(true, phone.tap { delete(two) })
            assertEquals(two, phone.state.deleted)
            assertEquals(listOf("one", "three"), phone.texts)
            phone.tap { undoDelete() }
            assertEquals(listOf("one", "two", "three"), phone.texts)
            assertNull(phone.state.deleted)

            // What stood before it can be gone by then.
            phone.tap { delete(phone.id("three")) }
            phone.end("first")
            phone.begin("one")
            phone.type("four")
            phone.tap { undoDelete() }
            assertEquals(listOf("two", "three", "four"), phone.texts)
            phone.tap { delete(phone.id("two")) }
            phone.tap { forgetDeleted() }
            phone.tap { undoDelete() }
            assertEquals(listOf("three", "four"), phone.texts)
        }

    @Test
    fun `a deleted message never goes, and can't be deleted once it has left`() =
        phone { phone ->
            phone.isOnline.value = false
            phone.type("one")
            phone.type("two")
            assertEquals(true, phone.tap { delete(phone.id("one")) })
            assertEquals(false, phone.tap { delete("unknown") })
            phone.server.holdBefore = CompletableDeferred()
            phone.isOnline.value = true
            phone.wait(1.seconds)
            assertEquals(listOf("two…"), phone.bubbles)
            assertEquals(false, phone.tap { delete(phone.id("two")) })
            phone.server.holdBefore?.complete(Unit)
            phone.wait(1.seconds)
            assertEquals(listOf("two"), phone.server.texts)
        }

    @Test
    fun `a message that is being saved as leaving isn't deleted under it`() =
        phone { phone ->
            phone.isOnline.value = false
            phone.type("hello")
            val id = phone.id("hello")
            phone.saved.time = { 1.seconds }
            phone.isOnline.value = true
            phone.wait(500.milliseconds)
            var isGone: Boolean? = null
            phone.tap { delete(id).also { isGone = it } }
            phone.wait(10.seconds)
            assertEquals(false, isGone)
            assertEquals(listOf("hello"), phone.server.texts)
        }

    @Test
    fun `on a full phone nothing is deleted, changed or moved`() =
        waiting("one", "two") { phone ->
            phone.saved.isFull = true
            assertEquals(false, phone.tap { delete(phone.id("one")) })
            assertTrue(phone.state.isPhoneFull)
            assertEquals(SendResult.NotSaved, phone.change("one", "new"))
            phone.tap { leaveEdit() }
            phone.tap { move(phone.id("two"), phone.id("one")) }
            assertEquals(listOf("one", "two"), phone.texts)
            phone.saved.isFull = false
            phone.start()
            assertEquals(listOf("one", "two"), phone.texts)
        }

    // Before all others

    @Test
    fun `send now goes into the turn that runs`() =
        waiting("one", "two") { phone ->
            phone.tap { sendNow(phone.id("two")) }
            assertEquals(listOf("first", "two"), phone.server.texts)
            assertTrue(phone.server["two"].isSteer)
            assertEquals(listOf("two" to true), phone.state.outgoing.map { it.content.text to it.joinsTurn })
            assertEquals(listOf("one: Agent"), phone.card)
            // It doesn't let the next one go.
            phone.wait(10.minutes)
            assertEquals(listOf("first", "two"), phone.server.texts)
        }

    @Test
    fun `send now goes first when nothing runs`() =
        phone { phone ->
            phone.server.faults += Fault.Answer(503, """{"error":"maintenance"}""", mapOf("retry-after" to "30"))
            phone.type("one")
            phone.type("two")
            phone.tap { sendNow(phone.id("two")) }
            phone.wait(30.seconds)
            assertEquals(listOf("two"), phone.server.texts)
            assertFalse(phone.server["two"].isSteer)
        }

    @Test
    fun `send now keeps the request of a message that may have arrived`() =
        phone { phone ->
            phone.server.faults += lost
            phone.type("hello")
            phone.wait(3.seconds)
            val body = phone.saved.body("m1")
            phone.server.others("theirs")
            phone.live(LiveState.Working)
            phone.tap { retry("m1") }
            phone.tap { sendNow("m1") }
            assertEquals(body, phone.server["hello"].body)
            phone.server.others("later")
            assertEquals(1, phone.server.texts.count { it == "hello" })
        }

    @Test
    fun `send now does nothing for a message that needs something else first`() =
        phone { phone ->
            phone.server.faults += lost
            phone.type("hello")
            phone.type("later")
            phone.wait(3.seconds)
            phone.tap { stop() }
            assertEquals(listOf("hello: NotReceived", "later: Paused"), phone.card)
            phone.tap { sendNow("m1") }
            assertEquals(listOf("hello: NotReceived", "later: Paused"), phone.card)
            assertEquals(emptyList(), phone.server.texts)
        }

    @Test
    fun `an earlier try that arrived long ago is found`() =
        phone { phone ->
            phone.server.faults += lost
            phone.type("hello")
            phone.wait(3.seconds)
            phone.server.take(phone.saved.body("m1"))
            // The session goes on, and this phone sees that all before it is over.
            repeat(3) { phone.server.others("theirs $it").state = PromptState.Completed }
            phone.server.end("hello")
            phone.tap { readEnds() }
            phone.server.faults += Fault.After
            phone.tap { retry("m1") }
            phone.wait(10.seconds)
            assertEquals(emptyList(), phone.card)
            assertEquals(emptyList(), phone.bubbles)
            assertEquals(1, phone.server.texts.count { it == "hello" })
        }

    @Test
    fun `the answer to a plan goes before all others, also when it had to be sent again`() =
        waiting("one") { phone ->
            val review = PlanReview("plan", PlanDecision.Approve)
            phone.tap { send(MessageContent("yes"), OPTIONS, SendPlace.First, review) }
            phone.tap { sendNow(phone.id("yes")) }
            assertEquals(listOf("first"), phone.server.texts)
            phone.server.way = { request, reply ->
                if (request.body?.decodeToString()?.contains("yes") == true) throw IOException()
                reply(request)
            }
            phone.end("first")
            phone.wait(3.seconds)
            // What it was for may be over, so the others don't wait for it.
            assertEquals(listOf("yes: NotReceived"), phone.card)
            assertEquals(listOf("first", "one"), phone.server.texts)
            phone.type("two")
            phone.server.way = null
            phone.tap { retry(phone.id("yes")) }
            assertEquals(listOf("yes: Agent", "two: Agent"), phone.card)
            phone.finish()
            assertEquals(listOf("first", "one", "yes", "two"), phone.server.texts)
        }

    @Test
    fun `the answer to a plan goes also while the others are paused`() =
        waiting("one") { phone ->
            phone.server.stop()
            phone.live(LiveState.Stopping)
            phone.end("first", PromptState.Cancelled)
            phone.type("yes", SendPlace.First)
            assertEquals(listOf("first", "yes"), phone.server.texts)
            assertEquals(listOf("one: Paused"), phone.card)
        }

    // Files

    @Test
    fun `files that can't be brought into the workspace say so, and go again with the message`() =
        phone { phone ->
            var failure: CloudFailure? = CloudFailure(CloudFailure.Reason.Refused)
            phone.files =
                MessageFiles { _, content ->
                    failure?.let { throw it }
                    MessageContent(content.text)
                }
            phone.tap { send(MessageContent("look", waitsForFiles = true), OPTIONS) }
            phone.type("later")
            assertEquals(listOf("look: FilesFailed", "later: Agent"), phone.card)
            failure = null
            phone.tap { retry(phone.id("look")) }
            assertEquals(listOf("look"), phone.server.texts)

            phone.begin("look")
            phone.end("look")
            failure = CloudFailure(CloudFailure.Reason.Unreachable)
            phone.begin("later")
            phone.tap { send(MessageContent("more", waitsForFiles = true), OPTIONS) }
            phone.end("later")
            assertEquals(listOf("more: Connection"), phone.card)
            failure = null
            phone.wait(2.seconds)
            assertEquals(listOf("look", "later", "more"), phone.server.texts)
        }

    @Test
    fun `files that hang hold only their own message, and nothing once it is gone`() =
        phone { phone ->
            val asked = mutableListOf<String>()
            phone.files =
                MessageFiles { _, content ->
                    asked += content.text
                    CompletableDeferred<Unit>().await()
                    content
                }
            phone.tap { send(MessageContent("look", waitsForFiles = true), OPTIONS) }
            phone.type("later")
            phone.wait(1.hours)
            assertEquals(emptyList(), phone.server.texts)
            // Someone else's work isn't started over by a change of another message.
            phone.change("later", "changed")
            assertEquals(listOf("look"), asked)
            phone.saved.time = { 1.seconds }
            phone.tap { delete(phone.id("look")) }
            phone.wait(10.seconds)
            assertEquals(listOf("look"), asked)
            assertEquals(listOf("changed"), phone.server.texts)
        }

    @Test
    fun `files that say they are still missing aren't brought again and again`() =
        phone { phone ->
            var count = 0
            phone.files =
                MessageFiles { _, content ->
                    check(++count < 10)
                    content
                }
            phone.tap { send(MessageContent("look", waitsForFiles = true), OPTIONS) }
            phone.wait(1.minutes)
            assertEquals(1, count)
            assertEquals(listOf("look"), phone.server.texts)
        }

    @Test
    fun `a workspace that fails isn't started again and again for the files of a message`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.tap { send(MessageContent("look", waitsForFiles = true), OPTIONS) }
            assertEquals(listOf("start"), phone.server.asked)
            phone.become(WorkspaceState.Failed)
            phone.wait(1.hours)
            assertEquals(listOf("start"), phone.server.asked)
            assertEquals(listOf("look: WorkspaceDidNotStart"), phone.card)
            phone.tap { retry(phone.id("look")) }
            phone.become(WorkspaceState.Running)
            assertEquals(listOf("look"), phone.server.texts)
        }

    @Test
    fun `a refusal during the queue save waits for a tap before recovery`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.saved.time = { 100.milliseconds }
            phone.tap { send(MessageContent("look", waitsForFiles = true), OPTIONS) }
            // Waiting is saved. The phone is now recording the wake before it asks for one.
            phone.wait(250.milliseconds)
            phone.become(WorkspaceState.Failed, runs = false)
            phone.workspace.value =
                phone.workspace.value?.copy(recoverable = true, errorCode = "cloud_source_review_required")
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.server.asked)
            assertEquals(listOf("look: WorkspaceDidNotStart"), phone.card)
            phone.tap { retry(phone.id("look")) }
            assertEquals(listOf("recover"), phone.server.asked)
        }

    @Test
    fun `a start that nobody answers is tried again`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.server.faults += unreachable
            phone.tap { send(MessageContent("look", waitsForFiles = true), OPTIONS) }
            assertEquals(listOf("look: Connection"), phone.card)
            phone.wait(2.seconds)
            assertEquals(listOf("start"), phone.server.asked)
        }

    @Test
    fun `a message doesn't leave when its workspace is archived while it is being saved`() =
        phone { phone ->
            val before = phone.workspace.value
            phone.saved.time = { 100.milliseconds }
            phone.tap { send(MessageContent("hello"), OPTIONS) }
            // Saved once as waiting, and now as leaving.
            phone.wait(250.milliseconds)
            phone.workspace.value = before?.copy(archivedAt = "2026-01-02T00:00:00.000Z")
            phone.wait(10.minutes)
            assertEquals(emptyList(), phone.server.asked)
            assertEquals(listOf("hello: Archived"), phone.card)
            phone.workspace.value = before
            phone.wait(1.seconds)
            assertEquals(emptyList(), phone.server.asked)
            phone.tap { resume() }
            phone.wait(1.seconds)
            assertEquals(listOf("hello"), phone.server.texts)
        }

    @Test
    fun `with sending switched off everything can be done and nothing leaves`() =
        phone(sends = false) { phone ->
            phone.type("one")
            phone.type("two", SendPlace.First)
            phone.type("three", SendPlace.ThisTurn)
            phone.tap { sendNow(phone.id("one")) }
            phone.tap { delete(phone.id("two")) }
            phone.tap { undoDelete() }
            phone.change("three", "changed")
            phone.tap { check() }
            phone.tap { checkStop() }
            phone.tap { readEnds() }
            phone.wait(1.hours)
            assertEquals(
                3,
                phone.saved.saved.values
                    .single()
                    .messages.size,
            )
            assertEquals(emptyList(), phone.server.items)
        }

    // Time

    @Test
    fun `an hour without an answer takes few requests`() {
        val cases =
            mapOf(
                "no connection" to { null },
                "unreachable" to { unreachable },
                "broken" to { lost },
                "always 503" to { Fault.Answer(503, "<html>") },
                "updated for an hour" to
                    { Fault.Answer(503, """{"error":"maintenance"}""", mapOf("retry-after" to "0")) },
                "too many" to { Fault.Answer(429, "{}", mapOf("retry-after" to "0")) },
                "come back tomorrow" to { Fault.Answer(429, "{}", mapOf("retry-after" to "86400")) },
            )
        for ((name, fault) in cases) {
            phone { phone ->
                var count = 0
                phone.isOnline.value = name != "no connection"
                phone.server.way = { request, reply ->
                    count++
                    fault()?.let { phone.server.faults += it }
                    reply(request)
                }
                phone.type("hello")
                phone.type("later")
                phone.wait(1.hours)
                assertTrue(count <= 70, "$name: $count requests")
                assertEquals(emptyList(), phone.server.texts)
                phone.server.way = null
                phone.isOnline.value = true
                phone.wait(5.minutes)
                phone.state.rows
                    .firstOrNull { it.reason is WaitReason.Problem }
                    ?.let { phone.tap { retry(it.message.id) } }
                phone.finish()
                assertEquals(listOf("hello", "later"), phone.server.texts, name)
            }
        }
    }

    @Test
    fun `an hour in which the agent does nothing with a message takes few requests`() =
        phone { phone ->
            phone.type("hello")
            phone.type("later")
            phone.server.asked.clear()
            phone.wait(1.hours)
            assertTrue(phone.server.asked.size <= 70, "${phone.server.asked.size}")
        }
}
