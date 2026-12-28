package build.zeros.core.asks

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.asks.Approval.Action
import build.zeros.core.asks.Approval.Kind
import build.zeros.core.asks.Approval.Value
import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Zeros itself asks for a tool that is set to Ask, for every agent. */
internal const val TOOL_ASK = """
    {"sessionId":"exec-1","executionId":"exec-1","toolCall":{"toolCallId":"mcp-ask:5d","title":"create_issue","kind":
    "other","status":"pending","rawInput":{"title":"Crash on start","team":"iOS","points":3,"labels":["bug"]}},
    "options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},{"optionId":"allow_always","name":
    "Always allow","kind":"allow_always"},{"optionId":"deny","name":"Deny","kind":"reject_once"}],"title":
    "Linear wants to create an issue","contextItems":["create_issue","Can make changes"],"useOptionNames":true,
    "allowLocalPolicies":false,"mcpTool":{"server":"Linear","tool":"create_issue","readOnly":false,"origin":
    "https://mcp.linear.app","account":"ada@acme.example"}}
"""

class ApprovalTest {
    private fun approval(frame: JsonObject) = assertIs<Approval>(Frames.asked(frame).ask)

    private fun approval(request: String) = approval(Frames.permission(request))

    private fun sent(
        frame: JsonObject,
        choice: Approval.Choice,
    ): String? {
        val asked = Frames.asked(frame)
        return asked.route?.response(asked.ask, Answer.Choose(choice))?.toString()
    }

    private fun selected(id: String) = """{"outcome":{"outcome":"selected","optionId":"$id"}}"""

    @Test
    fun aMaskedInputCannotCreateAnApprovalKey() {
        for (marker in listOf("[redacted]", "[REDACTED]", "<redacted>", "[omitted]", "[truncated]")) {
            val input = """{"command":"pnpm test","env":{"value":"$marker"}}"""
            val approval = approval(Frames.claude("Bash", input))
            assertNull(approval.chatCommand)
            assertTrue(approval.lasting.none { it.optionId == "allow_always" })
        }
    }

    @Test
    fun `a command of Claude, with every way to say yes`() {
        val frame = Frames.claude("Bash", """{"command":"pnpm test","description":"Run the tests"}""")
        val approval = approval(frame)
        assertEquals("permission:2b7e", approval.id)
        assertEquals("exec-1", approval.executionId)
        assertEquals(Action.Command("pnpm test", "Run the tests", folder = null), approval.action)
        assertNull(approval.title)
        assertFalse(approval.isExplicit)
        assertEquals(listOf("allow_once", "allow_always", "allow_project"), approval.choices.map { it.optionId })
        assertEquals("allow_once", approval.once?.optionId)
        assertEquals("reject_once", approval.deny.optionId)
        assertEquals(listOf("allow_always", "allow_project"), approval.lasting.map { it.optionId })
        for (choice in approval.choices + approval.deny) {
            assertEquals(selected(choice.optionId.orEmpty()), sent(frame, choice))
        }
        assertNull(sent(frame, Approval.Choice("acceptForSession", null, ServerValue.Known(Kind.Always), true)))
    }

    @Test
    fun `a command of Codex keeps the names of its choices`() {
        val approval = approval(RealRequests.codexCommand)
        assertEquals(Action.Command("pnpm test", "Run the tests", "/work/app"), approval.action)
        assertEquals(
            listOf("Approve once", "Approve and remember command rule", "Cancel"),
            approval.choices.map { it.name },
        )
        assertEquals(listOf("acceptWithExecpolicyAmendment:1"), approval.lasting.map { it.optionId })
        assertEquals("Decline", approval.deny.name)
        assertEquals("cancel", approval.choices.single { !it.isOnce && !it.lasts }.optionId)
    }

    @Test
    fun `a list of words is quoted where one would hide`() {
        val command = assertIs<Action.Command>(approval(RealRequests.codexLegacyCommand).action)
        assertEquals("""git commit -m 'it'\''s done'""", command.command)
        val input = """{"command":["tool","a b","it's",""]}"""
        val claude = assertIs<Action.Command>(approval(Frames.claude("Bash", input)).action)
        assertEquals("""tool 'a b' 'it'\''s' ''""", claude.command)
    }

    @Test
    fun `what an organization wants approved by a person takes only once and no`() {
        val approval = approval(RealRequests.codexHumanCommand)
        assertTrue(approval.isExplicit)
        assertEquals("Your organization requires your approval for this command", approval.title)
        assertEquals(listOf("accept"), approval.choices.map { it.optionId })
        assertEquals("No", approval.deny.name)
        val always = """{"optionId":"always","name":"Always","kind":"allow_always"},{"optionId":"decline""""
        val wider = changed(RealRequests.codexHumanCommand, """{"optionId":"decline"""", always)
        assertEquals(emptyList(), approval(wider).lasting)
        val offered = changed(wider, "{", """{"offersAlways":true,""")
        assertEquals(listOf("always"), approval(offered).lasting.map { it.optionId })
    }

    @Test
    fun `input for a command that runs, and an approval without a yes`() {
        val input = assertIs<Action.Other>(approval(RealRequests.codexInput).action)
        assertEquals("Send input to running terminal", input.name)
        assertEquals(emptyList(), input.values)

        val unsupported = approval(RealRequests.codexUnsupported)
        assertEquals(emptyList(), unsupported.choices)
        assertEquals("Cancel unsupported approval", unsupported.deny.name)
        assertEquals(selected("cancel"), sent(Frames.permission(RealRequests.codexUnsupported), unsupported.deny))
    }

    @Test
    fun `without a no among the choices the server still takes one`() {
        val frame =
            Frames.permission(
                """{"executionId":"exec-1","toolCall":{"title":"Bash","rawInput":{"command":"ls"}},"options":[
                {"optionId":"a1","name":"Allow once","kind":"allow_once"},
                {"optionId":"block","name":"Deny and block example.com","kind":"reject_always"}]}""",
            )
        val approval = approval(frame)
        assertNull(approval.deny.optionId)
        assertEquals(listOf("Deny and block example.com"), approval.lasting.map { it.name })
        assertEquals("""{"outcome":{"outcome":"cancelled"}}""", sent(frame, approval.deny))
    }

    @Test
    fun `a write outside of the workspace says where, from the root`() {
        val approval = approval(RealRequests.codexOutsideWrite)
        val action = Action.OutsideWrite("/work/shared", "cp a ..\u002Fshared/a", "Share the report", "/work/app")
        assertEquals(action, approval.action)
        assertEquals("Do you want to allow write access outside the workspace?", approval.title)
        assertEquals(emptyList(), approval.extras, "the folder is already said")

        val mixed = approval(RealRequests.codexMixed)
        assertIs<Action.Command>(mixed.action)
        assertEquals(listOf("Read · /etc", "Write · /work/shared"), mixed.extras)
    }

    @Test
    fun `a host to reach, with what else its answer decides`() {
        val approval = approval(RealRequests.codexNetwork)
        val command = "curl https://api.example.com"
        assertEquals(Action.Network("api.example.com", "https", command, null, "/work/app"), approval.action)
        assertEquals(emptyList(), approval.extras)
        assertEquals(
            listOf("Approve and allow api.example.com", "Deny and block api.example.com"),
            approval.lasting.map { it.name },
        )
        assertEquals("decline", approval.deny.optionId)

        val onlySaid = changed(RealRequests.codexNetwork, """"networkApprovalContext":""", """"x":""")
        assertEquals(approval.action, approval(onlySaid).action)
    }

    @Test
    fun `wider permissions are no plan and show what is asked`() {
        val action = assertIs<Action.Other>(approval(RealRequests.codexPermissions).action)
        assertEquals("Permission: Read the docs", action.name)
        assertEquals("Read the docs", action.reason)
        assertEquals(listOf(Value("permissions", """{"network":{"enabled":true}}""")), action.values)
    }

    @Test
    fun `a connected tool of any agent, with its values`() {
        for (agent in listOf("claude", "codex", "cursor")) {
            val approval = approval(Frames.permission(TOOL_ASK, agent))
            assertEquals("Linear wants to create an issue", approval.title)
            val values =
                listOf(
                    Value("title", "Crash on start"),
                    Value("team", "iOS"),
                    Value("points", "3"),
                    Value("labels", """["bug"]"""),
                )
            val origin = "https://mcp.linear.app"
            assertEquals(
                Action.Tool("Linear", "create_issue", true, "ada@acme.example", origin, values, about = null),
                approval.action,
            )
            assertEquals(listOf("allow_always"), approval.lasting.map { it.optionId }, "Zeros itself remembers this")
            assertEquals("deny", approval.deny.optionId)
        }
        val reads = approval(changed(TOOL_ASK, """"readOnly":false""", """"readOnly":true"""))
        assertEquals(false, assertIs<Action.Tool>(reads.action).canMakeChanges)
    }

    @Test
    fun `Claude asks for a connected tool itself and says less`() {
        val approval = approval(Frames.claude("mcp__linear__create_issue", """{"title":"Crash on start"}"""))
        val values = listOf(Value("title", "Crash on start"))
        assertEquals(Action.Tool("linear", "create_issue", null, null, null, values, null), approval.action)
    }

    @Test
    fun `Codex asks for a connected tool with a question that one tap answers`() {
        val frame = Frames.question(RealRequests.codexTool, "codex")
        val approval = approval(frame)
        assertEquals("question:f0f0", approval.id)
        assertEquals("Allow Linear to create an issue?", approval.title)
        val about = "Tool: Create issue\n\ntitle: Crash"
        assertEquals(Action.Tool("Linear", null, null, null, null, emptyList(), about), approval.action)
        assertEquals("Allow", approval.once?.name)
        assertEquals(listOf("Allow for this session", "Always allow"), approval.lasting.map { it.name })
        assertEquals(
            """{"outcome":{"outcome":"answered","answers":""" +
                """[{"questionId":"__zeros_confirm__","selectedOptionIds":["accept_always"]}]}}""",
            sent(frame, approval.lasting.last()),
        )
        assertEquals("""{"outcome":{"outcome":"declined"}}""", sent(frame, approval.deny))
    }

    @Test
    fun `the names of a Codex patch, and its lines once they came`() {
        val approval = approval(RealRequests.codexChanges)
        val names = listOf("src/a.ts", "src/b.ts").map { FileChange(it, FileChange.Kind.Unknown, lines = null) }
        assertEquals(Action.Changes(names, "Needs both files", "/work/shared"), approval.action)

        val known = listOf(FileChange("src/a.ts", FileChange.Kind.Edit, FileChange.patch("@@ -1 +1 @@\n-old\n+new")))
        val asked = Frames.asked(Frames.permission(RealRequests.codexChanges), mapOf("i1" to known))
        assertEquals(known + names.last(), assertIs<Action.Changes>(assertIs<Approval>(asked.ask).action).files)
    }

    @Test
    fun `a change of Claude brings its lines`() {
        val input = """{"file_path":"src/a.ts","old_string":"old","new_string":"new"}"""
        val edit = assertIs<Action.Changes>(approval(Frames.claude("Edit", input)).action)
        assertEquals(listOf("src/a.ts" to 1), edit.files.map { it.path to it.added })
        val write = """{"file_path":"src/b.ts","content":"a\nb\n"}"""
        assertEquals(2, assertIs<Action.Changes>(approval(Frames.claude("Write", write)).action).files.single().added)
    }

    @Test
    fun `reading a file isn't a change of it`() {
        val approval = approval(Frames.claude("Read", """{"file_path":"/etc/hosts"}"""))
        assertEquals(Action.Other("Read", null, null, listOf(Value("file_path", "/etc/hosts"))), approval.action)
    }

    @Test
    fun `a tool nobody knows shows its name and values`() {
        val input = """{"description":"Look it up","url":"https://zeros.build","deep":{"a":[1]}}"""
        val action = assertIs<Action.Other>(approval(Frames.claude("WebFetch", input)).action)
        assertEquals("Look it up", action.reason)
        assertEquals(listOf(Value("url", "https://zeros.build"), Value("deep", """{"a":[1]}""")), action.values)
    }

    @Test
    fun `a choice of a new kind keeps the server's words and isn't taken for a yes`() {
        val request = changed(RealRequests.codexInput, """"kind":"reject_once"""", """"kind":"allow_for_a_day"""")
        val choice = approval(request).choices.last()
        assertEquals(ServerValue.Unknown("allow_for_a_day"), choice.kind)
        assertFalse(choice.isOnce || choice.lasts)
        assertEquals("Decline", choice.name)
        assertNull(approval(request).deny.optionId)
    }

    @Test
    fun `what was decided by itself is never asked`() {
        val decided = changed(RealRequests.codexCommand, "{", """{"autoResolution":"allow_once",""")
        assertNull(Frames.read(Frames.permission(decided)))
    }

    @Test
    fun `without a choice or a run it can't be answered`() {
        val without = changed(RealRequests.codexUnsupported, """"optionId":"cancel"""", """"id":"cancel"""")
        val homeless = changed(RealRequests.codexCommand, """"sessionId":"exec-1"""", """"sessionId":null""")
        for ((request, title) in listOf(without to "Run: ls", homeless to "Run: pnpm test")) {
            val asked = Frames.asked(Frames.permission(request))
            assertEquals(title, assertIs<Unknown>(asked.ask).title)
            assertNull(asked.route)
            assertEquals(ServerValue.Known(AgentId.Codex), asked.ask.agent)
        }
    }

    @Test
    fun `what belongs to another session is skipped`() {
        assertNull(Frames.read(Frames.permission(RealRequests.codexCommand, chat = "chat-2")))
        assertNull(Frames.read(Frames.question(RealRequests.codexQuestions, chat = "chat-2")))
        assertNull(Frames.read(json("""{"type":"SOMETHING_NEW","chatId":"$CHAT"}""")))
        assertNull(Frames.read(JsonObject(emptyMap())))
    }

    @Test
    fun `nothing the server could change makes a frame unreadable`() {
        val questions =
            with(RealRequests) {
                listOf(claudeQuestions, codexQuestions, form, formWithoutFields, unsupportedForm, signInPage, codexTool)
            }
        val permissions =
            with(RealRequests) {
                listOf(
                    codexCommand,
                    codexLegacyCommand,
                    codexHumanCommand,
                    codexInput,
                    codexUnsupported,
                    codexChanges,
                ) +
                    listOf(codexOutsideWrite, codexMixed, codexNetwork, codexPermissions, TOOL_ASK)
            }
        val steps =
            listOf(
                Frames.step(
                    "i1",
                    """"rawInput":{"changes":[{"path":"a","kind":{"type":"update","move_path":"b"},"diff":
                    "@@ -1,2 +1 @@\n-old\n+new"}]},"status":"pending","rawOutput":{"zerosPlanReview":"2b7e"}""",
                ),
                Frames.step(
                    "i1",
                    """"rawOutput":{"zerosQuestion":{"outcome":"skipped","summary":"Dismissed after"}}""",
                ),
                Frames.step("i1", """"rawOutput":{"zerosInputDismissal":"dismissed when the turn stopped"}"""),
                json(
                    """{"type":"AGENT_QUESTION_SETTLED","chatId":"$CHAT","questionId":"q","outcome":{"outcome":"a"}}""",
                ),
                json("""{"type":"AGENT_PERMISSION_SETTLED","chatId":"$CHAT","permissionId":"p"}"""),
                json("""{"type":"ENGINE_READY","capabilities":["plan-review-v1"]}"""),
            )
        val edits =
            listOf(
                Frames.claude("Edit", """{"file_path":"a","old_string":"b","new_string":"c","replace_all":true}"""),
                Frames.claude("MultiEdit", """{"file_path":"a","edits":[{"old_string":"b","new_string":"c"}]}"""),
                Frames.claude("NotebookEdit", """{"notebook_path":"a","new_source":"b","edit_mode":"insert"}"""),
                Frames.plan(),
            )
        val asks = questions.map { Frames.question(it) } + permissions.map { Frames.permission(it) }
        val frames = asks + steps + edits + Frames.aside()
        var count = 0
        for (frame in frames.flatMap { Frames.broken(it) }) {
            val asked = Frames.read(frame as JsonObject)
            count++
            if (asked !is AskFrame.Asked) continue
            // Whatever is shown as something to answer can be waved away or refused, and has an address.
            val no =
                when (val ask = asked.ask) {
                    is Question, is Form -> Answer.Dismiss
                    is Approval -> Answer.Choose(ask.deny)
                    is Plan -> Answer.Reject()
                    is OnlyOnMac, is Unknown -> null
                }
            assertEquals(no == null, asked.route == null, frame.toString())
            if (no != null) assertIs<JsonObject>(asked.route?.response(asked.ask, no), frame.toString())
        }
        assertTrue(count > 5_000, "only $count")
    }
}
