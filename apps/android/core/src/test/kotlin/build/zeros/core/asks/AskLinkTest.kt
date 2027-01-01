package build.zeros.core.asks

import build.zeros.core.SocketClosed
import build.zeros.core.link.LinkPhone
import build.zeros.core.link.LinkState
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.time.Duration.Companion.seconds

private const val QUESTION = "question:6f0c"

/** The asks of a session over the real link, down to what goes through the socket. */
class AskLinkTest {
    @Test
    fun `the winning reply identifies this phone even after a lost receipt`() {
        for (ours in listOf(false, true)) {
            test { link, phone ->
                phone.answer(answer)
                val sent = link.received().single()
                val id = if (ours) sent.text("id") else "another"
                link.say(
                    """{"type":"AGENT_QUESTION_SETTLED","chatId":"$CHAT","questionId":"6f0c",
                    "result":{"reason":"answered","replyId":"$id"}}""",
                )
                phone.pass(11.seconds)
                assertEquals(emptyList(), phone.waiting)
                assertEquals(if (ours) null else AskNotice.Kind.AnsweredElsewhere, phone.notice?.kind)
            }
        }
    }

    @Test
    fun historyMustMatchBothTheCallAndTheReplyAndCanWinOnlyOnce() =
        runTest {
            val link = LinkPhone(this)
            link.open(CHAT)
            link.loads(Frames.plan())
            val phone = AskPhone(this, link.link)
            phone.answer(Answer.Approve("Keep the tests"))
            val sent = link.received().single()
            val ours = checkNotNull(sent.text("id"))

            fun history(
                call: String,
                reply: String,
            ) {
                val row = message("tool-$call", """{"toolCallId":"$call","rawOutput":{"message":"Approved"}}""", "tool")
                val result = json("""{"reason":"answered","replyId":"$reply"}""")
                phone.session.read(listOf(row.copy(result = result)))
                phone.pass(AskPhone.MOMENT)
            }

            history("other", ours)
            history("plan-2b7e", "elsewhere")
            assertEquals(emptyList(), phone.followUps)
            history("plan-2b7e", ours)
            assertEquals("Keep the tests", assertIs<FollowUp.Message>(phone.followUps.single()).text)
            link.machine.result(sent, """{"accepted":true}""")
            phone.pass(1.seconds)
            assertEquals(1, phone.followUps.size)
            assertEquals(emptyList(), phone.returned)
        }

    private val question = Frames.question(RealRequests.claudeQuestions)
    private val answer = Answer.Picks(mapOf("q0" to Pick(setOf("o0")), "q1" to Pick(setOf("o1"))))
    private val other = Answer.Picks(mapOf("q0" to Pick(setOf("o1")), "q1" to Pick(setOf("o1"))))

    /** The link is open for the session and has told of [question], and only then the asks are shown. */
    private fun test(test: suspend TestScope.(LinkPhone, AskPhone) -> Unit) =
        runTest {
            val link = LinkPhone(this)
            link.open(CHAT)
            link.loads(question)
            test(link, AskPhone(this, link.link))
        }

    /** Answers the request to load the session, and tells what waits in it. */
    private fun LinkPhone.loads(vararg waiting: JsonObject) {
        val request = received().single()
        assertEquals(listOf("AGENT_LOAD_SESSION", CHAT), listOf(request.text("type"), request.text("chatId")))
        machine.answer(request, "AGENT_SESSION_LOADED", """"sessionId":"exec-1","executionId":"exec-1"""")
        for (frame in waiting) say(frame.toString())
    }

    private fun LinkPhone.settles() =
        say(
            """{"type":"AGENT_QUESTION_SETTLED","agentId":"claude","chatId":"$CHAT","questionId":"6f0c",
            "outcome":{"outcome":"answered"}}""",
        )

    /** What went out of an answer, without what is new each time. */
    private val JsonObject.said get() = JsonObject(this - "id" - "timestamp").toString()

    @Test
    fun `a card that comes later than the question, and its answer`() =
        test { link, phone ->
            assertEquals(listOf(QUESTION), phone.ids)
            phone.answer(answer)
            val sent = link.received().single()
            val expected =
                """{"type":"AGENT_QUESTION_RESPONSE","source":"browser","chatId":"$CHAT","executionId":"exec-1",
                "questionId":"6f0c","nativeRequestId":"toolu_01","response":{"outcome":{"outcome":"answered","answers":[
                {"questionId":"q0","selectedOptionIds":["o0"]},{"questionId":"q1","selectedOptionIds":["o1"]}]}}}"""
            assertEquals(json(expected), JsonObject(sent - "id" - "timestamp"))
            link.settles()
            link.machine.result(sent, """{"accepted":true}""")
            phone.pass(1.seconds)
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice)
        }

    @Test
    fun `an answer that counted just before the socket broke`() =
        test { link, phone ->
            phone.answer(answer)
            val first = link.received().single()
            link.breaks(IOException())
            assertEquals(Delivery.NotDelivered(answer), phone.front.delivery)
            phone.pass(2.seconds)
            link.ready()
            link.loads()
            phone.pass(3.seconds)
            val second = link.received().single()
            assertEquals(first.said, second.said)
            assertNotEquals(first.text("id"), second.text("id"))
            link.settles()
            link.machine.result(second, """{"accepted":true}""")
            phone.pass(1.seconds)
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice)
        }

    @Test
    fun `an answer that was lost with the socket can be another one`() =
        test { link, phone ->
            phone.answer(answer)
            link.breaks(IOException())
            phone.answer(other)
            phone.pass(2.seconds)
            link.ready()
            assertEquals(Delivery.Answering(other), phone.front.delivery)
            link.loads(question)
            val sent = link.received().single()
            assertEquals("""["o1"]""", sent.firstPick)
            link.machine.answer(sent, "AGENT_ERROR", """"code":"invalid-params","message":"Not a choice."""")
            phone.pass(1.seconds)
            assertEquals(Delivery.NotDelivered(other), phone.front.delivery)
        }

    private val JsonObject.firstPick: String
        get() {
            val outcome = child("response")?.child("outcome") ?: NOTHING
            return outcome.children("answers").first()["selectedOptionIds"].toString()
        }

    @Test
    fun `another worker without the agent ends what waited`() =
        test { link, phone ->
            link.ready("two")
            link.machine.answer(link.received().single(), "AGENT_ERROR", """"code":"session-expired"""")
            phone.answer(answer)
            link.machine.answer(link.received().single(), "AGENT_ERROR", """"code":"session-expired"""")
            phone.pass(1.seconds)
            assertEquals(emptyList(), phone.waiting)
            assertEquals(AskNotice.Kind.TooLate, phone.notice?.kind)
        }

    @Test
    fun `a machine that stops takes its question along`() =
        test { link, phone ->
            assertIs<Question>(phone.front.ask)
            link.breaks(SocketClosed(4009))
            assertEquals(LinkState.Asleep, link.state)
            assertEquals(emptyList(), phone.waiting)
            assertEquals(QUESTION, phone.notice?.askId)
        }
}
