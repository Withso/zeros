package build.zeros.core.asks

import build.zeros.core.asks.AskPhone.Companion.MOMENT
import build.zeros.core.asks.FakeLink.Fault
import build.zeros.core.link.LinkState
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

private const val QUESTION = "question:7a11"
private const val COMMAND = "permission:2b7e"
private const val CHANGES = "permission:c1"
private const val APPROVED = """"status":"completed","rawOutput":{"message":"Approved"}"""

/** What waits on the link, and that each answer counts once and for the right ask. */
class AskSessionTest {
    private val question = Frames.question(RealRequests.codexQuestions, "codex")
    private val command = Frames.permission(RealRequests.codexCommand)
    private val changes = Frames.permission(RealRequests.codexChanges, id = "c1")

    private val answer = Answer.Picks(mapOf("env" to Pick(setOf("Staging")), "token" to Pick(words = "sk-1")))
    private val other = Answer.Picks(mapOf("env" to Pick(setOf("Production")), "token" to Pick(words = "sk-1")))

    /** On a phone that opened the session while [frames] waited. */
    private suspend fun TestScope.phone(vararg frames: JsonObject): AskPhone {
        val phone = AskPhone(this)
        for (frame in frames) phone.link.asks(frame, isHeard = false)
        phone.link.opens()
        phone.pass()
        return phone
    }

    private fun WaitingAsk.choice(optionId: String): Answer {
        val approval = assertIs<Approval>(ask)
        return Answer.Choose((approval.choices + approval.deny).single { it.optionId == optionId })
    }

    private fun JsonObject.ours() = JsonObject(this + json("""{"actingUserId":"me"}"""))

    @Test
    fun aRuleCannotCrossAConnectionWithoutNewEvidence() =
        runTest {
            val request = Frames.claude("Bash", """{"command":"pnpm test"}""").ours()
            val phone = phone(request)
            val grant = phone.front.choice("allow_always")
            phone.link.breaks()
            phone.answer(grant)
            phone.link.asks(Frames.claude("Bash", """{"command":"pnpm test"}"""), isHeard = false)
            phone.link.opens()
            phone.pass()
            assertTrue(phone.link.sent.isEmpty())
            phone.answer(grant)
            phone.pass()
            assertTrue(phone.link.sent.isEmpty())
        }

    @Test
    fun aPendingDenialBeatsAChatRuleOnTheNextVisit() =
        runTest {
            val request = Frames.claude("Bash", """{"command":"pnpm test"}""").ours()
            val phone = phone(request)
            val key = assertIs<Approval>(phone.front.ask).chatCommand!!
            phone.link.fault = Fault.Lost
            phone.answer(phone.front.choice("reject_once"))
            phone.pass(1.minutes)
            val next = AskPhone(this, commands = mutableSetOf(key))
            next.session.takeOver(phone.session.leave(emptySet()))
            next.link.asks(request, isHeard = false)
            next.link.opens()
            next.pass()
            assertTrue(next.link.sent.isEmpty())
            assertIs<Delivery.NotDelivered>(next.front.delivery)
            next.retry()
            next.pass()
            assertTrue(
                "reject_once" in
                    next.link.sent
                        .single()
                        .response(),
            )
        }

    @Test
    fun anOwnershipChangeBeforeReceiptPreventsRemembering() =
        runTest {
            val commands = mutableSetOf<String>()
            val phone = AskPhone(this, commands = commands)
            val request = Frames.claude("Bash", """{"command":"pnpm test"}""").ours()
            phone.link.asks(request, isHeard = false)
            phone.link.opens()
            phone.pass()
            phone.answer(phone.front.choice("allow_always"))
            phone.link.tell(
                json(
                    """
                {"type":"AGENT_SESSION_UPDATE","chatId":"$CHAT","executionId":"exec-1",
                "notification":{"sessionId":"exec-1","update":{"sessionUpdate":"turn_state",
                "state":"running","actingUserId":"other","turnId":"other","startedAt":1}}}
            """,
                ),
            )
            phone.pass()
            assertTrue(phone.waiting.isEmpty())
            assertTrue(commands.isEmpty())
        }

    private fun JsonObject.response() = getValue("response").toString()

    @Test
    fun `approval remembers only the offered command within this chat`() =
        runTest {
            val input = """{"command":"pnpm test","cwd":"app"}"""
            val first = Frames.claude("Bash", input).ours()
            val phone = phone(first)
            phone.answer(phone.front.choice("allow_always"))
            phone.pass()
            val next = Frames.claude("Bash", input, id = "next")
            phone.link.asks(next)
            phone.pass()
            assertEquals(1, phone.link.sent.size)
            assertTrue(phone.waiting.isNotEmpty())
            phone.link.asks(JsonObject(next + json("""{"actingUserId":"me"}""")))
            phone.pass()
            assertEquals(2, phone.link.sent.size)
            assertTrue(phone.waiting.isEmpty())
            phone.link.asks(Frames.claude("Bash", input.replace("app", "elsewhere"), id = "different"))
            phone.pass()
            assertEquals(listOf("permission:different"), phone.ids)
            assertEquals(listOf("permission:next"), phone(next).ids)
        }

    @Test
    fun `it shows what the link brings, and asks for nothing itself`() =
        runTest {
            val phone = phone(question, command)
            assertEquals(emptyList(), phone.link.sent)
            assertEquals(listOf(QUESTION, COMMAND), phone.ids)
            assertTrue(phone.waiting.all { it.delivery == Delivery.Waiting })
            assertEquals(NOW.plusMillis(100), phone.front.shownAt)
            assertNull(phone.waiting.last().shownAt, "only the one in front is on the screen")
        }

    @Test
    fun `an ask that comes twice is shown once and keeps its time`() =
        runTest {
            val phone = phone(question)
            val before = phone.front
            phone.link.asks(question)
            phone.link.asks(JsonObject(question + json("""{"timestamp":${SENT + 5_000}}""")))
            phone.pass(1.seconds)
            assertEquals(listOf(before), phone.waiting)
        }

    @Test
    fun `an answer goes out once and takes the card away when it counts`() =
        runTest {
            val phone = phone(question)
            phone.answer(answer)
            assertEquals(Delivery.Answering(answer), phone.front.delivery)
            phone.answer(answer)
            phone.answer(other)
            phone.answer(Answer.Dismiss)
            phone.retry()
            phone.pass(1.seconds)
            val sent = phone.link.sent.single()
            assertEquals("AGENT_QUESTION_RESPONSE", sent.text("type"))
            val expected =
                """{"chatId":"chat-1","executionId":"exec-1","questionId":"7a11","nativeRequestId":"i9","response":{
                "outcome":{"outcome":"answered","answers":[{"questionId":"env","selectedOptionIds":["Staging"]},
                {"questionId":"token","selectedOptionIds":[],"freeText":"sk-1"}]}}}"""
            assertEquals(json(expected).toString(), JsonObject(sent - "type").toString())
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice)
            assertEquals(emptyList(), phone.followUps)
        }

    @Test
    fun `an approval goes out with the choice as the server named it`() =
        runTest {
            val phone = phone(command)
            phone.answer(phone.front.choice("acceptWithExecpolicyAmendment:1"))
            phone.pass(1.seconds)
            val expected =
                """{"chatId":"chat-1","executionId":"exec-1","permissionId":"2b7e","response":{"outcome":{
                "outcome":"selected","optionId":"acceptWithExecpolicyAmendment:1"}},
                "type":"AGENT_PERMISSION_RESPONSE"}"""
            assertEquals(json(expected), phone.link.sent.single())
            assertEquals(emptyList(), phone.waiting)
        }

    @Test
    fun `the next ask gets its own time, and a late tap doesn't answer it`() =
        runTest {
            val phone = phone(command, changes)
            val tapped = phone.front
            phone.answer(tapped.choice("accept"))
            phone.pass(MOMENT)
            assertEquals(listOf(CHANGES), phone.ids)
            assertEquals(phone.now.minusMillis(10), phone.front.shownAt)
            phone.answer(tapped.choice("accept"), tapped.ask.id)
            phone.pass(1.seconds)
            assertEquals(listOf(CHANGES), phone.ids)
            assertEquals(1, phone.link.sent.size)
        }

    @Test
    fun `an answer that the ask doesn't take goes nowhere`() =
        runTest {
            val phone = phone(command, question)
            phone.answer(answer)
            phone.answer(Answer.Dismiss)
            phone.answer(Answer.Approve())
            phone.answer(answer.copy(picks = answer.picks - "env"), QUESTION)
            phone.answer(Answer.Decline, "question:gone")
            assertTrue(phone.waiting.all { it.delivery == Delivery.Waiting })
            assertEquals(emptyList(), phone.link.sent)
        }

    @Test
    fun `one that found no link can be sent again as it was`() =
        runTest {
            val phone = phone(question)
            phone.link.breaks()
            phone.answer(answer)
            phone.pass(9.seconds)
            assertEquals(Delivery.Answering(answer), phone.front.delivery)
            phone.pass(1.seconds)
            assertEquals(Delivery.NotDelivered(answer), phone.front.delivery)
            assertEquals(emptyList(), phone.link.sent)
            phone.retry()
            phone.retry()
            assertEquals(Delivery.Answering(answer), phone.front.delivery)
            phone.link.opens()
            phone.pass(1.seconds)
            assertEquals(1, phone.link.sent.size)
            assertEquals(1, phone.link.taken.size)
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice)
        }

    @Test
    fun `a retry says the same, letter by letter`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.Lost
            phone.answer(answer)
            phone.pass(11.seconds)
            phone.retry()
            phone.pass(1.seconds)
            val (first, second) = phone.link.sent
            assertEquals(first.toString(), second.toString())
            assertEquals(emptyList(), phone.waiting)
        }

    @Test
    fun `one that found no link can be changed, and goes out once the ask came again`() =
        runTest {
            val phone = phone(question)
            phone.link.breaks()
            phone.answer(answer)
            phone.pass(11.seconds)
            phone.answer(other)
            phone.pass(1.seconds)
            assertEquals(Delivery.Answering(other), phone.front.delivery)
            phone.link.opens()
            phone.pass(1.seconds)
            assertTrue("Production" in phone.link.taken.single())
            assertEquals(1, phone.link.sent.size)
            assertEquals(emptyList(), phone.waiting)
        }

    @Test
    fun `an answer that got lost stays with its card`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.Lost
            phone.answer(answer)
            phone.pass(9.seconds)
            assertEquals(Delivery.Answering(answer), phone.front.delivery)
            phone.pass(2.seconds)
            assertEquals(Delivery.NotDelivered(answer), phone.front.delivery)
            phone.retry()
            phone.pass(1.seconds)
            assertEquals(1, phone.link.taken.size)
            assertEquals(emptyList(), phone.waiting)
        }

    @Test
    fun aRefusedConnectionReturnsTheUnconfirmedNoteWithoutANotice() =
        runTest {
            val phone = phone(Frames.plan())
            phone.link.fault = Fault.Lost
            phone.answer(Answer.Approve("Only on the phone"))
            phone.link.state.value = LinkState.Refused
            phone.pass()
            assertEquals(listOf("Only on the phone"), phone.returned)
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice)
        }

    @Test
    fun anApprovalWithoutAReplyIdDoesNotSendAnUnconfirmedNote() =
        runTest {
            val phone = phone(Frames.plan())
            phone.link.fault = Fault.Lost
            phone.answer(Answer.Approve("Only on the phone"))
            phone.link.ends("2b7e", APPROVED)
            phone.pass(12.seconds)
            assertEquals(listOf("Only on the phone"), phone.returned)
            assertEquals(emptyList(), phone.followUps)
        }

    @Test
    fun aDecisionInHistoryWithoutAReplyIdDoesNotConsumeOurWords() =
        runTest {
            val phone = phone(Frames.plan().ours())
            phone.session.restrict { actor, _ -> actor == "me" }
            phone.link.fault = Fault.Lost
            phone.answer(Answer.Reject("Only on the phone"))
            phone.link.breaks()
            phone.link.ends("2b7e", isHeard = false)
            phone.writes("tool-plan-2b7e", """{"toolCallId":"plan-2b7e",$APPROVED}""")
            phone.link.opens()
            phone.pass()
            assertEquals(1, phone.link.sent.size)
            assertEquals(listOf("Only on the phone"), phone.returned)
            assertEquals(emptyList(), phone.followUps)
        }

    @Test
    fun `the card goes when the ask is over, even if the receipt is lost`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.Unconfirmed
            phone.answer(answer)
            phone.pass(MOMENT)
            assertEquals(emptyList(), phone.waiting)
            phone.pass(1.minutes)
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice, "that was the answer from here")
            assertEquals(1, phone.link.sent.size)
        }

    @Test
    fun `the same answer again counts once, also when nobody heard of the first`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.CutOff
            phone.answer(answer)
            phone.pass(11.seconds)
            assertEquals(Delivery.NotDelivered(answer), phone.front.delivery)
            phone.retry()
            phone.pass(1.seconds)
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice)
            assertEquals(1, phone.link.taken.size)
        }

    @Test
    fun `another answer is held back when the first may have counted`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.CutOff
            phone.answer(answer)
            phone.pass(11.seconds)
            phone.link.breaks()
            phone.answer(other)
            assertEquals(Delivery.Answering(other), phone.front.delivery)
            phone.link.opens()
            phone.pass()
            assertEquals(1, phone.link.sent.size, "the ask doesn't wait any more, so the other never goes out")
            assertEquals(emptyList(), phone.waiting)
            // The person has to know that it wasn't the last answer that counted.
            assertEquals(QUESTION to AskNotice.Kind.TooLate, phone.notice?.let { it.askId to it.kind })
            phone.pass(1.minutes)
            assertEquals(1, phone.link.sent.size)
        }

    @Test
    fun `another answer goes out once the ask is known to wait still`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.Lost
            phone.answer(answer)
            phone.pass(11.seconds)
            phone.answer(other)
            phone.pass(1.seconds)
            assertEquals(1, phone.link.sent.size)
            // Someone on this phone loads the session again.
            phone.link.loads()
            phone.pass(1.seconds)
            assertEquals(
                listOf(
                    phone.link.sent
                        .last()
                        .response(),
                ),
                phone.link.taken,
            )
            assertTrue("Production" in phone.link.taken.single())
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice)
        }

    @Test
    fun `another answer that is held back when the ask ends`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.Lost
            phone.answer(answer)
            phone.pass(11.seconds)
            phone.answer(other)
            phone.link.ends("7a11")
            phone.pass(MOMENT)
            assertEquals(emptyList(), phone.waiting)
            assertEquals(AskNotice.Kind.AnsweredElsewhere, phone.notice?.kind)
            phone.pass(1.minutes)
            assertEquals(1, phone.link.sent.size)
            assertEquals(1, phone.notice?.id)
        }

    @Test
    fun `an ask that comes again while its answer is on the way proves nothing`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.CutOff
            phone.answer(answer)
            phone.link.tell(question)
            phone.pass(11.seconds)
            phone.answer(other)
            phone.pass(1.seconds)
            assertEquals(1, phone.link.sent.size)
            assertEquals(Delivery.Answering(other), phone.front.delivery)
        }

    @Test
    fun `without a connection another answer waits for one, but not forever`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.CutOff
            phone.answer(answer)
            phone.pass(11.seconds)
            phone.link.breaks()
            phone.answer(other)
            phone.pass(1.minutes)
            assertEquals(Delivery.NotDelivered(other), phone.front.delivery)
            phone.retry()
            phone.pass(1.minutes)
            assertEquals(Delivery.NotDelivered(other), phone.front.delivery)
            assertEquals(1, phone.link.sent.size, "it would be a second answer")
        }

    @Test
    fun `a socket that breaks under an answer that arrived`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.CutOff
            phone.answer(answer)
            phone.pass(MOMENT)
            phone.reconnects()
            assertEquals(Delivery.NotDelivered(answer), phone.front.delivery)
            phone.pass()
            // It didn't come again, so the same answer asked whether it counted.
            assertEquals(2, phone.link.sent.size)
            assertEquals(1, phone.link.taken.size)
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice)
        }

    @Test
    fun `a socket that breaks before an answer arrived`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.Lost
            phone.answer(answer)
            phone.pass(MOMENT)
            phone.reconnects()
            phone.pass()
            assertEquals(Delivery.NotDelivered(answer), phone.front.delivery, "the person sends it, nobody else")
            assertEquals(1, phone.link.sent.size)
            // The ask came again, so what went out before is known to be lost.
            phone.answer(other)
            phone.pass(1.seconds)
            assertTrue("Production" in phone.link.taken.single())
        }

    @Test
    fun `an answer on its way isn't sent twice when the ask doesn't come again`() =
        runTest {
            val phone = phone(question)
            phone.link.way = 500
            phone.reconnects()
            phone.link.way = 50
            phone.link.fault = Fault.CutOff
            // The workspace has the answer before it says what waits, so the question isn't among that.
            phone.answer(answer)
            phone.pass(9.seconds)
            assertEquals(Delivery.Answering(answer), phone.front.delivery)
            assertEquals(1, phone.link.sent.size)
        }

    @Test
    fun `an ask that ended while the phone was away with an answer on its way`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.Lost
            phone.answer(answer)
            phone.pass(MOMENT)
            phone.link.restarts()
            phone.reconnects()
            phone.pass()
            assertEquals(emptyList(), phone.waiting)
            assertEquals(AskNotice.Kind.TooLate, phone.notice?.kind)
            assertEquals(emptyList(), phone.link.taken)
        }

    @Test
    fun `an answer the server doesn't take can be changed`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.Invalid
            phone.answer(answer)
            phone.pass(1.seconds)
            assertEquals(Delivery.NotDelivered(answer), phone.front.delivery)
            phone.answer(other)
            phone.pass(1.seconds)
            assertEquals(1, phone.link.taken.size)
            assertEquals(emptyList(), phone.waiting)
        }

    @Test
    fun `an ask of a colleague's turn stays, without an answer from here`() =
        runTest {
            val phone = phone(question)
            phone.link.isForSomeoneElse = true
            phone.answer(answer)
            phone.pass(6.seconds)
            assertEquals(Delivery.NotDelivered(answer), phone.front.delivery)
            assertNull(phone.notice)
            assertEquals(emptyList(), phone.link.taken)
        }

    @Test
    fun `an answer to an ask that ended while the phone was away says so at once`() =
        runTest {
            val phone = phone(question)
            phone.link.breaks()
            phone.link.ends("7a11", isHeard = false)
            phone.answer(answer)
            phone.link.opens()
            phone.pass(1.seconds)
            assertEquals(emptyList(), phone.waiting)
            assertEquals(AskNotice(1, QUESTION, AskNotice.Kind.TooLate, Ending.Unknown), phone.notice)
        }

    @Test
    fun `words that came too late are the person's again, but no secret`() =
        runTest {
            val phone = phone(Frames.aside())
            val words = Answer.Picks(mapOf("q0" to Pick(words = "Only on the phone")))
            phone.link.breaks()
            phone.link.ends("a51d", isHeard = false)
            phone.answer(words)
            assertEquals(emptyList(), phone.returned, "it can still count")
            phone.link.opens()
            phone.pass()
            assertEquals(listOf("Only on the phone"), phone.returned)

            // The card was gone before the tap came.
            val late = Answer.Picks(mapOf("q0" to Pick(words = "Everywhere")))
            phone.answer(late, "question:a51d")
            phone.answer(words, "question:a51d")
            assertEquals(listOf("Only on the phone", "Everywhere"), phone.returned)

            val secret = phone(question)
            secret.link.breaks()
            secret.link.ends("7a11", isHeard = false)
            secret.answer(answer)
            secret.link.opens()
            secret.pass()
            assertEquals(emptyList(), secret.waiting)
            assertEquals(emptyList(), secret.returned)
        }

    @Test
    fun `words that counted don't come back`() =
        runTest {
            val phone = phone(Frames.aside())
            val words = Answer.Picks(mapOf("q0" to Pick(words = "Only on the phone")))
            phone.answer(words)
            phone.answer(words, "question:a51d")
            phone.pass()
            phone.answer(words, "question:a51d")
            phone.pass()
            assertEquals(1, phone.link.taken.size)
            assertEquals(emptyList(), phone.returned)
        }

    @Test
    fun `someone else answers first while an answer is on its way`() =
        runTest {
            val phone = phone(command)
            phone.answer(phone.front.choice("accept"))
            phone.link.ends("2b7e", APPROVED)
            phone.pass(MOMENT)
            assertEquals(emptyList(), phone.waiting, "it is over whatever the receipt says")
            phone.pass(1.seconds)
            assertEquals(AskNotice(1, COMMAND, AskNotice.Kind.AnsweredElsewhere, Ending.Answered), phone.notice)
            assertEquals(1, phone.link.sent.size)
        }

    @Test
    fun `an answer from another device is said once`() =
        runTest {
            val phone = phone(question, command)
            phone.link.ends("7a11")
            phone.pass(MOMENT)
            val notice = assertNotNull(phone.notice)
            assertEquals(QUESTION to AskNotice.Kind.AnsweredElsewhere, notice.askId to notice.kind)
            assertEquals(listOf(COMMAND), phone.ids)
            phone.dismiss(notice.id + 1)
            assertEquals(notice, phone.notice)
            phone.dismiss(notice.id)
            assertNull(phone.notice)

            phone.link.ends("2b7e", APPROVED)
            phone.pass(MOMENT)
            assertEquals(AskNotice.Kind.AnsweredElsewhere, phone.notice?.kind)
            assertFalse(phone.notice?.id == notice.id)
        }

    @Test
    fun `why it is over comes from its step`() =
        runTest {
            val reasons =
                mapOf(
                    "dismissed after 15 minutes without an answer" to Ending.NoTime,
                    "dismissed when the turn stopped" to Ending.TurnStopped,
                    "dismissed when the workspace stopped" to Ending.WorkspaceStopped,
                    "dismissed because of the moon" to Ending.Unknown,
                )
            for ((reason, ending) in reasons) {
                val phone = phone(command)
                phone.link.ends("2b7e", """"status":"failed","rawOutput":{"zerosInputDismissal":"$reason"}""")
                phone.pass(MOMENT)
                assertEquals(AskNotice(1, COMMAND, AskNotice.Kind.TooLate, ending), phone.notice)

                phone.link.asks(question)
                val stamp = """{"outcome":"skipped","summary":"$reason","answers":[]}"""
                phone.link.ends("7a11", """"rawOutput":{"zerosQuestion":$stamp}""", outcome = "dismissed")
                phone.pass(MOMENT)
                assertEquals(AskNotice(2, QUESTION, AskNotice.Kind.TooLate, ending), phone.notice)
            }
        }

    @Test
    fun `a question that someone else waved away was answered elsewhere`() =
        runTest {
            val phone = phone(question)
            val stamp = """{"outcome":"skipped","summary":"Skipped","answers":[]}"""
            phone.link.ends("7a11", """"rawOutput":{"zerosQuestion":$stamp}""", outcome = "dismissed")
            phone.pass(MOMENT)
            assertEquals(Ending.Answered, phone.notice?.ending)
        }

    @Test
    fun `what ends behind another card says nothing`() =
        runTest {
            val phone = phone(question, command)
            phone.link.ends("2b7e", APPROVED)
            phone.pass(MOMENT)
            assertEquals(listOf(QUESTION), phone.ids)
            assertNull(phone.notice)
        }

    @Test
    fun `after a reconnect only what comes again is left`() =
        runTest {
            val phone = phone(question, command)
            val before = phone.waiting.last()
            phone.link.breaks()
            phone.pass(1.seconds)
            assertEquals(listOf(QUESTION, COMMAND), phone.ids, "the cards stay while nobody knows better")
            phone.link.ends("7a11", isHeard = false)
            phone.link.asks(changes, isHeard = false)
            phone.link.opens()
            phone.pass(1.seconds)
            assertEquals(3, phone.waiting.size, "nobody said yet that this was all")
            phone.pass()
            assertEquals(listOf(COMMAND, CHANGES), phone.ids)
            assertEquals(before.ask, phone.front.ask)
            assertNotNull(phone.front.shownAt)
            assertEquals(AskNotice(1, QUESTION, AskNotice.Kind.TooLate, Ending.Unknown), phone.notice)
        }

    @Test
    fun `it says when the workspace has told all that waits`() =
        runTest {
            val phone = AskPhone(this)
            phone.link.asks(question, isHeard = false)
            assertFalse(phone.session.state.value.isComplete)
            phone.link.opens()
            phone.pass(1.seconds)
            assertEquals(listOf(QUESTION), phone.ids)
            assertFalse(phone.session.state.value.isComplete, "another one can follow")
            phone.pass()
            assertTrue(phone.session.state.value.isComplete)
            // The cards stay while the link opens again, so this does as well.
            phone.link.breaks()
            phone.link.opens()
            assertTrue(phone.session.state.value.isComplete)

            for (state in listOf(LinkState.Asleep, LinkState.Refused)) {
                val other = AskPhone(this)
                other.link.state.value = state
                other.pass(1.seconds)
                assertTrue(other.session.state.value.isComplete, "nobody waits there")
            }
        }

    @Test
    fun `an ask that comes again keeps its card, its time and its answer`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.Invalid
            phone.answer(answer)
            phone.pass(1.seconds)
            val before = phone.waiting
            phone.reconnects()
            phone.pass()
            assertEquals(before, phone.waiting)
            assertEquals(Delivery.NotDelivered(answer), phone.front.delivery)
        }

    @Test
    fun `a notice goes when its ask comes after all`() =
        runTest {
            val phone = phone(question)
            phone.link.hasAgent = false
            phone.reconnects()
            phone.pass(11.seconds)
            assertEquals(QUESTION, phone.notice?.askId)
            assertEquals(emptyList(), phone.waiting)
            phone.link.loads()
            phone.pass(1.seconds)
            assertEquals(listOf(QUESTION), phone.ids)
            assertNull(phone.notice)
        }

    @Test
    fun `many asks over a slow line are all heard before any is dropped`() =
        runTest {
            val many = (1..6).map { Frames.permission(RealRequests.codexCommand, id = "p$it") }
            val phone = phone(*many.toTypedArray())
            val before = phone.waiting
            assertEquals(6, before.size)
            phone.link.way = 1_500
            phone.reconnects()
            repeat(20) {
                phone.pass(1.seconds)
                assertEquals(before, phone.waiting)
            }
        }

    @Test
    fun `a new ask before the session is loaded doesn't shorten the wait for the others`() =
        runTest {
            val phone = phone(question)
            phone.link.way = 2_500
            phone.reconnects()
            phone.link.asks(command)
            phone.pass(4.seconds)
            assertEquals(listOf(QUESTION, COMMAND), phone.ids)
            phone.pass(10.seconds)
            assertEquals(listOf(QUESTION, COMMAND), phone.ids)
            assertNull(phone.notice)
        }

    @Test
    fun `no agent waits in a workspace that sleeps, and without access nothing is said`() =
        runTest {
            val asleep = phone(question)
            asleep.link.state.value = LinkState.Asleep
            asleep.pass(1.seconds)
            assertEquals(emptyList(), asleep.waiting)
            assertEquals(AskNotice.Kind.TooLate, asleep.notice?.kind)

            val refused = phone(question)
            refused.link.state.value = LinkState.Refused
            refused.pass(1.seconds)
            assertEquals(emptyList(), refused.waiting)
            assertNull(refused.notice)
        }

    @Test
    fun `a workspace that falls asleep under an answer, or before it`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.Lost
            phone.answer(answer)
            phone.pass(MOMENT)
            phone.link.state.value = LinkState.Asleep
            phone.pass(1.seconds)
            assertEquals(emptyList(), phone.waiting)

            for ((state, kind) in listOf(LinkState.Asleep to AskNotice.Kind.TooLate, LinkState.Refused to null)) {
                val waits = phone(question)
                waits.link.breaks()
                waits.answer(answer)
                waits.link.state.value = state
                waits.pass(1.seconds)
                assertEquals(emptyList(), waits.waiting)
                assertEquals(kind, waits.notice?.kind)
                assertEquals(emptyList(), waits.link.sent)
            }
        }

    @Test
    fun `without a run of the agent nothing waits, and nobody says so`() =
        runTest {
            val phone = phone(question)
            phone.link.hasAgent = false
            phone.reconnects()
            phone.pass(9.seconds)
            assertEquals(listOf(QUESTION), phone.ids)
            phone.pass(2.seconds)
            assertEquals(emptyList(), phone.waiting)
            assertEquals(AskNotice.Kind.TooLate, phone.notice?.kind)
        }

    @Test
    fun `another session that is loaded says nothing about this one`() =
        runTest {
            val phone = phone(question)
            phone.link.hasAgent = false
            phone.reconnects()
            phone.link.loads(chat = "chat-2")
            phone.pass(4.seconds)
            assertEquals(listOf(QUESTION), phone.ids)
        }

    @Test
    fun `asks of another session stay out, and their end too`() =
        runTest {
            val phone = phone(question)
            phone.link.tell(Frames.permission(RealRequests.codexCommand, chat = "chat-2"))
            phone.link.tell(json("""{"type":"AGENT_QUESTION_SETTLED","chatId":"chat-2","questionId":"7a11"}"""))
            phone.pass(1.seconds)
            assertEquals(listOf(QUESTION), phone.ids)
        }

    @Test
    fun `the same question of the agent under a new id takes the place of the first`() =
        runTest {
            val phone = phone(question)
            val again = changed(RealRequests.codexQuestions, """"questionId":"7a11"""", """"questionId":"7b22"""")
            phone.link.tell(Frames.question(again, "codex"))
            phone.pass(1.seconds)
            assertEquals(listOf("question:7b22"), phone.ids)
            assertNull(phone.notice)
        }

    @Test
    fun `a question that changes under its id forgets an answer to the old one`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.Invalid
            phone.answer(answer)
            phone.pass(1.seconds)
            val new = changed(RealRequests.codexQuestions, "Which environment?", "Which one to delete?")
            phone.link.asks(Frames.question(new, "codex"))
            phone.pass(1.seconds)
            assertEquals("Which one to delete?", assertIs<Question>(phone.front.ask).items.first().prompt)
            assertEquals(Delivery.Waiting, phone.front.delivery)
            phone.retry()
            phone.pass(1.seconds)
            assertEquals(emptyList(), phone.link.taken)
        }

    @Test
    fun aNewPublicIdReturnsOnlyTheOldOrdinaryWordsOnce() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.Invalid
            phone.answer(Answer.Picks(mapOf("env" to Pick(words = "Keep this"), "token" to Pick(words = "private"))))
            phone.pass()
            assertIs<Delivery.NotDelivered>(phone.front.delivery)
            val again = Frames.question(RealRequests.codexQuestions.replace("7a11", "7b22"), "codex")
            phone.link.asks(again)
            phone.link.asks(again)
            phone.pass()
            assertEquals(listOf("Keep this"), phone.returned)
            assertEquals(Delivery.Waiting, phone.front.delivery)
            assertEquals(listOf("question:7b22"), phone.ids)
        }

    @Test
    fun aChangedCommandCannotTakeAnEarlierApprovalOrRetry() =
        runTest {
            val replacement = Frames.permission(RealRequests.codexCommand.replace("pnpm test", "pnpm build"))
            val phone = phone(command)
            val tapped = phone.front
            launch(start = CoroutineStart.UNDISPATCHED) { phone.link.asks(replacement) }
            phone.session.answer(COMMAND, tapped.choice("accept"), tapped)
            phone.pass()
            assertTrue(phone.link.sent.isEmpty())

            val retry = phone(command)
            retry.link.fault = Fault.Invalid
            retry.answer(retry.front.choice("accept"))
            retry.pass()
            val old = retry.front
            retry.link.asks(replacement)
            retry.pass()
            retry.session.retry(COMMAND, old)
            retry.pass()
            assertEquals(1, retry.link.sent.size)
            assertEquals(Delivery.Waiting, retry.front.delivery)
        }

    @Test
    fun explainingTheSameCommandStillAllowsThePendingRetry() =
        runTest {
            val phone = phone(command)
            phone.link.fault = Fault.Invalid
            phone.answer(phone.front.choice("accept"))
            phone.pass()
            val old = phone.front
            phone.link.asks(Frames.permission(RealRequests.codexCommand.replace("Run the tests", "Check the app")))
            phone.pass()
            phone.session.retry(COMMAND, old)
            phone.pass()
            assertEquals(2, phone.link.sent.size)
            assertTrue(phone.waiting.isEmpty())
        }

    @Test
    fun aReplacementAlreadyOnTheLinkCannotTakeTheOldAnswer() =
        runTest {
            val before = Frames.aside()
            val phone = phone(before)
            val next = Frames.question(before.getValue("request").toString().replace("exec-1", "exec-2"), "codex")
            // The link collector will run just before the scheduled lookup of the tapped card.
            launch(start = CoroutineStart.UNDISPATCHED) { phone.link.asks(next) }
            phone.session.answer(phone.front.ask.id, Answer.Picks(mapOf("q0" to Pick(words = "Keep it"))))
            phone.pass()
            assertTrue(phone.link.sent.isEmpty())
            assertEquals(listOf("Keep it"), phone.returned)
            assertEquals("exec-2", phone.front.ask.executionId)
        }

    @Test
    fun aLateAnswerUsesTheOriginalPrivacyRules() =
        runTest {
            val phone = phone(question)
            val replacement = RealRequests.codexQuestions.replace(""""secret":true""", """"secret":false""")
            launch(start = CoroutineStart.UNDISPATCHED) { phone.link.asks(Frames.question(replacement, "codex")) }
            val picks = mapOf("env" to Pick(words = "Keep it"), "token" to Pick(words = "private"))
            phone.session.answer(QUESTION, Answer.Picks(picks))
            phone.pass()
            assertTrue(phone.link.sent.isEmpty())
            assertEquals(listOf("Keep it"), phone.returned)
        }

    @Test
    fun anOldRetryDoesNotResendANewExecutionsAnswer() =
        runTest {
            val before = Frames.aside()
            val phone = phone(before)
            val answer = Answer.Picks(mapOf("q0" to Pick(words = "Keep it")))
            phone.link.fault = Fault.Invalid
            phone.answer(answer)
            phone.pass()
            val first = phone.front
            assertIs<Delivery.NotDelivered>(first.delivery)
            phone.link.asks(Frames.question(before.getValue("request").toString().replace("exec-1", "exec-2"), "codex"))
            phone.pass()
            assertEquals(listOf("Keep it"), phone.returned)
            phone.link.fault = Fault.Invalid
            phone.answer(answer)
            phone.pass()
            phone.session.retry(first.ask.id, first)
            phone.pass()
            assertEquals(2, phone.link.sent.size)
            assertIs<Delivery.NotDelivered>(phone.front.delivery)
            phone.retry()
            phone.pass()
            assertEquals(3, phone.link.sent.size)
        }

    @Test
    fun aReplayWithAnotherDeadlineStillTakesTheAnswer() =
        runTest {
            val before = Frames.aside()
            val phone = phone(before)
            val request = before.getValue("request").toString().replace("1798315000000", "1798315100000")
            launch(start = CoroutineStart.UNDISPATCHED) { phone.link.asks(Frames.question(request, "codex")) }
            phone.session.answer(phone.front.ask.id, Answer.Picks(mapOf("q0" to Pick(words = "Keep it"))))
            phone.pass()
            assertEquals(1, phone.link.sent.size)
            assertTrue(phone.returned.isEmpty())
        }

    @Test
    fun `an answer never goes to a question that took the place of the one that was seen`() =
        runTest {
            val phone = phone(question)
            val new = changed(RealRequests.codexQuestions, "Which environment?", "Which one to delete?")
            phone.session.answer(QUESTION, answer)
            phone.link.asks(Frames.question(new, "codex"))
            phone.pass(1.seconds)
            assertEquals(emptyList(), phone.link.sent)
            assertEquals(Delivery.Waiting, phone.front.delivery)
        }

    @Test
    fun `one that nobody can answer here is shown until it is over`() =
        runTest {
            val twice = changed(RealRequests.claudeQuestions, """"id":"q1"""", """"id":"q0"""")
            val phone = phone(Frames.question(twice))
            assertIs<Unknown>(phone.front.ask)
            phone.answer(Answer.Dismiss)
            assertEquals(Delivery.Waiting, phone.front.delivery)
            phone.link.ends("6f0c")
            phone.pass(1.seconds)
            assertEquals(emptyList(), phone.waiting)
        }

    @Test
    fun `the lines of a Codex patch came with an earlier step`() =
        runTest {
            val phone = phone()
            val patch = """{"path":"src/a.ts","kind":{"type":"update"},"diff":"@@ -1 +1 @@\n-old\n+new"}"""
            val step = """"title":"Apply file changes","kind":"edit","rawInput":{"changes":[$patch]}"""
            phone.link.tell(Frames.step("i1", step, kind = "tool_call"))
            phone.link.tell(Frames.step("i1", """"status":"in_progress""""))
            phone.link.tell(Frames.step("i1", step.replace("src/a.ts", "other.ts"), chat = "chat-2"))
            phone.link.asks(changes)
            phone.pass()
            val files = assertIs<Approval.Action.Changes>(assertIs<Approval>(phone.front.ask).action).files
            assertEquals(listOf("src/a.ts" to 1, "src/b.ts" to null), files.map { it.path to it.added })
        }

    @Test
    fun `the lines of a Codex patch come from the transcript after a reconnect`() =
        runTest {
            val phone = AskPhone(this)
            val patch = """{"path":"src/b.ts","kind":{"type":"add"},"diff":"one\ntwo\n"}"""
            phone.writes("m1", """{"toolCallId":"i1","status":"pending","rawInput":{"changes":[$patch]}}""")
            phone.link.asks(changes, isHeard = false)
            phone.link.opens()
            phone.pass()
            val files = assertIs<Approval.Action.Changes>(assertIs<Approval>(phone.front.ask).action).files
            assertEquals(listOf("src/b.ts" to 2, "src/a.ts" to null), files.map { it.path to it.added })
        }

    @Test
    fun `an agent that goes on hears the answer in a message`() =
        runTest {
            val phone = phone(Frames.aside())
            val first = assertIs<Question>(phone.front.ask).items.single().first
            phone.answer(Answer.Picks(mapOf("q0" to first.copy(words = null))))
            assertEquals(emptyList(), phone.followUps, "not before the answer counts")
            phone.pass(1.seconds)
            val text = "Answering your question(s):\n- Should the old loader stay for idle rows? → Yes, keep it"
            assertEquals(
                listOf<FollowUp>(
                    FollowUp.Message("id-1", "question:a51d", text, FollowUp.Mode.Unchanged, joinsTurn = true),
                ),
                phone.followUps,
            )
        }

    @Test
    fun `an agent that goes on hears the answer once, even if the receipt is lost`() =
        runTest {
            val phone = phone(Frames.aside())
            phone.link.fault = Fault.Unconfirmed
            phone.answer(Answer.Picks(mapOf("q0" to Pick(words = "Only for a week"))))
            phone.pass(1.minutes)
            assertTrue(assertIs<FollowUp.Message>(phone.followUps.single()).text.endsWith("→ Only for a week"))
            assertEquals(emptyList(), phone.waiting)
        }

    @Test
    fun `an agent that goes on hears nothing of a question that was waved away or skipped`() =
        runTest {
            val phone = phone(Frames.aside())
            phone.answer(Answer.Dismiss)
            phone.pass(1.seconds)
            phone.link.asks(Frames.aside("a52d"))
            val stamp = """{"outcome":"skipped","summary":"dismissed after 15 minutes without an answer"}"""
            phone.link.ends("a52d", """"rawOutput":{"zerosQuestion":$stamp}""", outcome = "dismissed")
            phone.pass(1.seconds)
            assertEquals(emptyList(), phone.waiting)
            assertEquals(emptyList(), phone.followUps)
        }

    @Test
    fun `no secret stands in the state as text`() =
        runTest {
            val phone = phone(question)
            phone.link.fault = Fault.Lost
            phone.answer(answer)
            assertFalse("sk-1" in phone.state.toString())
            phone.pass(11.seconds)
            assertIs<Delivery.NotDelivered>(phone.front.delivery)
            assertFalse("sk-1" in phone.state.toString())
        }

    @Test
    fun `frames that make no sense change nothing`() =
        runTest {
            val phone = phone(question)
            val before = phone.state
            val odd =
                listOf(
                    "{}",
                    """{"type":7}""",
                    """{"type":"AGENT_QUESTION_REQUEST","chatId":"$CHAT"}""",
                    """{"type":"AGENT_PERMISSION_REQUEST","chatId":"$CHAT","permissionId":""}""",
                    """{"type":"AGENT_QUESTION_SETTLED","chatId":"$CHAT","questionId":["7a11"]}""",
                    """{"type":"AGENT_PERMISSION_SETTLED","chatId":"$CHAT","permissionId":"nobody"}""",
                    """{"type":"AGENT_SESSION_UPDATE","chatId":"$CHAT","notification":"none"}""",
                    """{"type":"AGENT_SESSION_UPDATE","chatId":"$CHAT"}""",
                    """{"type":"ENGINE_READY"}""",
                    """{"type":"SOMETHING_NEW","chatId":"$CHAT","questionId":"7a11"}""",
                )
            for (frame in odd) phone.link.tell(json(frame))
            phone.pass(1.seconds)
            assertEquals(before, phone.state)
        }
}
