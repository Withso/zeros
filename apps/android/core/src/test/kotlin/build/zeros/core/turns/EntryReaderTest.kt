package build.zeros.core.turns

import build.zeros.core.chat.Message
import build.zeros.core.chat.TurnOpening
import build.zeros.core.composer.written
import build.zeros.core.turns.SavedRows.START
import build.zeros.core.turns.SavedRows.message
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The rules are those of `agent-messages.ts` in the shared protocol for rows from the cloud. */
class EntryReaderTest {
    private fun entry(fields: String): Entry = entryOf(message("""{"id":"row-1","createdAt":$START,$fields}"""))

    private fun person(fields: String): Entry.Person =
        assertIs<Entry.Person>(entry(""""kind":"text","role":"user",$fields"""))

    private fun words(fields: String): Entry.Words = assertIs<Entry.Words>(entry(""""kind":"text",$fields"""))

    @Test
    fun `what a person wrote comes with the names of files and with the pictures`() {
        // The parts are those of the message field on the Mac.
        val asked =
            person(
                """
                "text":"use @App/Row.swift here",
                "segments":[
                  {"type":"text","text":"use "},
                  {"type":"mention","label":"Row.swift","path":"App/Row.swift","kind":"file"},
                  {"type":"text","text":" here "},
                  {"type":"attachment","name":"menu.png","mimeType":"image/png","kind":"image","size":48210,
                   "thumbnailUri":"data:image/png;base64,AAAA","diskPath":".context/menu.png","attachmentId":"att-1"}
                ],
                "attachments":[{"name":"menu.png","mimeType":"image/png","kind":"image"}]
                """,
            )

        assertEquals("use Row.swift here", asked.text)
        assertEquals("App/Row.swift", (asked.names.single().pill as build.zeros.core.composer.Pill.File).path)
        assertEquals(4, asked.names.single().start)
        val bubble = Asked("row-1", asked.text, START, names = asked.names)
        assertEquals("use App/Row.swift here", bubble.plain)
        assertEquals("use `App/Row.swift` here", bubble.editable.written)
        assertTrue(person(""""text":"use Row.swift #412 /review here"""").names.isEmpty())
        assertEquals(
            listOf(
                Attachment(
                    name = "menu.png",
                    mimeType = "image/png",
                    kind = Attachment.Kind.Image,
                    size = 48210,
                    thumbnail = "data:image/png;base64,AAAA",
                    path = ".context/menu.png",
                    attachmentId = "att-1",
                ),
            ),
            asked.attachments,
        )
        assertTrue(asked.isReadable)
        assertNull(asked.joins)
    }

    @Test
    fun `a message that Zeros wrote for the agent says so`() {
        val note =
            """{"chatId":"c","title":"Tests","agentId":"claude","link":"zeros://chat/c","event":"done"}"""
        assertTrue(person(""""text":"Done.","localNote":$note""").isNote)
        assertEquals(false, person(""""text":"Done."""").isNote)
    }

    @Test
    fun `only a person's own words that began a turn can be changed`() {
        val chat = """{"chatId":"c","title":"Tests","agentId":"claude","link":"zeros://chat/c"}"""
        assertTrue(person(""""text":"go"""").canChange)
        assertTrue(person(""""text":"go","autoAction":"","localFrom":null""").canChange)
        assertFalse(person(""""text":"Create a PR","autoAction":"create-pr"""").canChange)
        assertFalse(person(""""text":"Something new","autoAction":"from-a-newer-version"""").canChange)
        assertFalse(person(""""text":"Look at this","localFrom":$chat""").canChange)
        assertFalse(person(""""text":"and that","steeredTurnId":"turn-1"""").canChange)
        assertFalse(person(""""text":"Done.","localNote":$chat""").canChange)
    }

    @Test
    fun `a message from another chat has its title, also a blank one`() {
        fun from(title: String) =
            person(""""text":"Look","localFrom":{"chatId":"c","title":"$title","agentId":null,"link":"l"}""").from

        assertEquals("Tests", from("Tests"))
        assertEquals("", from(""))
        assertNull(person(""""text":"Look"""").from)
    }

    @Test
    fun `a pull request action says what it is before the words that went with it`() {
        val draft =
            """
            "segments":[{"type":"text","text":"keep "},
              {"type":"mention","label":"Row.swift","path":"App/Row.swift","kind":"file"},
              {"type":"text","text":" small\n"}]
            """

        fun words(
            action: String,
            parts: String = draft,
        ) = person(""""text":"Create a PR","retryText":"The whole brief","autoAction":"$action",$parts""").text

        for (action in listOf("create-pr", "create-draft-pr", "resolve", "commit-and-push", "update-branch")) {
            assertEquals("Create a PR\n\nkeep Row.swift small", words(action))
        }
        assertEquals("Create a PR", words("create-pr", """"segments":[]"""))
        val picture = """"segments":[{"type":"attachment","name":"a.png","mimeType":"image/png","kind":"image"}]"""
        assertEquals("Create a PR", words("create-pr", picture))
        assertEquals("keep Row.swift small", words("design-sync"), "its text is no name for its parts")
        assertEquals("keep Row.swift small", person(""""text":"keep @App/Row.swift small",$draft""").text)
    }

    @Test
    fun attachmentSegmentsAloneDoNotReplaceTheWords() {
        val asked =
            person(
                """
            "text":"Review the draft",
            "segments":[{"type":"attachment","name":"image.png","mimeType":"image/png","kind":"image"}]
            """,
            )
        assertEquals("Review the draft", asked.text)
    }

    @Test
    fun `an older message has its files beside its text`() {
        val asked =
            person(
                """
                "text":"follow these\n","steeredTurnId":"turn-1",
                "attachments":[
                  {"name":"rules.md","mimeType":"text/markdown","kind":"text",
                   "thumbnailUri":"https://example.com/a.png"}
                ]
                """,
            )

        assertEquals("follow these", asked.text)
        assertEquals("turn-1", asked.joins)
        // Only a picture that is in the row itself. Nothing is loaded from an address in a chat.
        assertEquals(listOf(Attachment("rules.md", "text/markdown", Attachment.Kind.Text)), asked.attachments)
    }

    @Test
    fun `the end of a turn lies on the message that began it`() {
        val asked =
            person(
                """
                "text":"go","turnSummary":{"agentId":"claude","status":"completed","stopReason":"end_turn",
                "startedAt":$START,"endedAt":${START + 200_000},"files":[{"path":"a","status":"added","additions":1,"deletions":0}],"commits":[],
                "run":{"model":"claude-opus-5-6","effort":"high"},
                "usage":{"accountingVersion":2,"costKind":"estimated","inputTokens":48210,"outputTokens":6120,
                "cacheReadTokens":312400,"totalCostUsd":0.94}}
                """,
            )

        assertEquals(
            Entry.Summary(
                startedAt = START,
                endedAt = START + 200_000,
                status = "completed",
                stopReason = "end_turn",
                agent = "claude",
                model = "claude-opus-5-6",
                effort = "high",
                usage = Entry.Usage(2, "estimated", 48210, 6120, 312400, null, 0.94),
                hasChanges = true,
            ),
            asked.summary,
        )
    }

    @Test
    fun `an agent's words keep their phase and the message they belong to`() {
        val said =
            words(
                """
                "role":"agent","text":"Both files are changed.","phase":"commentary","messageId":"msg-1",
                "parentToolId":"call-7","updatedAt":${START + 5}
                """,
            )

        assertEquals("Both files are changed.", said.text)
        assertEquals("commentary", said.phase)
        assertEquals("msg-1", said.messageId)
        assertEquals("call-7", said.parent)
        assertEquals(START + 5, said.updatedAt)
        assertFalse(said.isRetracted || said.isQuiet)
    }

    @Test
    fun `older rows call the agent an assistant`() {
        assertEquals("Hello", words(""""role":"assistant","text":"Hello"""").text)
    }

    @Test
    fun `words that the agent took back are marked`() {
        assertTrue(words(""""role":"agent","text":"","retracted":true""").isRetracted)
    }

    @Test
    fun `a thought can have a kind of its own or be a text`() {
        val thinking = assertIs<Entry.Thought>(entry(""""kind":"thinking","text":"**Easing**","durationMs":4200"""))
        val older = assertIs<Entry.Thought>(entry(""""kind":"text","role":"thought","text":"","redacted":true"""))

        assertEquals("**Easing**" to 4200L, thinking.text to thinking.duration)
        assertFalse(thinking.isHidden)
        assertTrue(older.isHidden)
        assertIs<Entry.Silent>(entry(""""kind":"text","role":"thought","text":"","retracted":true"""))
    }

    @Test
    fun `a call keeps what it was asked and what came back`() {
        val call =
            SavedRows.call(
                kind = "execute",
                title = "Running pnpm test",
                fields =
                    """
                    {"nativeToolCallId":"toolu_1","rawInput":{"command":"pnpm test"},"rawOutput":"39 passed",
                    "content":[{"type":"content","content":{"type":"text","text":"39 passed"}}],"parentToolId":"call-0"}
                    """,
            )

        assertEquals("call-1", call.callId)
        assertEquals("toolu_1", call.nativeId)
        assertEquals(Entry.Call.Status.Completed, call.status)
        assertEquals("pnpm test", call.input["command"].string)
        assertEquals("39 passed", call.rawOutput.string)
        assertEquals(1, call.content.size)
        assertEquals("call-0", call.parent)
        assertEquals(START + 9_000, call.settledAt)
    }

    @Test
    fun `a call that waits or works is running`() {
        for (status in listOf("pending", "in_progress")) {
            assertEquals(Entry.Call.Status.Running, SavedRows.call("read", "Read", status = status).status)
        }
        assertEquals(Entry.Call.Status.Failed, SavedRows.call("read", "Read", status = "failed").status)
    }

    @Test
    fun `an input that is no object is kept as it is`() {
        val call = SavedRows.call("read", "Read notebook", """{"rawInput":"notebook.md","rawOutput":null}""")

        assertTrue(call.input.isEmpty())
        assertEquals("notebook.md", call.rawInput.string)
        assertNull(call.rawOutput)
    }

    @Test
    fun `a change of the mode says who made it`() {
        val fields = """"kind":"mode_switch","axis":"phase","from":"default","to":"plan""""

        assertEquals(
            Entry.Switch("row-1", START, "phase", "default", "plan", isByPerson = true),
            entry("""$fields,"source":"user""""),
        )
        assertFalse(assertIs<Entry.Switch>(entry("""$fields,"source":"agent"""")).isByPerson)
    }

    @Test
    fun `a notice keeps its code, and one for the log alone is silent`() {
        val fields = """"kind":"error_notice","severity":"error","recoverable":false,"message":"No connection""""

        assertEquals(
            Entry.Notice("row-1", START, null, "disconnected", "No connection"),
            entry("""$fields,"code":"disconnected""""),
        )
        assertIs<Entry.Silent>(entry("""$fields,"display":"quiet""""))
        assertIs<Entry.Silent>(entry("""$fields,"code":"mcp_startup_status""""))
    }

    @Test
    fun `advice that older versions saved without a mark is silent`() {
        fun notice(id: String) =
            """{"id":"$id","kind":"error_notice","createdAt":$START,"severity":"warning","recoverable":true,
            "message":"Codex deprecationNotice: old flag"}"""

        assertIs<Entry.Silent>(
            entryOf(message(notice("notice-t1-deprecationNotice-3"), id = "notice-t1-deprecationNotice-3")),
        )
        assertIs<Entry.Notice>(entryOf(message(notice("notice-t1-error-3"), id = "notice-t1-error-3")))
    }

    @Test
    fun `bookkeeping of an agent's program is quiet`() {
        assertTrue(words(""""role":"agent","text":"Model switched","display":"quiet"""").isQuiet)
        assertTrue(
            words(
                """"role":"agent","phase":"commentary","parentToolId":"c","text":"Subagent details were truncated."""",
            ).isQuiet,
        )
        assertTrue(
            words(
                """
                "role":"agent","phase":"commentary","messageId":"claude-feedback-1",
                "text":"Claude plugin installation finished."
                """,
            ).isQuiet,
        )
        // The same words from the agent itself are its words.
        assertFalse(
            words(""""role":"agent","phase":"commentary","text":"Claude plugin installation finished."""").isQuiet,
        )
    }

    @Test
    fun `a hook that only ran is quiet, and one that stopped something is not`() {
        fun hook(status: String) =
            SavedRows.call(
                kind = "other",
                title = "Hook · preToolUse",
                fields = """{"rawInput":{"eventName":"preToolUse"},"rawOutput":{"status":"$status"}}""",
            )

        assertTrue(hook("completed").isQuiet)
        assertFalse(hook("blocked").isQuiet)
    }

    @Test
    fun `another model that Claude refused for is told, any other change of the model in one answer is not`() {
        fun fallback(reason: String) =
            words(
                """
                "role":"agent","text":"Continued with Sonnet",
                "modelFallback":{"provider":"claude","toModel":"claude-sonnet-5","scope":"local","reason":"$reason"}
                """,
            )

        assertTrue(fallback("overloaded").isQuiet)
        assertFalse(fallback("refusal").isQuiet)
    }

    @Test
    fun `the marks of a helper and of a chat that was rebuilt say nothing`() {
        assertIs<Entry.Silent>(
            entry(""""kind":"subagent","marker":"start","subagentId":"a","parentToolId":"call-1""""),
        )
        assertIs<Entry.Silent>(entry(""""kind":"text","role":"agent","text":"Continuing","resumeBoundary":true"""))
    }

    @Test
    fun `an old question becomes a call with its answers`() {
        val fields =
            """
            "kind":"question","source":"native_tool","blocking":true,"questions":[
              {"id":"q1","prompt":"Which loader?","inputType":"choice","options":[
                {"id":"a","label":"The stream"},{"id":"b","label":"The ring"}],
               "answer":{"selectedOptionIds":["a"],"freeText":"but slower"}}]
            """

        val step = assertIs<Entry.Call>(entry(fields)).toStep(isTurnRunning = false)

        assertEquals(Step.Kind.Question, step?.kind)
        assertEquals(Step.Result.Reply(Step.Result.How.Answered), step?.result)
        assertEquals(listOf(Box.Answers(listOf(Answer("Which loader?", "The stream, but slower")))), step?.boxes)
        // Its call is in the chat too, and shows it.
        assertIs<Entry.Silent>(entry("""$fields,"toolCallId":"call-1""""))
    }

    @Test
    fun `an old question that nobody answered waits as long as the turn does`() {
        val question =
            entry(
                """
                "kind":"question","source":"native_tool","blocking":true,
                "questions":[{"id":"q1","prompt":"Which loader?","inputType":"text"}]
                """,
            )

        assertEquals(Step.State.Running, assertIs<Entry.Call>(question).toStep(isTurnRunning = true)?.state)
        assertEquals(Step.State.Stopped, assertIs<Entry.Call>(question).toStep(isTurnRunning = false)?.state)
    }

    @Test
    fun `a field of the wrong form makes a row unknown`() {
        val broken =
            listOf(
                """"kind":"text","role":"agent"""",
                """"kind":"text","role":"robot","text":"a"""",
                """"kind":"text","role":"agent","text":"a","display":"loud"""",
                """"kind":"text","role":"agent","text":"a","attachments":[{"name":"a.png"}]""",
                """"kind":"text","role":"agent","text":"a","segments":[{"type":"table"}]""",
                """"kind":"text","role":"agent","text":"a","updatedAt":"now"""",
                """"kind":"thinking"""",
                """"kind":"tool","title":"Read","toolCallId":"c","status":"done"""",
                """"kind":"tool","title":"Read","status":"completed"""",
                """"kind":"tool","title":"Read","toolCallId":"c","status":"completed","content":[{"type":"video"}]""",
                """"kind":"tool","title":"Ask","toolCallId":"c","status":"completed",
                    "rawOutput":{"zerosQuestion":{"outcome":"maybe"}}""",
                """"kind":"mode_switch","axis":"color","from":"a","to":"b","source":"user"""",
                """"kind":"error_notice","message":"a","severity":"fatal","recoverable":true""",
                """"kind":"question","questions":[{"id":"q"}],"source":"native_tool","blocking":true""",
                """"kind":"hologram"""",
                """"kind":"unknown","rawPayload":{"kind":"hologram"}""",
                """"kind":"unknown","rawPayload":{},"userTurn":{"steeredTurnId":7}""",
            )

        for (fields in broken) assertEquals(Entry.Unknown("row-1", START, null), entry(fields), fields)
    }

    @Test
    fun `null is as good as an absent field`() {
        val said =
            words(
                """
                "role":"agent","text":"a","attachments":null,"segments":null,"modelFallback":null,
                "updatedAt":null
                """,
            )

        assertEquals("a", said.text)
    }

    @Test
    fun `an unknown row of a helper stays with the helper`() {
        assertEquals(
            Entry.Unknown("row-1", START, "call-1"),
            entry(""""kind":"hologram","parentToolId":"call-1""""),
        )
    }

    @Test
    fun `a broken message of a person still begins a turn`() {
        val broken = person(""""text":17,"steeredTurnId":"turn-1"""")

        assertFalse(broken.isReadable)
        assertEquals("", broken.text)
        assertEquals("turn-1", broken.joins)

        val givenUp = entry(""""kind":"unknown","rawPayload":{},"userTurn":{"steeredTurnId":"turn-2"}""")
        assertEquals("turn-2", assertIs<Entry.Person>(givenUp).joins)
    }

    @Test
    fun `a row that names another row or another kind is unknown`() {
        val payload = """{"id":"row-1","kind":"text","role":"user","text":"a","createdAt":$START}"""

        assertIs<Entry.Unknown>(entryOf(message(payload, id = "row-2")))
        assertIs<Entry.Unknown>(entryOf(message(payload, kind = "tool")))
        assertIs<Entry.Person>(entryOf(message(payload, kind = "")))
    }

    @Test
    fun `no payload can break the app`() {
        val deep = "[".repeat(20_000) + "]".repeat(20_000)
        val payloads =
            listOf(
                "",
                "null",
                "hello",
                "[]",
                "{",
                "\"text\"",
                "{\"id\":",
                deep,
                """{"id":"row-1","kind":{},"createdAt":[]}""",
            )

        for (payload in payloads) {
            val entry = entryOf(Message(index = 0, id = "row-1", kind = "text", payload = payload, createdAt = 7))
            assertEquals(Entry.Unknown("row-1", 7, null), entry, payload.take(20))
        }
    }

    @Test
    fun `the message that began a turn reads the same outside of its page`() {
        val payload = """{"id":"row-1","kind":"text","role":"user","text":"check the rows","createdAt":$START}"""

        assertEquals(entryOf(message(payload)), entryOf(TurnOpening("row-1", "text", payload, START)))
    }
}
