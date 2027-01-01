package build.zeros.core.above

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.WorkspaceState
import build.zeros.core.above.DeskPhone.Companion.PLAN
import build.zeros.core.asks.Answer
import build.zeros.core.asks.CHAT
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.FieldValue
import build.zeros.core.asks.Form
import build.zeros.core.asks.Frames
import build.zeros.core.asks.Pick
import build.zeros.core.asks.Question
import build.zeros.core.asks.RealRequests
import build.zeros.core.asks.json
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.core.link.LinkState
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import build.zeros.core.live.text
import build.zeros.core.send.FakePrompts
import build.zeros.core.send.MessageContent
import build.zeros.core.send.SendOptions
import kotlinx.coroutines.CompletableDeferred
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

private const val LOAD = "AGENT_LOAD_SESSION"
private const val QUESTION_REPLY = "AGENT_QUESTION_RESPONSE"
private const val ANSWER = "AGENT_PERMISSION_RESPONSE"

/** A session on screen: its link, its asks and its queue, from opening it to signing out. */
class AttendTest {
    private fun DeskPhone.works(agent: String = "claude") {
        start()
        live(LiveState.Working)
        shows { prompt("u1", status = "running", agent = agent) }
    }

    private val DeskPhone.link get() =
        home.links
            .open(workspaceId)
            .state.value

    private fun DeskPhone.loadQuestion(running: Boolean) {
        connects()
        val sent = machine.socket.received()
        assertFalse(sent.any { it.text("type") == QUESTION_REPLY })
        machine.answer(
            sent.single { it.text("type") == LOAD },
            "AGENT_SESSION_LOADED",
            """"sessionId":"exec-1","executionId":"exec-1","promptActive":$running""",
        )
        pass()
    }

    private fun DeskPhone.owner(actor: String) =
        says(
            json(
                """{"type":"AGENT_SESSION_UPDATE","chatId":"$CHAT",
                "executionId":"exec-1","notification":{"update":{
                "sessionUpdate":"turn_state","state":"running","turnId":"u1",
                "actingUserId":"$actor"}}}""",
            ),
        )

    private fun DeskPhone.question() =
        says(
            Frames.question(
                """{"sessionId":"exec-1","executionId":"exec-1",
                "questionId":"q","nativeRequestId":"t","toolCallId":"tool-1",
                "source":"native_dialog","blocking":true,"questions":[{"id":"a",
                "prompt":"Why?","options":[],"allowOther":true,"multiSelect":false}]}""",
            ),
        )

    private fun DeskPhone.openQuestion(): DeskPhone.Screen {
        workspace = workspace?.copy(creatorUserId = "other", following = true, canExecute = true, readOnly = false)
        works()
        val screen = opens()
        loadQuestion(running = true)
        owner(home.viewerId)
        question()
        pass()
        return screen
    }

    private fun DeskPhone.tap(screen: DeskPhone.Screen) {
        assertTrue(screen.asks.single().mayAnswer)
        screen.desk.answer("question:q", Answer.Picks(mapOf("a" to Pick(words = "My answer"))))
        pass()
    }

    private fun DeskPhone.disconnect() {
        machine.socket.end(java.io.IOException())
        pass(2.seconds)
    }

    @Test
    fun `an offline answer waits for both the question and its owner`() =
        desk { phone ->
            val screen = phone.openQuestion()
            phone.disconnect()
            phone.tap(screen)
            phone.loadQuestion(running = true)
            phone.question()
            assertTrue(
                phone.machine.socket
                    .received()
                    .none { it.text("type") == QUESTION_REPLY },
            )
            phone.owner(phone.home.viewerId)
            phone.owner(phone.home.viewerId)
            val replies =
                phone.machine.socket
                    .received()
                    .filter { it.text("type") == QUESTION_REPLY }
            assertTrue(replies.single().toString().contains("My answer"))
        }

    @Test
    fun `an offline answer never goes to another writer's turn`() =
        desk { phone ->
            val screen = phone.openQuestion()
            phone.disconnect()
            phone.tap(screen)
            phone.loadQuestion(running = true)
            phone.owner("other")
            phone.question()
            phone.pass(30.seconds)
            assertTrue(
                phone.machine.socket
                    .received()
                    .none { it.text("type") == QUESTION_REPLY },
            )
            assertFalse(
                screen.state.asks.cards
                    .single()
                    .mayAnswer,
            )
        }

    @Test
    fun `an offline answer does not leave before replay`() = stoppedQuestion(disconnectBeforeTap = true)

    @Test
    fun `a stopped question returns unconfirmed words once`() = stoppedQuestion(disconnectBeforeTap = false)

    private fun stoppedQuestion(disconnectBeforeTap: Boolean) =
        desk { phone ->
            val screen = phone.openQuestion()
            if (!disconnectBeforeTap) {
                phone.tap(screen)
                phone.hears(QUESTION_REPLY)
            }
            phone.disconnect()
            phone.live(LiveState.Idle)
            phone.shows {
                prompt("u1", "cancelled")
                tool(
                    "question",
                    extra = ""","rawOutput":{"zerosQuestion":{
                        "outcome":"skipped","summary":"dismissed when the turn stopped"}}""",
                )
            }
            if (disconnectBeforeTap) phone.tap(screen)
            phone.loadQuestion(running = false)
            phone.pass(30.seconds)
            assertTrue(
                phone.machine.socket
                    .received()
                    .none { it.text("type") == QUESTION_REPLY },
            )
            assertEquals(listOf(DeskEvent.Returned("My answer", false)), screen.events)
            assertTrue(
                screen.state.asks.cards
                    .isEmpty(),
            )
        }

    @Test
    fun `a new turn does not inherit a permission from another turn`() =
        desk { phone ->
            phone.workspace = phone.workspace?.copy(following = true, canExecute = true)
            phone.works()
            val screen = phone.opens()
            phone.connects()

            fun turn(
                id: String,
                actor: String,
            ) = phone.says(
                json(
                    """{"type":"AGENT_SESSION_UPDATE","chatId":"$CHAT","notification":{"update":{
                    "sessionUpdate":"turn_state","state":"running","turnId":"$id","actingUserId":"$actor"}}}""",
                ),
            )
            turn("u1", "other")
            phone.says(PLAN)
            turn("u2", phone.home.viewerId)
            assertTrue(screen.asks.isEmpty())
        }

    @Test
    fun `shared answers wait for the turn owner even when the permission arrives first`() =
        desk { phone ->
            phone.workspace = phone.workspace?.copy(following = true, canExecute = true)
            phone.works()
            val screen = phone.opens()
            phone.connects()
            phone.says(PLAN)
            assertTrue(screen.asks.isEmpty())

            fun turn(user: String) =
                phone.says(
                    json(
                        """{"type":"AGENT_SESSION_UPDATE","chatId":"$CHAT","notification":{"update":{
                    "sessionUpdate":"turn_state","state":"running","turnId":"u1","actingUserId":"$user"}}}""",
                    ),
                )
            turn("another")
            assertTrue(screen.asks.isEmpty())
            screen.desk.answer("permission:2b7e", Answer.Approve("Keep the tests"))
            phone.pass()
            assertTrue(
                phone.machine.socket
                    .received()
                    .none { it.text("type") == ANSWER },
            )
            turn(phone.home.viewerId)
            assertEquals(
                "permission:2b7e",
                screen.asks
                    .single()
                    .ask.id,
            )
            phone.changes { copy(canExecute = false) }
            assertTrue(screen.asks.isEmpty())
        }

    @Test
    fun `there is one desk for a session, whatever the case of its workspace`() =
        desk { phone ->
            phone.start()
            assertSame(phone.desk(), phone.home.desk(phone.workspaceId.uppercase(), CHAT))
            assertNotSame(phone.desk(), phone.desk(OTHER))
            assertSame(phone.desk().sender, phone.home.senders.open(phone.workspaceId, CHAT))
            assertEquals(emptyList(), phone.machine.asked)
        }

    @Test
    fun `the link is open while the session is on screen, and brings what its agent asks`() =
        desk { phone ->
            phone.works()
            val screen = phone.opens()
            phone.connects()
            val load = phone.hears(LOAD)
            assertEquals(CHAT to "claude", load.text("chatId") to load.text("agentId"))
            phone.says(PLAN)
            assertEquals(
                "permission:2b7e",
                screen.asks
                    .single()
                    .ask.id,
            )
            screen.leaves()
            phone.pass(5.minutes)
            assertEquals(LinkState.Closed, phone.link)
        }

    @Test
    fun `an answer over the link that isn't confirmed can go again, and its note only after it`() =
        desk { phone ->
            phone.works()
            val screen = phone.opens()
            phone.connects()
            phone.says(PLAN)
            screen.desk.answer("permission:2b7e", Answer.Approve("Keep the tests"))
            phone.pass(20.seconds)
            phone.hears(ANSWER)
            assertIs<Delivery.NotDelivered>(screen.asks.single().delivery)
            assertEquals(emptyList(), phone.chat.prompts.texts)
            screen.desk.retry("permission:2b7e")
            phone.pass()
            phone.hears(ANSWER, """"accepted":true""")
            phone.pass()
            assertEquals(emptyList(), screen.asks)
            val note =
                phone.chat.prompts.items
                    .single()
            assertEquals("Keep the tests", note.text)
            assertEquals("steer" to "bypass", note.request.text("mode") to note.request.text("permissionMode"))
        }

    @Test
    fun `an answer that Codex doesn't wait for joins its turn as it runs`() =
        desk { phone ->
            phone.works("codex")
            val screen = phone.opens(options = { SendOptions(AgentId.Codex, "another-model", "high") })
            phone.connects()
            phone.says(Frames.aside())
            screen.desk.answer("question:a51d", Answer.Picks(mapOf("q0" to Pick(setOf("option-1")))))
            phone.pass()
            phone.hears("AGENT_QUESTION_RESPONSE", """"accepted":true""")
            phone.pass()
            val message =
                phone.chat.prompts.items
                    .single()
            assertEquals("steer" to "claude-opus-5-6", message.request.text("mode") to message.request.text("model"))
            assertNull(message.request["permissionMode"])
            assertEquals("codex", message.request.text("agentId"))
        }

    @Test
    fun `words that the phone couldn't save come back`() =
        desk { phone ->
            phone.works()
            val screen = phone.opens()
            phone.connects()
            phone.says(PLAN)
            phone.savedSends.isFull = true
            screen.desk.answer("permission:2b7e", Answer.Approve("Keep the tests"))
            phone.pass()
            phone.hears(ANSWER, """"accepted":true""")
            phone.pass()
            assertEquals(listOf<DeskEvent>(DeskEvent.Returned("Keep the tests", hadFiles = false)), screen.events)
            assertEquals("Returned", screen.events.single().toString())
        }

    @Test
    fun `an answer that came too late is in the field again, with the names of its files`() =
        desk { phone ->
            phone.works("codex")
            val screen = phone.opens()
            phone.connects()
            phone.says(Frames.aside())
            val file = AttachmentPolicy.reference("Loader.png", "image/png", ".context/local/Loader.png")
            screen.desk.answer("question:a51d", Answer.Picks(mapOf("q0" to Pick(words = "Like this\n\n$file"))))
            phone.pass()
            phone.says(
                json(
                    """{"type":"AGENT_QUESTION_SETTLED","chatId":"$CHAT","questionId":"a51d",
                    "outcome":{"outcome":"expired"}}""",
                ),
            )
            val over = """"code":"session-expired","message":"This is no longer open.""""
            phone.hears("AGENT_QUESTION_RESPONSE", over, reply = "AGENT_ERROR")
            phone.pass()
            val returned = DeskEvent.Returned("Like this\n\nLoader.png", hadFiles = true)
            assertEquals(listOf<DeskEvent>(returned), screen.events)
        }

    @Test
    fun aRefusedSingleAnswerSurvivesRestart() =
        desk { phone ->
            phone.works()
            val screen = phone.opens()
            phone.connects()
            phone.question()
            val question = screen.asks.single().ask as Question
            val picks = mapOf("a" to Pick(words = "Leave it here"))
            screen.desk.answer(question.id, Answer.Picks(picks))
            phone.pass()
            phone.hears(QUESTION_REPLY, """"code":"invalid-params","message":"Try again"""", reply = "AGENT_ERROR")
            phone.pass()
            assertIs<Delivery.NotDelivered>(screen.asks.single().delivery)
            phone.works()
            val again = phone.opens()
            phone.connects()
            phone.question()
            assertEquals(picks, again.desk.picks(question))
            assertTrue(again.events.isEmpty())
        }

    @Test
    fun aRefusedLivePlanChangeReturnsOnceAfterRestart() =
        desk { phone ->
            phone.works()
            val screen = phone.opens()
            phone.connects()
            phone.says(PLAN)
            screen.desk.answer("permission:2b7e", Answer.Reject("Smaller steps"))
            phone.pass()
            phone.hears(ANSWER, """"code":"invalid-params","message":"Try again"""", reply = "AGENT_ERROR")
            phone.pass()
            assertIs<Delivery.NotDelivered>(screen.asks.single().delivery)
            phone.works()
            val again = phone.opens()
            phone.pass()
            assertEquals(listOf<DeskEvent>(DeskEvent.Returned("Smaller steps", hadFiles = false)), again.events)
            phone.works()
            assertTrue(phone.opens().events.isEmpty())
        }

    @Test
    fun aRefusedFinalAnswerSurvivesRestartWithoutTheSecret() =
        desk { phone ->
            val frame = Frames.question(RealRequests.codexQuestions, "codex")
            phone.works("codex")
            val screen = phone.opens()
            phone.connects()
            phone.says(frame)
            val question = screen.asks.single().ask as Question
            val ordinary = mapOf("env" to Pick(words = "Preview"))
            screen.desk.answer(question.id, Answer.Picks(ordinary + ("token" to Pick(words = "Private"))))
            phone.pass()
            phone.hears(QUESTION_REPLY, """"code":"invalid-params","message":"Try again"""", reply = "AGENT_ERROR")
            phone.pass()
            assertIs<Delivery.NotDelivered>(screen.asks.single().delivery)
            phone.works("codex")
            val again = phone.opens()
            phone.connects()
            phone.says(frame)
            assertEquals(ordinary, again.desk.picks(question))
            assertTrue(again.events.isEmpty())
            val answer = Answer.Picks(ordinary + ("token" to Pick(words = "New private value")))
            again.desk.answer(question.id, answer)
            phone.pass()
            phone.hears(QUESTION_REPLY, """"accepted":true""")
            phone.pass()
            assertTrue(again.asks.isEmpty())
            assertTrue(again.desk.picks(question).isEmpty())
            assertTrue(again.events.isEmpty())
        }

    @Test
    fun aRemoteWinnerReturnsOurFormWords() = settleForm(elsewhere = true)

    @Test
    fun aSuccessfulRetryConsumesOurFormWords() = settleForm(elsewhere = false)

    private fun settleForm(elsewhere: Boolean) =
        desk { phone ->
            phone.works()
            val screen = phone.opens()
            phone.connects()
            phone.says(
                Frames.question(
                    """{"sessionId":"s","questionId":"issue","toolCallId":"mcp-elicitation:issue",
                    "source":"native_rpc","blocking":true,"allowDecline":true,"mcpForm":{"server":"Tracker"},
                    "questions":[{"id":"title","prompt":"Title","options":[],"allowOther":true,
                    "multiSelect":false,"mcpField":{"label":"Title","type":"string"}}]}""",
                ),
            )
            val form = screen.asks.single().ask as Form
            screen.desk.write(form, mapOf("title" to "Bug"))
            screen.desk.answer(form.id, Answer.Values(mapOf("title" to FieldValue.Words("Bug"))))
            phone.pass()
            if (elsewhere) {
                phone.says(
                    json(
                        """{"type":"AGENT_QUESTION_SETTLED","chatId":"$CHAT","questionId":"issue",
                        "result":{"reason":"answered","replyId":"elsewhere"},"outcome":{"outcome":"answered"}}""",
                    ),
                )
            } else {
                phone.hears(QUESTION_REPLY, """"code":"invalid-params","message":"Try again"""", reply = "AGENT_ERROR")
                phone.pass()
                assertIs<Delivery.NotDelivered>(screen.asks.single().delivery)
                screen.desk.retry(form.id)
                phone.pass()
            }
            phone.hears(QUESTION_REPLY, """"accepted":true""")
            phone.pass(12.seconds)
            assertTrue(screen.asks.isEmpty())
            val returned = DeskEvent.Returned("Bug", hadFiles = false)
            assertEquals(if (elsewhere) listOf<DeskEvent>(returned) else emptyList(), screen.events)
        }

    @Test
    fun anEarlierTapCannotAnswerAnotherExecutionWithTheSameId() =
        desk { phone ->
            phone.works("codex")
            val screen = phone.opens()
            phone.connects()
            val frame = Frames.aside()
            phone.says(frame)
            val tapped = screen.asks.single()
            phone.says(Frames.question(frame.getValue("request").toString().replace("exec-1", "exec-2"), "codex"))
            assertEquals(
                "exec-2",
                screen.asks
                    .single()
                    .ask.executionId,
            )
            screen.desk.answer(tapped.ask.id, Answer.Picks(mapOf("q0" to Pick(words = "Keep it"))), tapped)
            phone.pass()
            assertEquals(Delivery.Waiting, screen.asks.single().delivery)
            assertEquals(listOf<DeskEvent>(DeskEvent.Returned("Keep it", hadFiles = false)), screen.events)
        }

    @Test
    fun `an answer to something that is over gives its words back`() =
        desk { phone ->
            phone.works("codex")
            val screen = phone.opens()
            phone.connects()
            phone.says(Frames.aside())
            phone.says(
                json(
                    """{"type":"AGENT_QUESTION_SETTLED","chatId":"$CHAT","questionId":"a51d",
                    "outcome":{"outcome":"cancelled"}}""",
                ),
            )
            // The person tapped just before the card went.
            screen.desk.answer("question:a51d", Answer.Picks(mapOf("q0" to Pick(words = "Like this"))))
            phone.pass()
            assertEquals(listOf<DeskEvent>(DeskEvent.Returned("Like this", hadFiles = false)), screen.events)
        }

    @Test
    fun `a notice goes when it was read`() =
        desk { phone ->
            phone.works()
            val screen = phone.opens()
            phone.connects()
            phone.says(Frames.aside())
            phone.says(
                json(
                    """{"type":"AGENT_QUESTION_SETTLED","chatId":"$CHAT","questionId":"a51d",
                    "outcome":{"outcome":"expired"}}""",
                ),
            )
            val notice = assertNotNull(screen.state.asks.notice)
            screen.desk.dismiss(notice)
            phone.pass()
            assertNull(screen.state.asks.notice)
        }

    @Test
    fun `someone who only reads doesn't connect, and whoever may write later does`() =
        desk { phone ->
            phone.workspace = phone.workspace?.copy(creatorUserId = "someone", following = true, canExecute = false)
            phone.works()
            phone.opens()
            phone.pass(1.minutes)
            assertEquals(emptyList(), phone.machine.asked)
            phone.changes { copy(canExecute = true) }
            assertEquals(1, phone.machine.asked.size)
        }

    @Test
    fun `a session without a message connects as well, and tells its agent once it has one`() =
        desk { phone ->
            phone.start()
            phone.live(LiveState.Idle)
            phone.opens()
            phone.connects()
            assertEquals(
                emptyList(),
                phone.machine.socket
                    .received()
                    .map { it.text("type") } - "CONNECTED",
            )
            phone.shows { prompt("u1", agent = "a-new-one") }
            assertEquals("a-new-one", phone.hears(LOAD).text("agentId"))
        }

    @Test
    fun `two sessions at once keep to themselves`() =
        desk { phone ->
            phone.works()
            phone.chats.getValue(OTHER).shows {
                prompt("v1", status = "failed")
                failure("v1")
            }
            val one = phone.opens()
            val two = phone.opens(OTHER)
            phone.connects()
            phone.says(PLAN)
            assertEquals(1, one.asks.size)
            assertEquals(emptyList(), two.asks)
            assertNull(one.trouble)
            assertNotNull(two.trouble)
            assertEquals(1, phone.machine.asked.size)
            two.desk.sender.send(MessageContent("For the second"), SendOptions(AgentId.Claude))
            phone.pass()
            assertEquals(emptyList(), phone.chat.prompts.texts)
            assertEquals(
                listOf("For the second"),
                phone.chats
                    .getValue(OTHER)
                    .prompts.texts,
            )
            two.leaves()
            phone.pass(3.minutes)
            assertEquals(LinkState.Open, phone.link)
            assertEquals(1, one.asks.size)
        }

    @Test
    fun `the same session on two screens is one until both are left`() =
        desk { phone ->
            phone.works()
            val first = phone.opens()
            val second = phone.opens()
            assertSame(first.desk, second.desk)
            first.leaves()
            phone.pass(5.minutes)
            phone.connects()
            phone.says(PLAN)
            assertEquals(1, second.asks.size)
        }

    @Test
    fun `an old ask doesn't show when the session is opened again later`() =
        desk { phone ->
            phone.works()
            val screen = phone.opens()
            phone.connects()
            phone.says(PLAN)
            assertEquals(1, screen.asks.size)
            screen.leaves()
            phone.pass(30.seconds)
            val soon = phone.opens()
            assertEquals(
                1,
                soon.states
                    .first()
                    .asks.waiting.size,
            )
            soon.leaves()
            phone.pass(5.minutes)
            val later = phone.opens()
            phone.connects()
            phone.pass(10.seconds)
            assertEquals(emptyList(), later.states.flatMap { it.asks.waiting })
        }

    @Test
    fun `after a while away nothing says that an ask is over before the workspace does`() =
        desk { phone ->
            phone.works()
            val screen = phone.opens()
            phone.connects()
            phone.says(PLAN)
            phone.pass(10.seconds)
            assertTrue(screen.state.asks.isComplete)
            screen.leaves()
            phone.pass(5.minutes)
            assertFalse(screen.state.asks.isComplete)
            val later = phone.opens()
            assertFalse(later.states.any { it.asks.isComplete })
            phone.connects()
            phone.says(PLAN)
            phone.pass(10.seconds)
            assertTrue(later.states.filter { it.asks.isComplete }.all { it.asks.waiting.size == 1 })
            assertTrue(later.state.asks.isComplete)
        }

    @Test
    fun `words that didn't arrive are in the field once the person is away for a while`() =
        desk { phone ->
            for ((answer, words) in listOf(
                Answer.Approve("Keep the tests") to "Keep the tests",
                Answer.Reject("Two steps") to "Two steps",
                Answer.Approve() to null,
            )) {
                phone.start()
                phone.works()
                val screen = phone.opens()
                phone.connects()
                phone.says(PLAN)
                screen.desk.answer("permission:2b7e", answer)
                phone.pass(20.seconds)
                assertEquals(Delivery.NotDelivered(answer), screen.asks.single().delivery)
                assertEquals(listOfNotNull(words), screen.desk.unconfirmed)
                screen.leaves()
                phone.pass(50.seconds)
                val soon = phone.opens()
                assertEquals(Delivery.NotDelivered(answer), soon.asks.single().delivery)
                soon.leaves()
                phone.pass(5.minutes)

                val later = phone.opens()
                val returned = listOfNotNull(words?.let { DeskEvent.Returned(it, hadFiles = false) })
                assertEquals<List<DeskEvent>>(returned, later.events)
                phone.connects()
                phone.says(PLAN)
                assertEquals(Delivery.Waiting, later.asks.single().delivery)
                later.leaves()
                phone.pass(5.minutes)
                assertEquals(emptyList(), phone.opens().events)
            }
        }

    @Test
    fun `an answer to a question that still waits can go once more after a while away`() =
        desk { phone ->
            val answer = phone.answersInVain()
            // Without a link nobody knows yet, however often the person looks.
            repeat(2) {
                val screen = phone.opens()
                assertEquals(emptyList(), screen.events)
                screen.leaves()
                phone.pass(5.minutes)
            }
            val later = phone.opens()
            phone.connects()
            phone.says(Frames.aside())
            assertEquals(Delivery.NotDelivered(answer), later.asks.single().delivery)
            phone.pass(10.seconds)
            later.desk.retry("question:a51d")
            phone.pass()
            phone.hears("AGENT_QUESTION_RESPONSE", """"accepted":true""")
            phone.pass()
            assertEquals(emptyList(), later.asks)
            assertEquals(emptyList(), later.events)
            assertTrue(
                phone.chat.prompts.texts
                    .single()
                    .endsWith("Like this"),
            )
        }

    @Test
    fun `the words come back when the question is over by then`() =
        desk { phone ->
            phone.answersInVain()
            val later = phone.opens()
            phone.connects()
            assertEquals(emptyList(), later.events)
            phone.pass(10.seconds)
            assertEquals(listOf<DeskEvent>(DeskEvent.Returned("Like this", hadFiles = false)), later.events)
            // It may have arrived after all, so nothing says that it came too late.
            assertNull(later.state.asks.notice)
            later.leaves()
            phone.pass(5.minutes)
            assertEquals(emptyList(), phone.opens().events)
        }

    /** The answer to a question of Codex doesn't arrive, and the person is away for a while. */
    private fun DeskPhone.answersInVain(): Answer {
        works("codex")
        val screen = opens()
        connects()
        says(Frames.aside())
        val answer = Answer.Picks(mapOf("q0" to Pick(words = "Like this")))
        screen.desk.answer("question:a51d", answer)
        pass(20.seconds)
        assertEquals(Delivery.NotDelivered(answer), screen.asks.single().delivery)
        screen.leaves()
        pass(5.minutes)
        return answer
    }

    @Test
    fun aSendAfterTheOpenWorkspaceFallsAsleepWakesItOnce() = sendAfterSleep(false)

    @Test
    fun aSendWhileTheSleepCountIsStillLoadingWakesItOnce() = sendAfterSleep(true)

    private fun sendAfterSleep(delayRead: Boolean) =
        desk { phone ->
            phone.start()
            phone.live(LiveState.Idle)
            val prompts = phone.chat.prompts
            prompts.stopCount = "0.0.0"
            val screen = phone.opens()
            var starts = 0
            prompts.onWake = { starts++ }
            prompts.workspaceState = WorkspaceState.Stopped
            prompts.stopCount = "0.1.0"
            val gate = CompletableDeferred<Unit>()
            if (delayRead) prompts.holdAfter = gate
            phone.changes(WorkspaceState.Stopped)
            screen.desk.sender.send(MessageContent("Good morning"), SendOptions(AgentId.Claude))
            gate.complete(Unit)
            phone.pass()
            assertEquals(listOf("0.1.0"), prompts.guarded)
            assertEquals(listOf("Good morning"), prompts.texts)
            assertEquals(1, starts)
        }

    @Test
    fun `what waits goes on without a screen`() =
        desk { phone ->
            phone.works()
            val screen = phone.opens()
            screen.desk.sender.send(MessageContent("Next"), SendOptions(AgentId.Claude))
            phone.pass()
            assertEquals(1, screen.state.send.rows.size)
            screen.leaves()
            phone.pass(10.minutes)
            assertEquals(emptyList(), phone.chat.prompts.texts)
            phone.live(LiveState.Idle)
            phone.pass()
            assertEquals(listOf("Next"), phone.chat.prompts.texts)
        }

    @Test
    fun `a message that the session shows leaves the queue`() =
        desk { phone ->
            phone.start()
            phone.live(LiveState.Idle)
            val screen = phone.opens()
            screen.desk.sender.send(MessageContent("Hello"), SendOptions(AgentId.Claude))
            phone.pass()
            val id = phone.chat.prompts["Hello"].id
            assertEquals(
                listOf(id),
                screen.state.send.outgoing
                    .map { it.id },
            )
            phone.shows { prompt(id, status = "running") }
            assertEquals(emptyList(), screen.state.send.outgoing)
        }

    @Test
    fun `signing out ends everything`() =
        desk { phone ->
            phone.works()
            val screen = phone.opens()
            phone.connects()
            phone.says(PLAN)
            phone.signsOut()
            val requests = phone.machine.asked.size to phone.chat.reads
            screen.desk.answer("permission:2b7e", Answer.Approve())
            screen.desk.retry("permission:2b7e")
            phone.live(LiveState.Idle)
            phone.pass(30.minutes)
            assertEquals(requests, phone.machine.asked.size to phone.chat.reads)
            assertEquals(listOf("wake"), phone.chat.prompts.asked)
            assertEquals(
                listOf("CONNECTED", LOAD),
                phone.machine.socket
                    .received()
                    .map { it.text("type") },
            )
        }

    @Test
    fun `the end of the access empties the desk and what the phone kept for it`() =
        desk { phone ->
            phone.works()
            phone.chat.prompts.faults += FakePrompts.Fault.Answer(400)
            val screen = phone.opens()
            phone.connects()
            phone.says(PLAN)
            phone.home.notice(LiveNotice.WorkspaceRemoved(phone.workspaceId.uppercase()))
            phone.pass()
            assertEquals(DeskState(), screen.state)
            screen.desk.answer("permission:2b7e", Answer.Approve())
            phone.pass(1.minutes)
            assertEquals(DeskState(), screen.state)
            assertNotSame(screen.desk, phone.desk())
        }

    @Test
    fun `an archived workspace isn't connected`() =
        desk { phone ->
            phone.workspace = phone.workspace?.copy(state = ServerValue.Known(WorkspaceState.Stopped))
            phone.workspace = phone.workspace?.copy(archivedAt = "2026-01-02T00:00:00.000Z")
            phone.works()
            phone.opens()
            phone.pass(1.minutes)
            assertEquals(emptyList(), phone.machine.asked)
        }
}
