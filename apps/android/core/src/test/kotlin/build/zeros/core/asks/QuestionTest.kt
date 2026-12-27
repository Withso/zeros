package build.zeros.core.asks

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class QuestionTest {
    private fun question(frame: String) = assertIs<Question>(Frames.asked(Frames.question(frame)).ask)

    /** What goes out for [answer], as the `answers` of the response or its `outcome`. */
    private fun sent(
        request: String,
        answer: Answer,
        agent: String = "claude",
    ): Any? {
        val asked = Frames.asked(Frames.question(request, agent))
        val outcome = asked.route?.response(asked.ask, answer)?.child("outcome") ?: return null
        return outcome["answers"]?.toString() ?: outcome.text("outcome")
    }

    @Test
    fun `Claude's questions with one and with several answers`() {
        val question = question(RealRequests.claudeQuestions)
        assertEquals("question:6f0c", question.id)
        assertEquals(CHAT, question.chatId)
        assertEquals("exec-1", question.executionId)
        assertEquals(ServerValue.Known(AgentId.Claude), question.agent)
        assertTrue(question.agentWaits)
        assertFalse(question.canDecline)
        val (loader, places) = question.items
        assertEquals("Which loader should a working row show?", loader.prompt)
        assertEquals("Loader", loader.header)
        assertEquals(listOf("Run stream", "Agent puzzle"), loader.options.map { it.label })
        assertEquals(listOf(true, false), loader.options.map { it.isRecommended })
        assertEquals("As it is today", loader.options.last().description)
        assertEquals("[::]", loader.options.last().preview)
        assertTrue(loader.takesWords && places.takesWords)
        assertFalse(loader.takesSeveral)
        assertTrue(places.takesSeveral)
        assertEquals(Pick(setOf("o0")), loader.first, "the recommended one is chosen already")
        assertEquals(Pick(), places.first)
    }

    @Test
    fun `Codex' questions with own words and a secret`() {
        val question = question(RealRequests.codexQuestions)
        val (environment, token) = question.items
        assertEquals(listOf("Staging", "Production"), environment.options.map { it.id })
        assertEquals(Pick(), environment.first, "nothing is chosen that the agent doesn't recommend")
        assertFalse(environment.isSecret)
        assertTrue(token.isSecret && token.takesWords)
        assertEquals(emptyList(), token.options)
    }

    @Test
    fun `only one the agent goes on without skips by itself`() {
        val waits = question(RealRequests.codexQuestions)
        assertNull(waits.skipsAt)
        assertEquals(END, waits.stopsAt)

        val aside = assertIs<Question>(Frames.asked(Frames.aside()).ask)
        assertFalse(aside.agentWaits)
        assertEquals(END, aside.skipsAt)
        assertNull(aside.stopsAt)
        assertTrue(
            aside.items
                .single()
                .options
                .first()
                .isRecommended,
        )
        assertEquals(Pick(setOf("option-0")), aside.items.single().first)
    }

    @Test
    fun `a phone whose clock is wrong counts the same time`() {
        val late = NOW.plusSeconds(3_600)
        val asked = assertIs<AskFrame.Asked>(Frames.read(Frames.aside(), now = late))
        assertEquals(late.plusSeconds(900), assertIs<Question>(asked.ask).skipsAt)
        val over = Frames.question(RealRequests.codexQuestions, sentAt = END.toEpochMilli() + 5)
        assertEquals(NOW, assertIs<Question>(Frames.asked(over).ask).stopsAt)
        val unlimited = changed(RealRequests.codexQuestions, """"expiresAt":1798315000000,""", "")
        assertNull(question(unlimited).stopsAt)
    }

    @Test
    fun `where one answer counts, own words and an option replace each other`() {
        val item = question(RealRequests.claudeQuestions).items.first()
        assertEquals(Pick(setOf("o1")), item.tap(item.first, "o1"))
        assertEquals(Pick(setOf("o1")), item.tap(item.tap(item.first, "o1"), "o1"))
        val written = item.write(item.first, "The run stream, but only for rows that you can see")
        assertEquals(emptySet(), written.options)
        assertEquals(Pick(setOf("o0")), item.tap(written, "o0"))
        assertEquals(written, item.tap(written, "gone"))
    }

    @Test
    fun `where several count, they stand together`() {
        val item = question(RealRequests.claudeQuestions).items.last()
        val both = item.tap(item.tap(Pick(), "o1"), "o0")
        assertEquals(setOf("o0", "o1"), both.options)
        assertEquals(setOf("o0"), item.tap(both, "o1").options)
        assertEquals(Pick(setOf("o0", "o1"), "and Search"), item.write(both, "and Search"))
    }

    @Test
    fun `an option that goes with no other clears them`() {
        val request =
            changed(
                RealRequests.claudeQuestions,
                """{"id":"o1","label":"Pull to refresh"}""",
                """{"id":"o1","label":"Pull to refresh"},{"id":"none","label":"None","exclusive":true}""",
            )
        val item = question(request).items.last()
        val none = item.tap(item.tap(Pick(), "o0"), "none")
        assertEquals(setOf("none"), none.options)
        assertEquals(setOf("o1"), item.tap(none, "o1").options)
    }

    @Test
    fun `all answers go out together, in the order of the questions and their options`() {
        val picks = mapOf("q1" to Pick(setOf("o1", "o0"), " and Search "), "q0" to Pick(setOf("o0")))
        assertEquals(
            """[{"questionId":"q0","selectedOptionIds":["o0"]},""" +
                """{"questionId":"q1","selectedOptionIds":["o0","o1"],"freeText":"and Search"}]""",
            sent(RealRequests.claudeQuestions, Answer.Picks(picks)),
        )
        assertEquals("dismissed", sent(RealRequests.claudeQuestions, Answer.Dismiss))
    }

    @Test
    fun `an answer the server would refuse is none`() {
        val whole = mapOf("env" to Pick(setOf("Staging")), "token" to Pick(words = "sk-1"))
        assertNotNull(sent(RealRequests.codexQuestions, Answer.Picks(whole)))
        val refused =
            mapOf(
                "one is missing" to whole - "token",
                "one says nothing" to whole + ("token" to Pick(words = "  ")),
                "one has two of one" to whole + ("env" to Pick(setOf("Staging", "Production"))),
                "one has an unknown option" to whole + ("env" to Pick(setOf("Moon"))),
                "one has a character no server takes" to whole + ("token" to Pick(words = "a\u0000b")),
                "one is too long" to whole + ("token" to Pick(words = "a".repeat((1 shl 20) + 1))),
            )
        for ((why, picks) in refused) assertNull(sent(RealRequests.codexQuestions, Answer.Picks(picks)), why)
        assertNull(sent(RealRequests.codexQuestions, Answer.Decline), "nobody offered that")
        assertNull(sent(RealRequests.codexQuestions, Answer.Approve()))
        assertNotNull(
            sent(RealRequests.codexQuestions, Answer.Picks(whole + ("token" to Pick(words = "a".repeat(1 shl 20))))),
        )
    }

    @Test
    fun `without a place for own words only an option answers`() {
        val request = RealRequests.formWithoutFields
        val id = "__zeros_confirm__"
        val item = question(request).items.single()
        assertEquals("linear is requesting access.\n\nContinue?", item.prompt)
        assertFalse(item.takesWords)
        assertFalse(item.takes(Pick(words = "yes")))
        assertFalse(item.takes(Pick(setOf("accept"), "yes")))
        val answer = Answer.Picks(mapOf(id to Pick(setOf("accept"))))
        assertEquals("""[{"questionId":"$id","selectedOptionIds":["accept"]}]""", sent(request, answer))
        assertEquals("declined", sent(request, Answer.Decline))
    }

    @Test
    fun `blanks and an empty text count only where the server says so`() {
        val marked =
            changed(
                RealRequests.codexQuestions,
                """"secret":true""",
                """"allowEmptyFreeText":true,"preserveFreeText":true,"defaultFreeText":"a """",
            )
        val item = question(marked).items.last()
        assertEquals("a ", item.first.words)
        assertEquals(" a ", item.reply(Pick(words = " a "))?.words)
        assertEquals("", item.reply(Pick(words = ""))?.words)
        assertNull(item.reply(Pick()))
        val plain = question(RealRequests.codexQuestions).items.last()
        assertEquals("a", plain.reply(Pick(words = " a "))?.words)
        assertNull(plain.first.words)
    }

    @Test
    fun `a page to open is only ever a safe one`() {
        val option =
            question(RealRequests.signInPage)
                .items
                .single()
                .options
                .single()
        assertEquals("Open linear.app", option.label)
        assertEquals("https://linear.app/oauth/authorize", option.link)
        val unsafe = changed(RealRequests.signInPage, """"url":"https:""", """"url":"javascript:""")
        assertNull(
            question(unsafe)
                .items
                .single()
                .options
                .single()
                .link,
        )
    }

    @Test
    fun `a secret stands in no text`() {
        val picks = mapOf("env" to Pick(setOf("Staging")), "token" to Pick(words = "sk-1"))
        val answer = Answer.Picks(picks)
        assertFalse("sk-1" in answer.toString())
        assertFalse("sk-1" in Delivery.NotDelivered(answer).toString())
        assertEquals(
            listOf("Which environment?" to "Staging", "API token?" to "(secret answer hidden)"),
            question(RealRequests.codexQuestions).told(picks),
        )
    }

    @Test
    fun `one that can't be answered whole is shown as unknown`() {
        val twice = changed(RealRequests.claudeQuestions, """"id":"q1"""", """"id":"q0"""")
        val withoutAWay = changed(RealRequests.formWithoutFields, """{"id":"accept","label":"Continue"}""", "")
        for (request in listOf(twice, withoutAWay)) {
            val asked = Frames.asked(Frames.question(request))
            assertIs<Unknown>(asked.ask)
            assertNull(asked.route)
        }
        val unknown = assertIs<Unknown>(Frames.asked(Frames.question(twice)).ask)
        assertEquals("Which loader should a working row show?", unknown.title)
    }

    @Test
    fun `an agent and fields that nobody knows yet change nothing else`() {
        val request = changed(RealRequests.claudeQuestions, "{", """{"mood":{"is":"new"},""")
        val asked = Frames.asked(Frames.question(request, agent = "gemini")).ask
        assertEquals(ServerValue.Unknown("gemini"), asked.agent)
        assertEquals(question(RealRequests.claudeQuestions).items, assertIs<Question>(asked).items)
    }
}
