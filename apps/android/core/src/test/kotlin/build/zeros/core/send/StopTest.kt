package build.zeros.core.send

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.WorkspaceState
import build.zeros.core.chat.FakeHistory
import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import build.zeros.core.live.LiveState
import build.zeros.core.send.FakePrompts.Fault
import build.zeros.core.send.SendPhone.Companion.OPTIONS
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import java.io.IOException
import java.net.ConnectException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** A Stop ends what was running and what was on its way when it was tapped, and never anything newer. */
class StopTest {
    private fun phone(test: suspend (SendPhone) -> Unit) = runTest { test(SendPhone(this)) }

    /** The agent works on `first`, and all of [texts] wait. */
    private fun working(
        vararg texts: String,
        test: suspend (SendPhone) -> Unit,
    ) = phone { phone ->
        phone.type("first")
        phone.begin("first")
        texts.forEach { phone.type(it) }
        test(phone)
    }

    /** Something happens to the next request to [path] only. */
    private fun SendPhone.next(
        path: String,
        happens: suspend (suspend () -> HttpResponse) -> HttpResponse,
    ) {
        server.way = { request: HttpRequest, reply ->
            if (request.url.substringBefore('?').endsWith(path) && (path != "/prompts" || request.method == "POST")) {
                server.way = null
                happens { reply(request) }
            } else {
                reply(request)
            }
        }
    }

    /** The server did it, and nobody hears. */
    private fun HttpResponse.lost(): Nothing = throw IOException()

    private val SendPhone.stops: Int get() = server.asked.count { it.startsWith("stop") }

    private fun SendPhone.endStopped(text: String) {
        live(LiveState.Stopping)
        end(text, PromptState.Cancelled)
    }

    @Test
    fun `only confirmed follow-ups can extend a completed opening`() =
        working { phone ->
            val server = phone.server
            server.end("first")
            val joined = server.others("steer").also { server.end("steer") }
            val chat = FakeHistory.CHAT
            val snapshot = server.client.stopSnapshot(chat, 0)
            val last = checkNotNull(snapshot.target("m1", null, setOf(joined.id)))
            assertEquals(joined.id, last.userMessageId)
            val stop = PendingStop(last.epoch, "m1", last.sequence, messageId = joined.id)
            assertEquals(StopAction.Send, snapshot.action(stop, repeat = true, targeted = true))
            assertEquals(StopAction.Finished, snapshot.action(stop, repeat = true, targeted = false))
            server.others("successor")
            val later = server.client.stopSnapshot(chat, 0)
            assertEquals(StopAction.Newer, later.action(stop, repeat = true, targeted = true))
        }

    @Test
    fun `a refused cut survives a restart as one held edit`() =
        working { phone ->
            phone.targeted = true
            val opening = Message(0, "m1", "text", """{"role":"user"}""", 0)
            phone.transcript = Transcript(1, 1, listOf(opening), null, null)
            phone.start()
            var stopped = 0
            phone.takeOut = { error("The newer turn must stay") }
            phone.next("/prompts/stop") {
                stopped++
                phone.server.others("next")
                val response = """{"chatId":"chat","epoch":"0","result":"newer_turn"}"""
                HttpResponse(200, emptyMap(), response.encodeToByteArray())
            }
            val id = phone.sayAgain("first", "keep this")
            assertEquals(1, stopped)
            phone.start()
            phone.wait(3.seconds)
            val message =
                phone.state.rows
                    .single { it.message.id == id }
                    .message
            assertEquals(SendProblem.HistoryChanged, message.problem)
            assertEquals(QueuedMessage.State.NotSent, message.state)
            assertEquals(opening.id, message.replaces)
            assertEquals("keep this", message.content.text)
            assertEquals(1, stopped)
        }

    @Test
    fun `a late receipt cannot turn an unexplained refusal into a stop of the whole chat`() =
        working { phone ->
            val client = CloudClient("https://api.example.com", true, phone.server::send)
            val chat = FakeHistory.CHAT
            val receipt =
                client
                    .stopSnapshot(chat, 0)
                    .items
                    .single()
                    .receipt
            phone.server.faults += Fault.Answer(400)
            assertFalse(client.stopLate(chat, receipt))
            assertEquals(0, phone.stops)
        }

    @Test
    fun `an older server only stops a late receipt while it is still current`() {
        for (newer in listOf(false, true)) {
            working { phone ->
                val client = CloudClient("https://api.example.com", true, phone.server::send)
                val chat = FakeHistory.CHAT
                val receipt = checkNotNull(client.stopSnapshot(chat, 0).current).receipt
                if (newer) phone.server.others("follow-up").state = PromptState.Completed
                phone.server.faults +=
                    Fault.Answer(400, """{"error":{"code":"invalid_request","message":"Invalid conversation Stop"}}""")
                assertEquals(!newer, client.stopLate(chat, receipt))
                assertEquals(if (newer) 0 else 1, phone.stops)
            }
        }
    }

    @Test
    fun `an incomplete or invalid target never reaches the legacy fallback`() =
        working { phone ->
            val client = CloudClient("https://api.example.com", true, phone.server::send)
            for ((sequence, id) in listOf(0L to "first", 1L to null, 1L to "", 1L to "cloud:reserved")) {
                assertFailsWith<CloudFailure> { client.stop(FakeHistory.CHAT, 0, sequence, id) }
            }
            assertEquals(0, phone.stops)
        }

    @Test
    fun `only another tap can repeat a lost Stop, and only on its own turn`() {
        for (newer in listOf(false, true)) {
            working { phone ->
                phone.next("/stop") {
                    phone.server.isOnline = false
                    throw IOException()
                }
                phone.tap { stop("m1") }
                phone.wait(5.seconds)
                assertEquals(StopState.Unsure, phone.state.stop)
                phone.tap { checkStop() }
                assertEquals(0, phone.stops)
                if (newer) {
                    phone.server.end("first")
                    phone.server.others("next").state = PromptState.Accepted
                }
                phone.server.isOnline = true
                phone.tap { stop("m1") }
                if (newer) {
                    assertEquals(0, phone.stops)
                    assertFalse(phone.server["next"].isCancelRequested)
                    assertEquals(StopNotice.NewerTurn, phone.state.stopNotice)
                } else {
                    assertEquals(1, phone.stops)
                    assertTrue(phone.server["first"].isCancelRequested)
                    assertEquals(StopState.Stopping, phone.state.stop)
                    phone.endStopped("first")
                    assertEquals(StopState.Idle, phone.state.stop)
                }
            }
        }
    }

    @Test
    fun `a replacement chat with the same sequence survives another tap`() =
        working { phone ->
            phone.next("/stop") {
                phone.server.isOnline = false
                throw IOException()
            }
            phone.tap { stop("m1") }
            phone.wait(4.seconds)
            assertEquals(StopState.Unsure, phone.state.stop)
            val first = phone.server.items.single()
            val next = FakePrompts.Item("replacement", first.body, first.sequence, first.epoch, first.workspaceState)
            next.state = PromptState.Accepted
            phone.server.items[0] = next
            phone.server.isOnline = true
            phone.tap { stop() }
            assertEquals(StopNotice.NewerTurn, phone.state.stopNotice)
            assertEquals(0, phone.stops)
            assertFalse(next.isCancelRequested)
        }

    @Test
    fun `an accepted Stop is still stopping after a restart and a lost connection`() =
        working { phone ->
            phone.tap { stop() }
            phone.server.isOnline = false
            phone.start()
            phone.wait(10.seconds)
            assertEquals(StopState.Stopping, phone.state.stop)
            phone.server.isOnline = true
            phone.endStopped("first")
            phone.wait(5.seconds)
            assertEquals(StopState.Idle, phone.state.stop)
            assertEquals(1, phone.stops)
        }

    @Test
    fun `a completed steer is still part of the turn until the opening ends`() =
        working { phone ->
            phone.type("steer", SendPlace.ThisTurn)
            phone.server.end("steer")
            phone.tap { stop("m1") }
            assertEquals(1, phone.stops)
            assertEquals(StopState.Stopping, phone.state.stop)
            phone.wait(5.seconds)
            assertEquals(StopState.Stopping, phone.state.stop)
            phone.endStopped("first")
            assertEquals(StopState.Idle, phone.state.stop)
        }

    @Test
    fun `a failed read cannot move a retry past a steer into the next turn`() =
        working { phone ->
            phone.type("steer", SendPlace.ThisTurn)
            phone.server.end("steer")
            phone.server.faults += Fault.Before(ConnectException())
            phone.tap { stop("m1") }
            assertEquals(StopState.Failed, phone.state.stop)
            phone.server.end("first")
            phone.server.others("next").state = PromptState.Accepted
            phone.tap { stop("next") }
            assertEquals(0, phone.stops)
            assertEquals(StopNotice.NewerTurn, phone.state.stopNotice)
        }

    @Test
    fun `a queued successor protects the entire chat from a legacy Stop`() =
        working { phone ->
            phone.server.others("next")
            phone.tap { stop("m1") }
            assertEquals(0, phone.stops)
            assertEquals(StopNotice.NewerTurn, phone.state.stopNotice)
        }

    @Test
    fun `a Stop ends the turn, and what waits stays until the person lets it go on`() =
        working("one", "two") { phone ->
            assertTrue(phone.state.canStop)
            phone.tap { stop("turn") }
            assertTrue(phone.server["first"].isCancelRequested)
            assertEquals(StopState.Stopping, phone.state.stop)
            assertEquals(setOf("m1", "turn"), phone.state.stoppedTurns)
            assertEquals(listOf("one: Paused", "two: Paused"), phone.card)
            phone.endStopped("first")
            assertEquals(StopState.Idle, phone.state.stop)
            phone.wait(10.minutes)
            assertEquals(listOf("one: Paused", "two: Paused"), phone.card)
            assertTrue(phone.state.isPaused)
            assertFalse(phone.state.canStop)
            assertEquals(listOf("first"), phone.server.texts)
            assertNull(phone.state.stopNotice)
            phone.start()
            phone.wait(10.minutes)
            assertEquals(listOf("one: Paused", "two: Paused"), phone.card)
            assertEquals(setOf("m1", "turn"), phone.state.stoppedTurns)

            phone.tap { resume() }
            assertEquals(listOf("first", "one"), phone.server.texts)
            assertEquals(1, phone.stops)
        }

    @Test
    fun `while a Stop is on its way nothing goes, and it shows`() =
        working("one") { phone ->
            val hold = CompletableDeferred<Unit>()
            phone.next("/stop") {
                hold.await()
                it()
            }
            phone.tap { stop() }
            assertEquals(StopState.Stopping, phone.state.stop)
            phone.end("first")
            phone.wait(5.seconds)
            assertEquals(listOf("first"), phone.server.texts)
            hold.complete(Unit)
            phone.wait(1.minutes)
            assertEquals(StopState.Idle, phone.state.stop)
            assertEquals(listOf("one: Paused"), phone.card)
            assertEquals(listOf("first"), phone.server.texts)
        }

    @Test
    fun `a lost answer to a Stop is asked for, and the Stop never goes twice`() {
        for (arrived in listOf(true, false)) {
            working("one") { phone ->
                phone.next("/stop") {
                    if (arrived) it().lost() else throw IOException()
                }
                phone.tap { stop() }
                assertEquals(StopState.Stopping, phone.state.stop)
                phone.wait(3.seconds)
                assertEquals(if (arrived) StopState.Stopping else StopState.Failed, phone.state.stop)
                assertEquals(arrived, phone.server["first"].isCancelRequested)
                assertEquals(setOf("m1").takeIf { arrived }.orEmpty(), phone.state.stoppedTurns)
                phone.wait(10.minutes)
                assertEquals(if (arrived) 1 else 0, phone.stops)
                assertEquals(listOf("one: Paused"), phone.card)
                // It ends by itself, and then nothing has failed any more.
                phone.end("first")
                assertEquals(StopState.Idle, phone.state.stop)
                assertEquals(listOf("first"), phone.server.texts)
            }
        }
    }

    @Test
    fun `without a connection it isn't known whether a Stop took, until someone says so`() =
        working("one") { phone ->
            phone.next("/stop") {
                it().also { phone.server.isOnline = false }.lost()
            }
            phone.tap { stop() }
            phone.wait(3.seconds)
            assertEquals(StopState.Unsure, phone.state.stop)
            phone.tap { checkStop() }
            assertEquals(StopState.Unsure, phone.state.stop)
            // The card shows one thing at a time.
            phone.tap { stop() }
            assertEquals(StopState.Unsure, phone.state.stop)
            phone.server.isOnline = true
            phone.tap { stop() }
            assertEquals(StopState.Stopping, phone.state.stop)
            assertEquals(1, phone.stops)
            assertEquals(1L, phone.server.epoch)
            phone.endStopped("first")
            assertEquals(StopState.Idle, phone.state.stop)
        }

    @Test
    fun `a Stop that never left says so and holds what waits`() =
        working("one") { phone ->
            phone.server.faults += Fault.Before(ConnectException())
            phone.tap { stop() }
            assertEquals(StopState.Failed, phone.state.stop)
            assertEquals(0, phone.stops)
            assertEquals(listOf("one: Paused"), phone.card)
            phone.tap { stop() }
            assertEquals(StopState.Stopping, phone.state.stop)
            assertTrue(phone.server["first"].isCancelRequested)
            phone.endStopped("first")
            assertEquals(StopState.Idle, phone.state.stop)
        }

    @Test
    fun `a Stop works on a full phone`() =
        working { phone ->
            phone.saved.isFull = true
            phone.tap { stop() }
            assertTrue(phone.server["first"].isCancelRequested)
            assertEquals(StopState.Stopping, phone.state.stop)
            phone.endStopped("first")
            assertEquals(StopState.Idle, phone.state.stop)
        }

    @Test
    fun `when someone else stops the session, what waits waits here too`() =
        working("one") { phone ->
            phone.server.stop()
            phone.live(LiveState.Stopping)
            assertEquals(listOf("one: Paused"), phone.card)
            assertEquals(StopState.Idle, phone.state.stop)
            phone.end("first", PromptState.Cancelled)
            phone.wait(10.minutes)
            assertEquals(listOf("one: Paused"), phone.card)
            assertEquals(emptySet(), phone.state.stoppedTurns)
            val end = phone.state.ends.last()
            assertEquals(CancelCause.Person, (end.cancelCause as? build.zeros.core.ServerValue.Known)?.value)
            assertEquals(0, phone.stops)
        }

    @Test
    fun `someone else's Stop is found although the live connection was away`() =
        phone { phone ->
            phone.type("first")
            phone.type("one")
            phone.live(null)
            phone.server.begin("first")
            phone.chat += "m1"
            phone.server.stop()
            phone.server.end("first", PromptState.Cancelled)
            phone.wait(1.minutes)
            assertEquals(listOf("one: Paused"), phone.card)
            assertEquals(listOf("first"), phone.server.texts)
        }

    @Test
    fun `a turn that is over is said to be, and nothing is stopped`() =
        phone { phone ->
            phone.tap { stop() }
            assertEquals(StopNotice.AlreadyFinished, phone.state.stopNotice)
            assertEquals(StopState.Idle, phone.state.stop)
            assertEquals(0L, phone.server.epoch)
            phone.type("next")
            assertNull(phone.state.stopNotice)
            assertEquals(listOf("next"), phone.server.texts)
        }

    @Test
    fun `a Stop that comes after someone else's never ends the turn after that`() =
        working("one") { phone ->
            phone.next("/stop") {
                // Between the tap and its arrival.
                phone.server.stop()
                phone.server.end("first", PromptState.Cancelled)
                phone.server.others("theirs").state = PromptState.Accepted
                it()
            }
            phone.tap { stop() }
            assertFalse(phone.server["theirs"].isCancelRequested)
            assertEquals(StopNotice.NewerTurn, phone.state.stopNotice)
            assertEquals(StopState.Idle, phone.state.stop)
            assertEquals(listOf("one: Paused"), phone.card)
            phone.live(LiveState.Idle)
            assertNull(phone.state.stopNotice)
        }

    @Test
    fun `a message that was stopped before an agent had it waits again, under another name`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.type("hello")
            phone.type("later")
            phone.live(LiveState.Queued)
            phone.tap { stop() }
            phone.live(LiveState.Idle)
            assertEquals(listOf("hello: Paused", "later: Paused"), phone.card)
            phone.become(WorkspaceState.Running)
            phone.wait(10.minutes)
            assertEquals(1, phone.server.items.size)
            phone.tap { resume() }
            assertEquals(listOf("hello", "hello"), phone.server.texts)
            assertEquals(
                2,
                phone.server.items
                    .map { it.id }
                    .distinct()
                    .size,
            )
        }

    @Test
    fun `a stopped answer to a plan and one sent now wait like the others`() {
        for (place in listOf(SendPlace.First, SendPlace.ThisTurn)) {
            phone { phone ->
                phone.become(WorkspaceState.Stopped)
                phone.type("hello", place)
                phone.live(LiveState.Queued)
                phone.tap { stop() }
                phone.live(LiveState.Idle)
                phone.wait(1.minutes)
                assertEquals(listOf("hello: Paused"), phone.card, "$place")
                assertEquals(1, phone.server.items.size, "$place")
            }
        }
    }

    @Test
    fun `a message for the turn that is stopped waits as well`() =
        working { phone ->
            phone.server.faults += Fault.Answer(429, "{}", mapOf("retry-after" to "30"))
            phone.type("one", SendPlace.ThisTurn)
            phone.tap { stop() }
            phone.endStopped("first")
            phone.wait(10.minutes)
            assertEquals(listOf("one: Paused"), phone.card)
            assertEquals(listOf("first"), phone.server.texts)
        }

    // On its way

    @Test
    fun `what is on its way when Stop is tapped is stopped with it`() {
        for (travel in listOf(1.seconds, 10.seconds)) {
            phone { phone ->
                phone.next("/prompts") {
                    delay(travel)
                    it()
                }
                phone.type("hello")
                phone.type("later")
                phone.tap { stop() }
                assertEquals(StopState.Stopping, phone.state.stop)
                phone.wait(20.seconds)
                assertEquals(PromptState.Cancelled, phone.server["hello"].state, "$travel")
                assertEquals(StopState.Idle, phone.state.stop)
                phone.wait(10.minutes)
                assertEquals(listOf("hello: Paused", "later: Paused"), phone.card, "$travel")
                assertEquals(listOf("hello"), phone.server.texts)
                phone.tap { resume() }
                assertEquals(listOf("hello", "hello"), phone.server.texts)
            }
        }
    }

    @Test
    fun `what arrives after the Stop is stopped also when its answer is lost or the app is closed`() {
        for (isClosed in listOf(true, false)) {
            phone { phone ->
                var body = ""
                phone.server.way = { request, reply ->
                    if (request.url.endsWith("/prompts")) {
                        body = checkNotNull(request.body).decodeToString()
                        delay(5.seconds)
                        throw IOException()
                    }
                    reply(request)
                }
                phone.type("hello")
                phone.tap { stop() }
                phone.wait(4.seconds)
                assertEquals(1L, phone.server.epoch)
                phone.server.take(body)
                if (isClosed) phone.start()
                phone.wait(10.seconds)
                assertEquals(PromptState.Cancelled, phone.server["hello"].state, "$isClosed")
                assertEquals(listOf("hello: Paused"), phone.card, "$isClosed")
            }
        }
    }

    @Test
    fun `what arrives after the Stop runs if someone else's turn would end with it`() =
        phone { phone ->
            phone.next("/prompts") {
                delay(10.seconds)
                phone.server.others("theirs").state = PromptState.Accepted
                it()
            }
            phone.type("hello")
            phone.tap { stop() }
            phone.wait(20.seconds)
            assertFalse(phone.server["theirs"].isCancelRequested)
            assertEquals(PromptState.Queued, phone.server["hello"].state)
            phone.server.end("theirs")
            phone.begin("hello")
            phone.end("hello")
            assertEquals(emptyList(), phone.card)
            assertEquals(1, phone.server.texts.count { it == "hello" })
        }

    @Test
    fun `an answer that was lost doesn't make a Stop think that nothing runs`() =
        phone { phone ->
            phone.server.faults += Fault.After
            phone.type("hello")
            phone.wait(1.seconds)
            phone.tap { stop() }
            phone.wait(5.seconds)
            assertNull(phone.state.stopNotice)
            assertEquals(PromptState.Cancelled, phone.server["hello"].state)
            phone.wait(10.seconds)
            assertEquals(listOf("hello: Paused"), phone.card)
        }

    @Test
    fun `a message that is still being saved when Stop is tapped waits`() {
        for (place in SendPlace.entries) {
            // Once as waiting, and then as leaving.
            for (moment in listOf(50, 150, 250, 350)) {
                working { phone ->
                    phone.saved.time = { 100.milliseconds }
                    phone.tap { send(MessageContent("one"), OPTIONS, place) }
                    phone.wait(moment.milliseconds)
                    phone.tap { stop() }
                    phone.wait(1.seconds)
                    phone.endStopped("first")
                    phone.wait(1.minutes)
                    assertEquals(listOf("one: Paused"), phone.card, "$place $moment")
                    assertEquals(listOf("first"), phone.server.texts, "$place $moment")
                }
            }
        }
    }

    @Test
    fun `a message that comes back from its way after a Stop waits like the others`() =
        phone { phone ->
            phone.live(LiveState.Idle)
            phone.isOnline.value = false
            phone.type("one")
            phone.type("two")
            phone.tap { sendNow("m2") }
            phone.next("/prompts") {
                delay(1.seconds)
                throw ConnectException()
            }
            phone.isOnline.value = true
            phone.wait(500.milliseconds)
            assertEquals(listOf("two…"), phone.bubbles)
            phone.tap { stop() }
            phone.wait(1.minutes)
            assertEquals(listOf("one: Paused", "two: Paused"), phone.card)
            assertEquals(emptyList(), phone.server.texts)
        }

    // Going on

    @Test
    fun `a message sent after the Stop means go on, however late the rest comes`() {
        for (hasBegun in listOf(true, false)) {
            phone { phone ->
                phone.type("first")
                if (hasBegun) phone.begin("first")
                phone.type("one")
                phone.tap { stop() }
                phone.type("new")
                // The live connection still tells of the turn before.
                phone.live(LiveState.Working)
                phone.live(LiveState.Stopping)
                if (hasBegun) phone.server.end("first", PromptState.Cancelled)
                phone.live(LiveState.Idle)
                phone.wait(3.seconds)
                assertFalse(phone.state.isPaused, "$hasBegun")
                val next = if (hasBegun) "one" else "first"
                assertEquals(listOf("first", next), phone.server.texts, "$hasBegun")
            }
        }
    }

    @Test
    fun `a message and Resume while the Stop is on its way count as well, and so does another Stop after them`() {
        val taps =
            mapOf<String, (SendPhone) -> Unit>(
                "new" to { it.type("new") },
                "resume" to { phone -> phone.tap { resume() } },
                "now" to { phone -> phone.tap { sendNow("m2") } },
            )
        for ((name, goOn) in taps) {
            for (stopsAgain in listOf(false, true)) {
                working("one") { phone ->
                    phone.next("/stop") {
                        delay(2.seconds)
                        it()
                    }
                    phone.tap { stop() }
                    phone.wait(1.seconds)
                    goOn(phone)
                    if (stopsAgain) phone.tap { stop() }
                    phone.wait(3.seconds)
                    phone.endStopped("first")
                    phone.wait(3.seconds)
                    assertEquals(stopsAgain, phone.state.isPaused, "$name $stopsAgain")
                    val expected = listOfNotNull("first", "one".takeUnless { stopsAgain })
                    assertEquals(expected, phone.server.texts, "$name $stopsAgain")
                    assertEquals(1, phone.stops)
                }
            }
        }
    }

    @Test
    fun `another person's Stop after the own one pauses again`() =
        working("one") { phone ->
            phone.tap { stop() }
            phone.endStopped("first")
            phone.tap { resume() }
            phone.begin("one")
            phone.type("two")
            phone.server.stop()
            phone.live(LiveState.Stopping)
            assertEquals(listOf("two: Paused"), phone.card)
        }

    @Test
    fun `a message that was deleted before the Stop and comes back after it waits`() =
        working("one") { phone ->
            phone.tap { delete("m2") }
            phone.tap { stop() }
            phone.endStopped("first")
            phone.tap { undoDelete() }
            phone.wait(1.minutes)
            assertEquals(listOf("one: Paused"), phone.card)
        }

    @Test
    fun `trying one again leaves the others paused, unless Stop is tapped after it`() {
        for (stopsAgain in listOf(false, true)) {
            phone { phone ->
                phone.become(WorkspaceState.Failed)
                phone.type("one")
                phone.type("two")
                phone.tap { stop() }
                assertEquals(listOf("one: WorkspaceDidNotStart", "two: Paused"), phone.card)
                phone.next("/start") {
                    delay(1.seconds)
                    it()
                }
                phone.tap { retry("m1") }
                if (stopsAgain) phone.tap { stop() }
                phone.wait(5.seconds)
                phone.become(WorkspaceState.Running)
                assertEquals(listOfNotNull("one".takeUnless { stopsAgain }), phone.server.texts)
                assertEquals("two: Paused", phone.card.last())
            }
        }
    }

    @Test
    fun `a message that is taken back while Stop is tapped waits`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.type("hello")
            phone.live(LiveState.Queued)
            phone.server.way = { request, reply ->
                delay(500.milliseconds)
                reply(request)
            }
            phone.tap { edit("m1") }
            phone.tap { stop() }
            phone.wait(10.seconds)
            phone.tap { leaveEdit() }
            phone.wait(10.minutes)
            assertEquals(listOf("hello: Paused"), phone.card)
            assertEquals(listOf("hello"), phone.server.texts)
        }

    // Closed in the middle

    @Test
    fun `a Stop is settled after the app was closed in the middle of it`() {
        for (arrived in listOf(true, false)) {
            working("one") { phone ->
                phone.next("/stop") {
                    if (arrived) it().also { awaitCancellation() } else awaitCancellation()
                }
                phone.tap { stop("turn") }
                phone.start()
                assertEquals(StopState.Stopping, phone.state.stop)
                phone.wait(3.seconds)
                assertEquals(if (arrived) StopState.Stopping else StopState.Failed, phone.state.stop, "$arrived")
                assertEquals(if (arrived) setOf("m1", "turn") else emptySet(), phone.state.stoppedTurns)
                phone.end("first")
                phone.wait(10.minutes)
                assertEquals(listOf("one: Paused"), phone.card)
                assertEquals(if (arrived) 1 else 0, phone.stops)
            }
        }
    }

    @Test
    fun `closing the app right after the tap still holds what waits`() =
        working("one") { phone ->
            phone.server.holdBefore = CompletableDeferred()
            phone.tap { stop() }
            phone.server.holdBefore = null
            phone.start()
            phone.end("first")
            phone.wait(10.minutes)
            assertEquals(listOf("one: Paused"), phone.card)
            assertEquals(listOf("first"), phone.server.texts)
        }

    @Test
    fun `an hour without knowing whether a Stop took is asked about few times`() =
        working("one") { phone ->
            phone.next("/stop") {
                phone.server.isOnline = false
                throw IOException()
            }
            var count = 0
            phone.tap { stop() }
            phone.server.way = { request, reply ->
                count++
                reply(request)
            }
            phone.wait(60.minutes)
            assertEquals(StopState.Unsure, phone.state.stop)
            assertTrue(count in 1..70, "$count")
        }
}
