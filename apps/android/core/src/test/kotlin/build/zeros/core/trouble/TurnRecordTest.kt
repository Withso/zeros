package build.zeros.core.trouble

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.chat.Message
import build.zeros.core.trouble.TroubledChat.Companion.LINEAR
import build.zeros.core.trouble.TroubledChat.Companion.START
import build.zeros.core.trouble.TroubledChat.Companion.at
import build.zeros.core.trouble.TroubledChat.Companion.chat
import build.zeros.core.trouble.TroubledChat.Companion.provider
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TurnRecordTest {
    private fun latest(build: TroubledChat.() -> Unit) = assertNotNull(TurnRecord.latest(chat(build).transcript))

    @Test
    fun `a follow up cannot retry a different or missing opening`() {
        fun page(id: String) =
            chat {
                prompt("first", "failed").prompt("later", status = null, steers = id).failure()
            }.withoutOpening
        assertEquals("first", TurnRecord.latest(page("first"))?.id)
        assertNull(TurnRecord.latest(page("another")))
        assertNull(TurnRecord.latest(page("first").copy(opening = null)))
    }

    @Test
    fun missingWorkCannotBeTreatedAsAnEmptyTurn() {
        val page =
            chat {
                prompt("u7", "failed")
                answer()
                failure("u7", provider("model-unavailable"))
            }.withoutOpening
        val partial = page.copy(messages = page.messages.drop(1))
        assertTrue(assertNotNull(TurnRecord.latest(partial)).worked)
    }

    private fun notices(build: TroubledChat.() -> Unit) = latest(build).notices

    @Test
    fun `the record is on the message that began the turn`() {
        val turn = latest { prompt("u7", stopReason = "max_tokens").answer() }
        assertEquals("u7", turn.id)
        assertEquals(at(START), turn.sentAt)
        assertEquals(ServerValue.Known(TurnStatus.Completed), turn.status)
        assertEquals(ServerValue.Known(StopReason.MaxTokens), turn.stopReason)
        assertEquals(at(START + 60_000), turn.endedAt)
        assertEquals(ServerValue.Known(AgentId.Claude), turn.agent)
        assertEquals("claude-opus-5-6", turn.model)
        assertFalse(turn.isContinuation)
        assertTrue(turn.hasEnded)
    }

    @Test
    fun `only the newest turn counts, and a message sent into it belongs to it`() {
        val turn =
            latest {
                prompt("u6", "failed").failure("u6").answer()
                prompt("u7", "running").answer().prompt("u8", status = null, steers = "u7").answer()
            }
        assertEquals("u7", turn.id)
        assertEquals(emptyList(), turn.notices)
        assertFalse(turn.hasEnded)
    }

    @Test
    fun `a turn that began on an earlier page is known by its opening`() {
        val chat = chat { prompt("u7", "failed").answer().prompt("u8", status = null, steers = "u7").failure() }
        val turn = assertNotNull(TurnRecord.latest(chat.withoutOpening))
        assertEquals("u7", turn.id)
        assertEquals(ServerValue.Known(TurnStatus.Failed), turn.status)
        assertEquals(1, turn.notices.size)
        assertNull(TurnRecord.latest(chat.withoutOpening.copy(opening = null)), "nothing says which turn it is")
        assertNull(TurnRecord.latest(chat().transcript))
    }

    @Test
    fun `a failure keeps what the server vouches for`() {
        val notice =
            notices {
                val cloud = provider("rate-limited", ""","retryAt":1798297200000,"loginRequiredFrom":"creator"""")
                prompt("u7", "failed").failure(cloud = cloud, message = "Try again later.", code = "rate-limited")
            }.single()
        val cause =
            TurnNotice.Cause.Provider(
                ServerValue.Known(AgentId.Claude),
                ServerValue.Known(TurnNotice.Reason.RateLimited),
                ServerValue.Known(TurnNotice.LoginRequiredFrom.Creator),
            )
        assertTrue(notice.isFailure)
        assertEquals("rate-limited", notice.code)
        assertEquals("Try again later.", notice.message)
        assertEquals(cause, notice.cause)
        assertEquals(at(1_798_297_200_000), notice.retryAt)
        assertFalse(notice.isPast)
    }

    @Test
    fun `values of a newer server are kept as sent`() {
        val turn =
            latest {
                prompt("u7", "paused", stopReason = "out_of_cookies", agent = "grok")
                failure(cloud = """{"source":"provider","provider":"grok","reason":"moon-phase","retryAt":"soon"}""")
                failure(cloud = """{"source":"weather","reason":"rain"}""")
            }
        assertEquals(ServerValue.Unknown("paused"), turn.status)
        assertEquals(ServerValue.Unknown("out_of_cookies"), turn.stopReason)
        assertEquals(ServerValue.Unknown("grok"), turn.agent)
        assertFalse(turn.hasEnded)
        val (provider, weather) = turn.notices
        val cause = TurnNotice.Cause.Provider(ServerValue.Unknown("grok"), ServerValue.Unknown("moon-phase"), null)
        assertEquals(cause, provider.cause)
        assertNull(provider.retryAt)
        assertNull(weather.cause)
    }

    @Test
    fun `what can't be read is left out and hides nothing else`() {
        val turn =
            latest {
                val summary = """{"status":7,"stopReason":["end_turn"],"endedAt":"later","agentId":null,"run":"fast"}"""
                row("u7", "text", """{"role":"user","text":"Hi","turnSummary":$summary}""")
                for (payload in listOf("", "null", "[]", "\"text\"", "{", "{}", """{"severity":"error"}""")) {
                    row("broken-$now", "error_notice", payload)
                    row("tool-$now", "tool", payload)
                    row("text-$now", "text", payload)
                }
                row("n1", "error_notice", """{"severity":"error","message":"No"}""")
                row("n2", "error_notice", """{"severity":"error","message":"No","recoverable":"false"}""")
                row("n3", "error_notice", """{"severity":"fatal","message":"No","recoverable":false}""")
                row("n4", "error_notice", """{"severity":"error","message":{"text":"No"},"recoverable":false}""")
                row("n5", "error_notice", """{"severity":"error","message":"Yes","recoverable":false,"cloud":"down"}""")
            }
        assertEquals("u7", turn.id)
        assertNull(turn.status)
        assertNull(turn.stopReason)
        assertNull(turn.endedAt)
        assertNull(turn.agent)
        assertNull(turn.model)
        assertEquals(listOf("Yes"), turn.notices.map { it.message })
    }

    @Test
    fun `a message without a record, or with a broken one, is still a turn`() {
        for (payload in listOf(
            """{"role":"user","text":"Hi"}""",
            """{ "role" : "user" }""",
            """{"role":"user","turnSummary":[]}""",
        )) {
            val turn = latest { prompt("u6", "failed").failure("u6").row("u7", "text", payload) }
            assertEquals("u7", turn.id)
            assertNull(turn.status)
            assertEquals(emptyList(), turn.notices)
        }
    }

    @Test
    fun `an agent that writes the word user begins no turn`() {
        val turn = latest { prompt("u7").answer("""The role is \"user\".""", extra = ""","phase":"user"""") }
        assertEquals("u7", turn.id)
    }

    @Test
    fun `only the messages of a person have a record`() {
        val rows = chat { prompt("u7").answer() }.transcript.messages
        assertNotNull(TurnRecord.of(rows[0], rows.drop(1)))
        assertNull(TurnRecord.of(rows[1], emptyList()))
        assertNull(TurnRecord.of(Message(0, "u1", "text", "\"user\"", 0), emptyList()))
    }

    @Test
    fun `notices of other turns, of helpers and for the logs don't count`() {
        assertEquals(emptyList(), notices { prompt("u7", "failed").failure("u6") })
        assertEquals(emptyList(), notices { prompt("u7", "failed").failure(extra = ""","turnId":"u6"""") })
        assertEquals(emptyList(), notices { prompt("u7", "failed").failure(extra = ""","parentToolId":"task-1"""") })
        assertEquals(emptyList(), notices { prompt("u7", "failed").failure(extra = ""","display":"quiet"""") })
        assertEquals(1, notices { prompt("u7", "failed").failure(extra = ""","turnId":"u7","parentToolId":""""") }.size)
    }

    @Test
    fun `a failure is past once the agent works on, but not by bookkeeping`() {
        fun isPast(after: TroubledChat.() -> Unit) =
            notices { prompt("u7", "running").answer().failure().after() }.first().isPast

        assertFalse(isPast {})
        assertTrue(isPast { answer("Going on.") })
        assertTrue(isPast { answer("Hm.", role = "thought") })
        assertTrue(isPast { answer("", role = "thought", extra = ""","redacted":true""") })
        assertTrue(isPast { tool() })
        assertTrue(isPast { tool(status = "in_progress", extra = "") })
        assertTrue(isPast { warning("claude-background-recovered", "Claude continued successfully.") })

        assertFalse(isPast { answer("  ") }, "nothing was said")
        assertFalse(isPast { answer(role = "system") })
        assertFalse(isPast { answer(extra = ""","turnId":"u6"""") }, "of an earlier turn")
        assertFalse(isPast { answer(extra = ""","parentToolId":"task-1"""") }, "of a helper")
        assertFalse(isPast { answer(extra = ""","display":"quiet"""") })
        assertFalse(isPast { answer(extra = ""","retracted":true""") })
        assertFalse(isPast { answer(extra = ""","resumeBoundary":true""") })
        assertFalse(isPast { answer(extra = ""","wakeupNotice":{"source":"timer"}""") })
        assertFalse(isPast { answer(extra = ""","modelFallback":{"provider":"claude","toModel":"opus"}""") })
        assertFalse(isPast { answer(extra = ""","messageId":"claude-feedback-1"""") })
        assertFalse(isPast { tool(extra = "") }, "a result that came late")
        assertFalse(isPast { tool("compaction", "in_progress") })
        assertFalse(isPast { tool("background_task") })
        assertFalse(isPast { prompt("u8", status = null, steers = "u7") }, "the person wrote")
        assertFalse(isPast { retry() })
    }

    @Test
    fun `making room is read by its kind and state, never by its title`() {
        val turn =
            latest {
                prompt("u7", "running")
                tool("compaction", "pending").tool("compaction", "in_progress").tool("compaction", "completed")
                tool("compaction", "failed", ""","rawOutput":{"error":" Not enough messages to compact. "}""")
                tool("compaction", "failed", ""","rawOutput":"broken"""")
                tool("compaction", "paused").tool("compaction", extra = ""","parentToolId":"task-1"""")
                tool("compaction", extra = ""","turnId":"u6"""")
                tool("execute", extra = ""","rawInput":{"command":"echo \"compaction\""}""")
                tool("execute", extra = ""","rawInput":{"toolKind":"compaction"}""")
            }
        val states = turn.compactions.map { it.state to it.error }
        assertEquals(
            listOf(
                Compaction.State.Running to null,
                Compaction.State.Running to null,
                Compaction.State.Done to null,
                Compaction.State.Failed to "Not enough messages to compact.",
                Compaction.State.Failed to null,
            ),
            states,
        )
        val rows = chat { prompt("u7").tool("compaction").tool() }.transcript.messages
        assertEquals(listOf(null, Compaction.State.Done, null), rows.map { Compaction.of(it)?.state })
    }

    @Test
    fun `a turn that goes on with an interrupted one is marked by the words the Mac sent`() {
        val words =
            "Continue the interrupted request below. Check the current state and preserve completed work; " +
                """do not repeat completed actions.\n\nOriginal request:\nFix the tests"""
        val hidden = latest { row("u7", "text", """{"role":"user","text":"Continue","retryText":"$words"}""") }
        assertTrue(hidden.isContinuation)
        assertTrue(latest { row("u7", "text", """{"role":"user","text":"Context\n$words"}""") }.isContinuation)
        assertFalse(latest { row("u7", "text", """{"role":"user","text":"Continue"}""") }.isContinuation)
    }

    @Test
    fun `a tool says which one it is and whether a sign-in helps`() {
        val (wait, refused) =
            notices {
                prompt("u7", "running")
                signIn("mcp-sign-in-wait").signIn("mcp-tool-call", reason = "sign-in-refused")
            }
        assertEquals(TurnNotice.Cause.Tool(LINEAR, needsSignIn = true), wait.cause)
        assertEquals(TurnNotice.Cause.Tool(LINEAR, needsSignIn = false), refused.cause)
        assertFalse(wait.isFailure)
    }

    @Test
    fun `a huge turn is read`() {
        val turn =
            latest {
                prompt("u7", "failed")
                repeat(3_000) { tool(extra = ""","rawOutput":"${"x".repeat(500)}"""") }
                failure(message = "x".repeat(100_000))
            }
        assertEquals(1, turn.notices.size)
        assertFalse(turn.notices.single().isPast)
    }
}
