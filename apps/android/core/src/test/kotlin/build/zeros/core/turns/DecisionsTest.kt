package build.zeros.core.turns

import build.zeros.core.asks.AskPhone
import build.zeros.core.asks.Frames
import build.zeros.core.asks.Plan
import build.zeros.core.asks.PlanResult
import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import build.zeros.core.trouble.Stopped
import build.zeros.core.turns.Entry.Call.Status
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** What the person decided, who stopped a turn, and what the line of the agent says instead of its work. */
class DecisionsTest {
    private fun story(
        state: LiveState = LiveState(),
        tell: Story.() -> Unit,
    ): List<String> = Story(state).apply(tell).sketch()

    /** A chat as the server keeps it, with one reader for all that happens. */
    private class Saved {
        private val messages = mutableListOf<Message>()
        private val reader = ChatReader()

        fun row(
            id: String,
            kind: String,
            fields: String,
        ) {
            val place = messages.indexOfFirst { it.id == id }.let { if (it < 0) messages.size else it }
            val at = 1_000L * (place + 1)
            val message = Message(place, id, kind, """{"id":"$id","kind":"$kind","createdAt":$at,$fields}""", at)
            if (place < messages.size) messages[place] = message else messages += message
        }

        fun person(text: String) = row("ask-${messages.size}", "text", """"role":"user","text":"$text"""")

        /** The person says the last message in other words, or not at all. */
        fun takesBack() {
            messages.removeAt(messages.lastIndex)
        }

        fun plan(
            status: String,
            output: String = "null",
        ) = row(
            "plan",
            "tool",
            """"toolCallId":"c1","toolKind":"switch_mode","title":"ExitPlanMode","status":"$status",
                "rawInput":{"plan":"# Run stream\n\n1. Look"},"rawOutput":$output""",
        )

        fun codexPlan() =
            row("plan", "text", """"role":"agent","text":"# Run stream\n\n1. Look","codexPlanReady":true""")

        fun items(state: LiveState): List<ChatItem> =
            reader.read(Transcript(1, messages.size, messages.toList(), null, null), state).items

        fun sketch(state: LiveState = LiveState()): List<String> = items(state).map { it.sketch() }
    }

    @Test
    fun `answers and plans stand on their own between the groups`() =
        assertEquals(
            listOf(
                "> plan it",
                "[Explored 1]",
                "plan Rows: No",
                "> add the archived ones",
                "[Explored 1]",
                "plan Rows and archive: Yes",
                "-- ToMode(mode=FullAccess)",
                "[Edited 1]",
                "Which loader? Run stream",
                "[Ran 1]",
                "answer: Done.",
                "end",
            ),
            story {
                asks("plan it")
                reads("a.kt")
                decides("Rows", isApproved = false)
                asks("add the archived ones")
                reads("b.kt")
                decides("Rows and archive")
                agentSwitches("bypassPermissions")
                edits("a.kt")
                answers("Which loader?", "Run stream")
                runs("test")
                says("Done.")
            },
        )

    @Test
    fun `the plan of a helper is one of its steps`() {
        val story =
            Story().apply {
                asks("go")
                val helper = sends("plan it", Status.Completed, report = "Planned.")
                decides("Small", parent = "call-$helper")
            }
        val helper =
            story
                .page()
                .items
                .filterIsInstance<Helpers>()
                .single()
        assertEquals(
            emptyList(),
            helper.helpers
                .single()
                .items
                .filterIsInstance<Decided>(),
        )
    }

    @Test
    fun `a plan is a card as soon as it is decided`() {
        val chat = Saved()
        chat.person("plan it")
        chat.plan("in_progress")
        val isAsking = LiveState(isWorking = true, isAskingPerson = true)
        assertEquals(listOf("> plan it"), chat.sketch(isAsking))
        chat.plan("completed")
        assertEquals("plan Run stream: Yes", chat.sketch(LiveState(isWorking = true))[1])
        chat.plan("failed")
        assertEquals(listOf("> plan it", "[Used 1]"), chat.sketch())
        chat.plan("failed", """{"message":"Denied"}""")
        assertEquals(listOf("> plan it", "plan Run stream: No"), chat.sketch())
    }

    @Test
    fun `a plan that nobody decided stays a step`() {
        val chat = Saved()
        chat.person("plan it")
        for (reason in listOf("dismissed because the turn stopped", "something new")) {
            for (status in listOf("completed", "failed")) {
                chat.plan(status, """{"zerosInputDismissal":"$reason"}""")
                assertEquals(1, chat.sketch().count { it.startsWith("[Used 1]") }, "$reason $status")
            }
        }
    }

    @Test
    fun `one live plan keeps its place while parking and answering overtake history`() =
        runTest {
            val phone = AskPhone(this)
            phone.link.opens()
            phone.link.asks(Frames.plan("review"))
            phone.says("ask-0", "plan it")
            phone.pass()
            val chat = Saved()
            chat.person("plan it")
            val card = phone.front
            val live = LiveState(pendingPlan = card, showsInBetween = false)
            val expected = listOf("> plan it", (card.ask as Plan).text)
            assertEquals(expected, chat.sketch(live.copy(pendingPlan = card.copy(planToolCallId = null))))
            assertEquals(expected, chat.sketch(live))
            val key = chat.items(live).last().id
            assertEquals("tool-plan-review", key)

            fun call(state: String) =
                chat.row(
                    key,
                    "tool",
                    """"toolCallId":"plan-review","toolKind":"switch_mode","title":"ExitPlanMode",
                        "rawInput":{"plan":"# Add the change"},$state""",
                )

            val stamp = """"status":"pending","rawOutput":{"zerosPlanReview":"review"}"""
            phone.link.ends("review", stamp)
            phone.pass(AskPhone.MOMENT)
            val parked = live.copy(pendingPlan = phone.front)
            assertEquals(Plan.Source.Parked, (phone.front.ask as Plan).source)
            val missing = chat.sketch(parked)
            call(""""status":"pending"""")
            assertEquals(expected, chat.sketch(live))
            assertEquals(listOf(expected, expected), listOf(missing, chat.sketch(parked)))
            call(stamp)
            assertEquals(expected, chat.sketch(parked))
            assertEquals(key, chat.items(parked).last().id)
            call(""""status":"completed","rawOutput":{"message":"Approved","zerosPlanReview":"review"}""")
            val folded = listOf("> plan it", "plan Add the change: Yes")
            assertEquals(folded, chat.sketch(parked))
            assertEquals(key, chat.items(parked).last().id)
            assertEquals(folded, chat.sketch())
        }

    @Test
    fun `a parked review matches its exact reply and a later server outcome wins`() {
        val chat = Saved()
        chat.person("plan it")
        chat.plan("pending", """{"zerosPlanReview":"review"}""")
        val state = LiveState(planResults = mapOf("permission:review" to PlanResult(true, "ask-2")))
        assertTrue(chat.sketch(state).none { it.startsWith("plan ") })
        chat.person("Go ahead")
        assertEquals("plan Run stream: Yes", chat.sketch(state)[1])
        chat.plan("failed", """{"message":"Denied"}""")
        assertEquals("plan Run stream: No", chat.sketch(state)[1])
    }

    @Test
    fun `only the recorded response folds a Codex plan`() {
        val chat = Saved()
        chat.person("plan it")
        chat.codexPlan()
        assertEquals("answer: # Run stream\n\n1. Look", chat.sketch()[1])
        assertEquals(listOf("> plan it"), chat.sketch(LiveState(inCards = setOf("plan"))))
        chat.person("leave the gallery out")
        assertTrue(chat.sketch().none { it.startsWith("plan ") })
        val state = LiveState(planResults = mapOf("plan" to PlanResult(false, "ask-2")))
        assertEquals(listOf("> plan it", "plan Run stream: No", "> leave the gallery out"), chat.sketch(state))
    }

    @Test
    fun `the plan of Codex is decided anew when the person takes back what they wrote`() {
        val chat = Saved()
        chat.person("plan it")
        chat.codexPlan()
        val yes = "Implement the approved plan."
        for ((words, sign) in listOf(yes to "Yes", "leave it" to "No", yes to "Yes")) {
            chat.person(words)
            val state = LiveState(planResults = mapOf("plan" to PlanResult(sign == "Yes", "ask-2")))
            assertEquals("plan Run stream: $sign", chat.sketch(state)[1])
            chat.takesBack()
            assertEquals("answer: # Run stream\n\n1. Look", chat.sketch(state)[1])
        }
    }

    @Test
    fun `only a person decides the plan of Codex`() {
        for (sign in listOf(
            """"autoAction":"design-sync"""",
            """"localNote":{}""",
            """"localFrom":{"title":"Tests"}""",
        )) {
            val chat = Saved()
            chat.person("plan it")
            chat.codexPlan()
            chat.row("note", "text", """"role":"user","text":"The other chat is done.",$sign""")
            chat.person("thanks")
            assertTrue(chat.sketch().none { it.startsWith("plan ") }, "$sign ${chat.sketch()}")
        }
    }

    @Test
    fun `questions stand with their answers where they were asked`() {
        val chat = Saved()
        chat.person("go")
        val questions =
            """"toolCallId":"q","toolKind":"question","title":"","rawInput":{"questions":[{"prompt":"Which?"}]}"""
        chat.row("q", "tool", """$questions,"status":"in_progress"""")
        assertEquals(listOf("> go"), chat.sketch(LiveState(isWorking = true, isAskingPerson = true)))
        val answers = """"answers":[{"prompt":"Which?","value":"Run stream"}]"""
        chat.row(
            "q",
            "tool",
            """$questions,"status":"completed","rawOutput":{"zerosQuestion":{"outcome":"answered",$answers}}""",
        )
        assertEquals(listOf("> go", "Which? Run stream"), chat.sketch())
    }

    @Test
    fun `below what a turn did stands who stopped it`() {
        val state = LiveState(stopped = mapOf("one" to Stopped.Here, "two" to Stopped.Elsewhere))
        val tell: Story.() -> Unit = {
            asks("first", id = "one", summary = Story.summary("cancelled", 0))
            says("I'll look.")
            runs("test")
            agentSwitches("plan")
            asks("second", id = "two", summary = Story.summary("cancelled", 0))
            says("Half of it")
        }
        assertEquals(
            listOf(
                "> first",
                "I'll look.",
                "[Ran 1]",
                "-- stopped Here",
                "-- ToMode(mode=Plan)",
                "> second",
                "answer: Half of it",
                "end",
                "-- stopped Elsewhere",
            ),
            story(state, tell),
        )
    }

    @Test
    fun `a turn that was stopped before the agent did anything says so too`() =
        assertEquals(
            listOf("> first", "-- stopped Here"),
            story(LiveState(stopped = mapOf("one" to Stopped.Here))) {
                asks("first", id = "one", summary = Story.summary("cancelled", 0))
            },
        )

    @Test
    fun `while the agent stops or reconnects, its line says that`() {
        val tell: Story.() -> Unit = {
            asks("go", summary = Story.summary("running", 0))
            says("I'll look.")
            runs("test", status = Status.Running)
        }
        val working = LiveState(isWorking = true)
        assertEquals(listOf("> go", "I'll look.", "Command test… opens run-test"), story(working, tell))
        assertEquals(
            listOf("> go", "I'll look.", "[Ran 1…]", "Stopping…"),
            story(working.copy(isStopping = true, reconnectingSince = 5), tell),
        )
        assertEquals("Reconnecting…", story(working.copy(reconnectingSince = 5), tell).last())
        // Also where the agent waits for an answer, and where nothing of the new turn is here yet.
        assertEquals("Stopping…", story(working.copy(isAskingPerson = true, isStopping = true), tell).last())
        val isOver: Story.() -> Unit = { asks("go") }
        assertEquals(listOf("> go", "Stopping…"), story(working.copy(isStopping = true), isOver))
        assertEquals(listOf("> go"), story(LiveState(isWorking = false, isStopping = true), isOver))
    }
}
