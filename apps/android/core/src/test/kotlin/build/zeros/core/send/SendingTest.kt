package build.zeros.core.send

import build.zeros.core.AgentId
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import build.zeros.core.send.FakePrompts.Fault
import build.zeros.core.send.SendPhone.Companion.OPTIONS
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.runTest
import java.io.IOException
import java.net.ConnectException
import java.net.UnknownHostException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** From the tap on Send to the answer of the server, with everything that can go wrong between them. */
class SendingTest {
    private fun phone(
        sends: Boolean = true,
        test: suspend (SendPhone) -> Unit,
    ) = runTest { test(SendPhone(this, sends)) }

    private val lost = Fault.Before(IOException())

    @Test
    fun aNewerChatRecordWinsOverTheReceiptButNotOverAWaitingMessage() {
        val sent = SendState(lastAcceptedSpeed = PromptSpeed.Fast, acceptedAt = 100)
        assertEquals(PromptSpeed.Fast, sent.speedSoFar(PromptSpeed.Off, 99))
        assertEquals(PromptSpeed.Off, sent.speedSoFar(PromptSpeed.Off, 101))
        val waiting = sent.copy(waitingSpeed = PromptSpeed.Fast)
        assertEquals(PromptSpeed.Fast, waiting.speedSoFar(PromptSpeed.Off, 101))
    }

    @Test
    fun `a speed refusal waits for a tap and the saved choice survives restart`() =
        phone { phone ->
            phone.server.faults += Fault.Answer(503, """{"error":{"code":"prompt_speed_unavailable"}}""")
            phone.tap { send(MessageContent("quick"), OPTIONS.copy(speed = PromptSpeed.Fast)) }
            phone.wait(10.minutes)
            assertEquals(listOf("quick: FastUnavailable"), phone.card)
            phone.start()
            assertEquals(listOf("refused"), phone.server.asked)
            assertNull(phone.state.lastAcceptedSpeed)
            phone.tap { retry("m1") }
            assertEquals(PromptSpeed.Fast, phone.state.lastAcceptedSpeed)
            assertTrue(""""speed":"fast"""" in phone.server["quick"].body)
            assertEquals(listOf("quick"), phone.server.texts)
            phone.begin("quick")
            phone.end("quick")
            phone.wait(1.minutes)
            phone.start()
            assertEquals(PromptSpeed.Fast, phone.state.sentSpeeds["m1"])
            assertEquals(PromptSpeed.Fast, phone.state.lastAcceptedSpeed)
            phone.tap { send(MessageContent("standard"), OPTIONS.copy(speed = PromptSpeed.Off)) }
            assertEquals(PromptSpeed.Off, phone.state.lastAcceptedSpeed)
            phone.start()
            assertEquals(PromptSpeed.Off, phone.state.lastAcceptedSpeed)
        }

    @Test
    fun `an echoed id belongs to this phone before the receipt and after restarting`() =
        phone { phone ->
            phone.server.holdAfter = CompletableDeferred()
            val id = phone.type("hello")
            phone.begin("hello")
            assertEquals(setOf(id), phone.sender.sentIds.value)
            phone.start()
            assertEquals(setOf(id), phone.sender.sentIds.value)
            phone.server.holdAfter?.complete(Unit)
            phone.wait(10.seconds)
            phone.end("hello")
            phone.wait(1.minutes)
            assertTrue(
                phone.saved.saved.values
                    .all { it.messages.isEmpty() },
            )
            phone.start()
            assertEquals(setOf(id), phone.sender.sentIds.value)
            assertEquals(emptyList(), phone.bubbles)
            assertEquals(listOf("hello"), phone.server.texts)
        }

    @Test
    fun `waiting here or sent by another phone does not confer ownership`() =
        phone { phone ->
            phone.live(LiveState.Working)
            phone.type("waiting")
            phone.sender.shows(setOf(phone.server.others("waiting").id))
            phone.start()
            assertEquals(emptySet(), phone.sender.sentIds.value)
        }

    @Test
    fun `a message goes at once, and leaves when its turn is over`() =
        phone { phone ->
            val id = phone.type("hello")
            assertEquals(listOf("post hello"), phone.server.asked)
            assertEquals(listOf("hello"), phone.bubbles)
            assertEquals(emptyList(), phone.card)
            assertFalse(phone.state.canStop)

            phone.begin("hello")
            assertTrue(phone.state.canStop)
            assertEquals(emptyList(), phone.bubbles)
            phone.end("hello")
            assertEquals(emptyList(), phone.card)
            assertFalse(phone.state.canStop)
            assertEquals(listOf(id), phone.server.items.map { it.id })
            assertTrue("prompt-start-failed-v1" in phone.server.features)
        }

    @Test
    fun `the request names what the server knows and nothing that isn't set`() =
        phone { phone ->
            phone.type("hello")
            val expected =
                """{"chatId":"chat","userMessageId":"m1","agentId":"claude","model":"opus","effort":"high",""" +
                    """"prompt":[{"type":"text","text":"hello"}],"startedAt":1790000000000}"""
            assertEquals(expected, phone.server["hello"].body)

            phone.begin("hello")
            phone.end("hello")
            val review = PlanReview("plan", PlanDecision.Approve)
            val options = OPTIONS.copy(permissionMode = PermissionMode.FullAccess, speed = PromptSpeed.Fast)
            phone.tap { send(MessageContent("Approved"), options, SendPlace.First, review) }
            val answer =
                """{"chatId":"chat","userMessageId":"m2","agentId":"claude","mode":"prompt",""" +
                    """"planReview":{"id":"plan","decision":"approve"},""" +
                    """"prompt":[{"type":"text","text":"Approved"}],"startedAt":1790000000000}"""
            assertEquals(answer, phone.server["Approved"].body)
        }

    @Test
    fun `a message is on the disk before it leaves`() =
        phone { phone ->
            phone.server.holdBefore = CompletableDeferred()
            phone.type("hello")
            assertEquals(listOf("hello…"), phone.bubbles)
            val saved =
                phone.saved.saved.values
                    .single()
                    .messages
                    .getValue("m1")
            assertTrue("\"state\":\"Sending\"" in saved && "userMessageId" in saved, saved)
            assertEquals(emptyList(), phone.server.items)
        }

    @Test
    fun `an empty message and one that the server can't take aren't sent`() =
        phone { phone ->
            assertEquals(SendResult.Empty, phone.tap { send(MessageContent(" \n"), OPTIONS) })
            assertEquals(SendResult.TooLarge, phone.tap { send(MessageContent("x".repeat(256 * 1024)), OPTIONS) })
            assertEquals(SendResult.TooLarge, phone.tap { send(MessageContent("ä".repeat(130 * 1024)), OPTIONS) })
            assertEquals(emptyList(), phone.server.asked)
            assertEquals(emptyList(), phone.card)
            phone.type("x".repeat(255 * 1024))
            assertEquals(1, phone.server.items.size)
        }

    @Test
    fun `without room on the phone nothing is sent, and the composer keeps the words`() =
        phone { phone ->
            phone.saved.isFull = true
            assertEquals(SendResult.NotSaved, phone.tap { send(MessageContent("hello"), OPTIONS) })
            assertTrue(phone.state.isPhoneFull)
            assertEquals(emptyList(), phone.server.asked)
            assertEquals(emptyList(), phone.bubbles)
            phone.saved.isFull = false
            phone.type("hello")
            assertFalse(phone.state.isPhoneFull)
            assertEquals(listOf("hello"), phone.server.texts)
        }

    @Test
    fun `a message waits here while it can't be saved as leaving`() =
        phone { phone ->
            phone.saved.afterSave = { phone.saved.isFull = true }
            phone.type("hello")
            assertEquals(emptyList(), phone.server.items)
            phone.saved.afterSave = {}
            phone.saved.isFull = false
            phone.wait(11.seconds)
            assertEquals(listOf("hello"), phone.server.texts)
        }

    @Test
    fun `a message that was sent offline goes when the phone is back`() =
        phone { phone ->
            phone.isOnline.value = false
            phone.type("one")
            phone.type("two")
            assertEquals(listOf("one: Connection", "two: Connection"), phone.card)
            phone.start()
            assertEquals(listOf("one: Connection", "two: Connection"), phone.card)
            assertEquals(emptyList(), phone.server.asked)
            phone.isOnline.value = true
            phone.wait(1.seconds)
            assertEquals(listOf("one"), phone.server.texts)
            assertEquals(listOf("two: Agent"), phone.card)
        }

    @Test
    fun `a server that can't be reached is tried again, less and less often`() =
        phone { phone ->
            repeat(3) { phone.server.faults += Fault.Before(UnknownHostException()) }
            phone.server.faults += Fault.Before(ConnectException())
            phone.type("hello")
            assertEquals(listOf("hello: Connection"), phone.card)
            phone.wait(2.seconds)
            phone.wait(4.seconds)
            assertEquals(1, phone.server.faults.size)
            phone.wait(7.seconds)
            assertEquals(1, phone.server.faults.size)
            phone.wait(1.seconds)
            assertEquals(emptyList(), phone.server.faults)
            phone.wait(16.seconds)
            assertEquals(listOf("hello"), phone.server.texts)
        }

    @Test
    fun `an answer that was lost is asked for, and the message isn't sent again`() =
        phone { phone ->
            phone.server.faults += Fault.After
            phone.type("hello")
            // Most of the time it arrived, so it still looks as on its way.
            assertEquals(listOf("hello…"), phone.bubbles)
            assertEquals(emptyList(), phone.card)
            phone.wait(3.seconds)
            assertEquals(listOf("post hello", "read 0"), phone.server.asked)
            assertEquals(listOf("hello"), phone.bubbles)
            assertEquals(1, phone.server.items.size)
        }

    @Test
    fun `a message that never arrived says so, and goes again only when the person wants that`() =
        phone { phone ->
            phone.server.faults += lost
            val id = phone.type("hello")
            phone.type("later")
            phone.wait(10.minutes)
            assertEquals(listOf("hello: NotReceived", "later: Agent"), phone.card)
            assertEquals(listOf("read 0"), phone.server.asked)
            phone.start()
            phone.wait(10.minutes)
            assertEquals(listOf("read 0"), phone.server.asked)

            phone.tap { retry(id) }
            assertEquals(listOf(id), phone.server.items.map { it.id })
        }

    @Test
    fun `a message whose answer was lost waits for a check that says something`() =
        phone { phone ->
            phone.server.faults += listOf(Fault.After, lost, lost)
            phone.type("hello")
            phone.type("later")
            phone.wait(3.seconds)
            assertEquals(listOf("hello: Unsure", "later: Agent"), phone.card)
            phone.tap { check() }
            assertEquals(listOf("hello: Unsure", "later: Agent"), phone.card)
            assertEquals(listOf("post hello"), phone.server.asked)
            phone.tap { check() }
            assertEquals(listOf("later: Agent"), phone.card)
            assertEquals(listOf("hello"), phone.bubbles)
            assertEquals(listOf("hello"), phone.server.texts)
        }

    @Test
    fun `the check goes on by itself while nobody taps`() =
        phone { phone ->
            phone.server.faults += listOf(Fault.After, lost, lost, lost)
            phone.type("hello")
            phone.wait(3.seconds)
            assertEquals(listOf("hello: Unsure"), phone.card)
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.card)
            assertEquals(listOf("hello"), phone.server.texts)
        }

    @Test
    fun `a check reads every page, but only what came after the message was sent`() =
        phone { phone ->
            repeat(150) { phone.server.others("old $it").state = PromptState.Completed }
            phone.type("first")
            phone.begin("first")
            phone.end("first")
            phone.server.asked.clear()
            phone.server.faults += Fault.After
            phone.type("second")
            phone.wait(3.seconds)
            assertEquals(listOf("post second", "read 150"), phone.server.asked.take(2))

            repeat(120) { phone.server.others("new $it") }
            phone.begin("second")
            phone.end("second")
            phone.server.faults += lost
            phone.type("third")
            phone.live(LiveState.Idle)
            phone.wait(5.seconds)
            assertEquals(listOf("third: NotReceived"), phone.card)
        }

    @Test
    fun `an unreadable answer and one about another message prove nothing`() =
        phone { phone ->
            phone.server.faults += Fault.Answer(200)
            phone.type("hello")
            phone.wait(3.seconds)
            assertEquals(listOf("hello: NotReceived"), phone.card)
        }

    @Test
    fun `a deletion refusal holds the whole queue for recovery even after restart`() =
        phone { phone ->
            phone.server.faults += conflict("conversation_deleted")
            val first = phone.type("hello")
            phone.type("later")
            val deleted = listOf("hello: SessionDeleted", "later: SessionDeleted")
            assertEquals(deleted, phone.card)
            phone.start()
            phone.tap { retry(first) }
            phone.wait(10.minutes)
            assertEquals(deleted, phone.card)
            assertEquals(listOf("refused"), phone.server.asked)
        }

    @Test
    fun `a lost receipt is never rescued with an unsent sibling`() =
        phone { phone ->
            phone.server.faults += listOf(Fault.After, lost, lost)
            phone.type("hello")
            phone.type("later")
            phone.wait(3.seconds)
            phone.sender.deleted()
            phone.wait(1.seconds)
            assertEquals(listOf("hello: Unsure", "later: SessionDeleted"), phone.card)
            phone.isOnline.value = false
            phone.start()
            assertEquals(listOf("hello: Unsure", "later: SessionDeleted"), phone.card)
            assertEquals(listOf("hello"), phone.server.texts)
        }

    @Test
    fun `each refusal says what the person can do`() {
        val refusals =
            mapOf(
                Fault.Answer(400) to SendProblem.Refused,
                refusal(404, "not_found") to SendProblem.NoAccess,
                refusal(403, "member_access_revoked") to SendProblem.NoAccess,
                refusal(403, "organization_member_on_hold") to SendProblem.OnHold,
                refusal(403, "pro_required") to SendProblem.Refused,
                refusal(403, "something_new") to SendProblem.Refused,
                Fault.Answer(403, "<html>") to SendProblem.Refused,
                Fault.Answer(413, "Payload Too Large") to SendProblem.TooLarge,
                conflict("workspace_unavailable") to SendProblem.WorkspaceDidNotStart,
                conflict("agent_login_required", ""","agent":"claude","loginRequiredFrom":"self"""") to
                    SendProblem.AgentNotSetUp,
                conflict("agent_login_required", ""","agent":"claude","loginRequiredFrom":"creator"""") to
                    SendProblem.CreatorNotSetUp,
                conflict("workspace_creator_required") to SendProblem.CreatorMissing,
                conflict("chat_agent_mismatch") to SendProblem.OtherAgent,
                conflict("workspace_archived") to SendProblem.Archived,
                conflict("workspace_read_only") to SendProblem.NoAccess,
                conflict("something_new") to SendProblem.Refused,
            )
        for ((fault, problem) in refusals) {
            phone { phone ->
                phone.server.faults += fault
                val id = phone.type("hello")
                phone.type("later")
                phone.wait(10.minutes)
                assertEquals(listOf("hello: $problem", "later: Agent"), phone.card, "$problem")
                assertEquals(listOf("refused"), phone.server.asked)
                val reason =
                    phone.state.rows
                        .first()
                        .reason as WaitReason.Problem
                val isAboutAgent = problem == SendProblem.AgentNotSetUp || problem == SendProblem.CreatorNotSetUp
                assertEquals(AgentId.Claude.takeIf { isAboutAgent }, reason.agent)
                phone.start()
                assertEquals(listOf("hello: $problem", "later: Agent"), phone.card, "$problem")
                phone.tap { retry(id) }
                assertEquals("hello", phone.server.texts.first())
            }
        }
    }

    /** The first of these reads that is refused already says so. Trying again would only be refused again. */
    @Test
    fun `a workspace that is gone says so at whichever request it shows`() {
        for (status in listOf(403, 404)) {
            for (answered in 0..3) {
                phone { phone ->
                    phone.server.stopCount = "0.0"
                    phone.stillOpen = { true }
                    phone.start()
                    var requests = 0
                    phone.server.way = { request, reply ->
                        if (requests++ >= answered) phone.server.faults += gone(status)
                        reply(request)
                    }
                    phone.type("hello")
                    phone.wait(10.minutes)
                    if (phone.server.texts.isEmpty()) {
                        assertEquals(listOf("hello: NoAccess"), phone.card, "$status after $answered")
                        assertEquals(answered + 1, requests, "$status after $answered")
                    }
                }
            }
        }
    }

    @Test
    fun `a check that is refused says so, and finds out once the access is back`() {
        for (status in listOf(403, 404)) {
            phone { phone ->
                phone.server.faults += Fault.After
                var isGone = true
                phone.server.way = { request, reply ->
                    if (isGone && phone.server.texts.isNotEmpty()) phone.server.faults += gone(status)
                    reply(request)
                }
                phone.type("hello")
                phone.wait(10.minutes)
                assertEquals(listOf("hello: NoAccess"), phone.card)
                isGone = false
                phone.wait(2.minutes)
                assertEquals(emptyList(), phone.card)
                assertEquals(listOf("hello"), phone.server.texts)
            }
        }
    }

    /** Only what is about access says so. Who is on hold, or needs Pro, would else turn to the wrong person. */
    @Test
    fun `waking, and looking before it, tell the refusals of the server apart`() {
        val refusals =
            listOf(
                refusal(404, "not_found") to List(2) { SendProblem.NoAccess },
                refusal(403, "member_access_revoked") to List(2) { SendProblem.NoAccess },
                refusal(403, "organization_member_on_hold") to List(2) { SendProblem.OnHold },
                refusal(403, "pro_required") to listOf(SendProblem.WorkspaceDidNotStart, SendProblem.Refused),
            )
        for ((fault, problems) in refusals) {
            val (waking, looking) = problems
            phone { phone ->
                phone.become(WorkspaceState.Stopped)
                phone.server.faults += fault
                // Only for files does the phone wake a workspace itself.
                phone.tap { send(MessageContent("hello", waitsForFiles = true), OPTIONS) }
                phone.wait(1.minutes)
                assertEquals(listOf("refused"), phone.server.asked, fault.body)
                assertEquals(listOf("hello: $waking"), phone.card, fault.body)
            }
            // The workspace is read first, then the count of its Stops.
            for (before in 0..1) {
                phone { phone ->
                    phone.stillOpen = { true }
                    phone.start()
                    val methods = mutableListOf<String>()
                    phone.server.way = { request, reply ->
                        if (methods.size == before) phone.server.faults += fault
                        methods += request.method
                        reply(request)
                    }
                    phone.type("hello")
                    phone.wait(1.minutes)
                    assertEquals(listOf("hello: $looking"), phone.card, fault.body)
                    assertEquals(List(before + 1) { "GET" }, methods, fault.body)
                }
            }
        }
    }

    @Test
    fun `a message whose workspace may not be started again doesn't wait for it`() {
        for (fault in listOf(refusal(403, "pro_required"), refusal(409, "conflict"), Fault.Before(IOException()))) {
            phone { phone ->
                phone.become(WorkspaceState.Stopped)
                val id = phone.type("hello")
                phone.live(LiveState.Queued)
                phone.become(WorkspaceState.Failed)
                assertEquals(listOf("hello: WorkspaceDidNotStart"), phone.card)
                phone.server.faults += fault
                phone.tap { retry(id) }
                assertEquals(listOf("hello: WorkspaceDidNotStart"), phone.card, "$fault")
                phone.tap { retry(id) }
                assertEquals(listOf("hello: Workspace"), phone.card, "$fault")
                phone.become(WorkspaceState.Running)
                assertEquals(listOf("hello"), phone.bubbles)
            }
        }
    }

    @Test
    fun `a check that is refused for another reason than access stays a check`() =
        phone { phone ->
            phone.server.faults += Fault.After
            phone.server.way = { request, reply ->
                if (phone.server.texts.isNotEmpty()) phone.server.faults += refusal(403, "pro_required")
                reply(request)
            }
            phone.type("hello")
            phone.wait(10.minutes)
            assertEquals(listOf("hello: Unsure"), phone.card)
        }

    private fun refusal(
        status: Int,
        code: String,
    ) = Fault.Answer(status, """{"error":{"code":"$code","message":"no"}}""")

    /** What the server says when a workspace is gone, or this person was removed. */
    private fun gone(status: Int) = refusal(status, if (status == 404) "not_found" else "member_access_revoked")

    private fun conflict(
        code: String,
        more: String = "",
    ) = Fault.Answer(409, """{"error":{"code":"$code","message":"no"$more}}""")

    @Test
    fun `what passes by itself waits and goes on by itself`() {
        val passing =
            mapOf(
                Fault.Answer(503, """{"error":"maintenance"}""", mapOf("retry-after" to "30")) to "Update",
                Fault.Answer(429, "{}", mapOf("retry-after" to "30")) to null,
                conflict("actor_busy") to null,
                Fault.Answer(503, """{"error":{"code":"agent_credentials_unavailable"}}""") to null,
                Fault.Answer(401, """{"error":{"code":"unauthorized"}}""") to "Connection",
            )
        for ((fault, reason) in passing) {
            phone { phone ->
                phone.server.faults += fault
                phone.type("hello")
                assertEquals(listOfNotNull(reason?.let { "hello: $it" }), phone.card)
                assertEquals(reason == "Update", phone.state.isUpdating)
                assertEquals(emptyList(), phone.server.items)
                phone.wait(30.seconds)
                assertEquals(listOf("hello"), phone.server.texts)
                assertFalse(phone.state.isUpdating)
            }
        }
    }

    @Test
    fun `an answer that only a proxy gives proves nothing`() {
        for (status in listOf(408, 500, 502, 503, 504)) {
            phone { phone ->
                phone.server.faults += Fault.Answer(status, "<html>")
                phone.type("hello")
                phone.wait(3.seconds)
                assertEquals(listOf("hello: NotReceived"), phone.card, "$status")
                assertEquals(listOf("refused", "read 0"), phone.server.asked)
            }
        }
    }

    @Test
    fun `closing the app at any moment neither loses the message nor sends it twice`() {
        for (moment in listOf("before", "after", "lost")) {
            phone { phone ->
                val hold = CompletableDeferred<Unit>()
                if (moment == "before") phone.server.holdBefore = hold
                if (moment == "after") phone.server.holdAfter = hold
                if (moment == "lost") phone.server.faults += Fault.After
                phone.type("hello")
                phone.type("later")
                phone.server.holdBefore = null
                phone.server.holdAfter = null
                phone.start()
                // The request can still be on its way.
                assertEquals(listOf("hello…"), phone.bubbles, moment)
                assertFalse("read 0" in phone.server.asked, moment)
                phone.wait(3.seconds)
                assertTrue("read 0" in phone.server.asked, moment)
                val isThere = phone.server.items.any()
                assertEquals(moment != "before", isThere)
                val expected = listOfNotNull("hello: NotReceived".takeUnless { isThere }, "later: Agent")
                assertEquals(expected, phone.card, moment)
                assertEquals(listOfNotNull("hello".takeIf { isThere }), phone.bubbles)
                assertEquals(if (isThere) 1 else 0, phone.server.items.size)
            }
        }
    }

    @Test
    fun `an unreadable disk is never taken for an empty one`() =
        phone { phone ->
            phone.isOnline.value = false
            phone.type("hello")
            phone.saved.isUnreadable = true
            phone.start()
            assertFalse(phone.state.isReady)
            assertNull(phone.tap { send(MessageContent("new"), OPTIONS) })
            phone.saved.isUnreadable = false
            phone.wait(2.seconds)
            assertEquals(listOf("hello: Connection", "new: Connection"), phone.card)
        }

    @Test
    fun `nothing leaves while sending is switched off`() =
        phone(sends = false) { phone ->
            phone.type("hello")
            phone.tap { stop() }
            phone.wait(10.minutes)
            assertEquals(emptyList(), phone.server.asked)
            assertFalse(phone.state.canStop)
            assertEquals(1, phone.saved.saved.size)
        }

    @Test
    fun `a session that just opened waits a moment to hear whether its agent works`() =
        phone { phone ->
            phone.live(null)
            phone.start()
            phone.type("hello")
            assertEquals(emptyList(), phone.server.asked)
            phone.live(LiveState.Working)
            assertEquals(listOf("hello: Agent"), phone.card)
            phone.live(LiveState.Idle)
            assertEquals(listOf("hello"), phone.server.texts)

            phone.begin("hello")
            phone.end("hello")
            phone.live(null)
            phone.start()
            phone.type("again")
            phone.wait(5.seconds)
            assertEquals(listOf("hello", "again"), phone.server.texts)
        }

    @Test
    fun `an archived workspace isn't woken by what still waits`() =
        phone { phone ->
            phone.isOnline.value = false
            phone.type("hello")
            phone.workspace.value = phone.workspace.value?.copy(archivedAt = "2026-01-02T00:00:00.000Z")
            phone.isOnline.value = true
            phone.wait(10.minutes)
            assertEquals(emptyList(), phone.server.asked)
            phone.workspace.value = phone.workspace.value?.copy(archivedAt = null)
            phone.wait(1.seconds)
            assertEquals(emptyList(), phone.server.asked)
            phone.tap { resume() }
            assertEquals(listOf("hello"), phone.server.texts)
        }

    @Test
    fun `a message wakes its workspace and stands in the card until an agent has it`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.server.holdBefore = CompletableDeferred()
            phone.type("hello")
            assertEquals(listOf("hello: Workspace"), phone.card)
            phone.server.holdBefore?.complete(Unit)
            phone.type("later")
            phone.live(LiveState.Queued)
            assertEquals(listOf("hello: Workspace", "later: Workspace"), phone.card)
            assertEquals(listOf(true, false), phone.state.rows.map { it.isOnServer })
            assertEquals(emptyList(), phone.bubbles)
            phone.become(WorkspaceState.Running)
            assertEquals(listOf("later: Agent"), phone.card)
            assertEquals(listOf("hello"), phone.bubbles)
            phone.begin("hello")
            assertEquals(emptyList(), phone.bubbles)
            phone.end("hello")
            assertEquals(listOf("hello", "later"), phone.server.texts)
        }

    @Test
    fun `a stale retry cannot start an archived workspace`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            val id = phone.type("hello")
            phone.live(LiveState.Queued)
            phone.become(WorkspaceState.Failed)
            assertEquals(listOf("hello: WorkspaceDidNotStart"), phone.card)
            phone.workspace.value = phone.workspace.value?.copy(archivedAt = "2026-01-02T00:00:00.000Z")
            phone.tap { retry(id) }
            assertEquals(listOf("post hello"), phone.server.asked)
            assertEquals(listOf("hello: Archived"), phone.card)
        }

    @Test
    fun `a workspace that fails while a message waits in it is started, and the message isn't sent again`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            val id = phone.type("hello")
            phone.live(LiveState.Queued)
            phone.become(WorkspaceState.Failed)
            assertEquals(listOf("hello: WorkspaceDidNotStart"), phone.card)
            phone.tap { retry(id) }
            assertEquals(listOf("post hello", "start"), phone.server.asked)
            assertEquals(listOf("hello: Workspace"), phone.card)

            phone.become(WorkspaceState.Failed)
            phone.workspace.value = phone.workspace.value?.copy(recoverable = true)
            phone.wait(1.seconds)
            phone.tap { retry(id) }
            assertEquals("recover", phone.server.asked.last())
            phone.become(WorkspaceState.Running)
            phone.begin("hello")
            phone.end("hello")
            assertEquals(listOf("hello"), phone.server.texts)
            assertEquals(emptyList(), phone.card)
        }

    @Test
    fun `a message that ended with the start of its workspace goes again under another name`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            val id = phone.type("hello")
            phone.live(LiveState.Queued)
            phone.server.failStart()
            phone.become(WorkspaceState.Failed)
            phone.live(LiveState.Failed)
            assertEquals(listOf("hello: WorkspaceDidNotStart"), phone.card)
            val again =
                phone.state.rows
                    .single()
                    .message.id
            assertNotEquals(id, again)
            phone.tap { retry(again) }
            assertEquals(listOf(id, again), phone.server.items.map { it.id })
            assertEquals(
                listOf("post hello", "start", "post hello"),
                phone.server.asked.filter { !it.startsWith("read") },
            )
        }

    @Test
    fun `a message to a broken workspace starts it first`() =
        phone { phone ->
            phone.become(WorkspaceState.Failed)
            val id = phone.type("hello")
            assertEquals(listOf("hello: WorkspaceDidNotStart"), phone.card)
            phone.server.faults += Fault.Answer(409, """{"error":{"code":"workspace_not_recoverable"}}""")
            phone.tap { retry(id) }
            assertEquals(listOf("hello: WorkspaceDidNotStart"), phone.card)
            phone.tap { retry(id) }
            assertEquals(listOf("start", "post hello"), phone.server.asked.takeLast(2))
            assertEquals(listOf(id), phone.server.items.map { it.id })
        }

    @Test
    fun `a workspace that stays asleep after a message is said to be so after a while`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.server.onWake = {}
            phone.type("hello")
            phone.live(LiveState.Queued)
            phone.wait(1.minutes)
            assertEquals(listOf("hello: Workspace"), phone.card)
            phone.wait(2.minutes)
            assertEquals(listOf("hello: WorkspaceDidNotStart"), phone.card)
        }

    @Test
    fun `an end that the live connection doesn't tell of is found all the same`() =
        phone { phone ->
            phone.type("hello")
            phone.type("later")
            phone.wait(2.seconds)
            phone.server.end("hello")
            phone.wait(1.minutes)
            assertEquals(listOf("hello", "later"), phone.server.texts)
        }

    @Test
    fun `a message that no agent ever got comes back, and one that the session has doesn't`() =
        phone { phone ->
            phone.type("hello")
            phone.server.end("hello", PromptState.Failed)
            phone.isChatReadable = false
            phone.wait(3.seconds)
            assertEquals(emptyList(), phone.card)
            phone.isChatReadable = true
            phone.wait(10.seconds)
            assertEquals(listOf("hello: NotDelivered"), phone.card)

            phone.type("two")
            phone.tap {
                delete(
                    phone.state.rows
                        .first()
                        .message.id,
                )
            }
            phone.begin("two")
            phone.end("two", PromptState.Failed)
            assertEquals(emptyList(), phone.card)
            phone.type("three")
            phone.chat += phone.server["three"].id
            phone.end("three", PromptState.Interrupted)
            phone.wait(3.seconds)
            assertEquals(emptyList(), phone.card)
        }

    @Test
    fun `files are brought into the workspace before their message goes`() =
        phone { phone ->
            phone.become(WorkspaceState.Stopped)
            val asked = mutableListOf<String>()
            var hold = CompletableDeferred<Unit>()
            phone.files =
                MessageFiles { _, content ->
                    asked += content.text
                    hold.await()
                    MessageContent(
                        content.text,
                        listOf(PromptPart.Text(content.text), PromptPart.Link("file:///a", "a")),
                    )
                }
            val message = MessageContent("look", draft = "{}", waitsForFiles = true)
            phone.tap { send(message, OPTIONS) }
            assertEquals(listOf("start"), phone.server.asked)
            assertEquals(listOf("look: Workspace"), phone.card)
            assertEquals(emptyList(), asked)
            phone.become(WorkspaceState.Running)
            assertEquals(listOf("look"), asked)
            assertEquals(listOf("look…"), phone.bubbles)

            // Changed while its files are on their way, it starts over.
            val id =
                phone.state.outgoing
                    .single()
                    .id
            assertEquals("{}", phone.tap { edit(id) }?.content?.draft)
            hold = CompletableDeferred()
            phone.tap { saveEdit(message.copy(text = "look here"), OPTIONS) }
            phone.wait(3.seconds)
            assertEquals(listOf("look", "look here"), asked)
            assertEquals(emptyList(), phone.server.items)
            hold.complete(Unit)
            phone.wait(3.seconds)
            assertEquals(listOf("look here"), phone.server.texts)
            assertTrue("resource_link" in phone.server["look here"].body)
        }
}
