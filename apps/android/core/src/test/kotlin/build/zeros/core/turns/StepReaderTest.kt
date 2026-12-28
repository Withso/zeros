package build.zeros.core.turns

import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Span
import build.zeros.core.turns.SavedRows.START
import build.zeros.core.turns.SavedRows.call
import build.zeros.core.turns.SavedRows.step
import build.zeros.core.turns.Step.Kind
import build.zeros.core.turns.Step.Result
import build.zeros.core.turns.Step.State
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The payloads have the form that the adapters of the desktop engine give them: `claude` and
 * `claude-sdk`, `codex/app-server-translator.ts` and `cursor-sdk/translator.ts`, and their tests.
 */
class StepReaderTest {
    private fun text(words: String): String =
        """[{"type":"content","content":{"type":"text","text":${JsonPrimitive(words)}}}]"""

    /** Claude's program sends the same words as text and as the raw answer. */
    private fun claude(
        input: String,
        answer: String = "",
    ) = """{"rawInput":$input,"rawOutput":${JsonPrimitive(answer)},"content":${text(answer)}}"""

    // Commands
    @Test
    fun `permission survives command output and cannot be inferred from it`() {
        fun command(
            permission: String?,
            status: String,
        ): Step {
            val row =
                SavedRows
                    .message(
                        """{"id":"row-1","kind":"tool","toolCallId":"call","toolKind":"execute","title":"Running ls",
                "status":"$status","createdAt":$START,"rawInput":{"command":"ls"},"rawOutput":"files"}""",
                    ).copy(permission = permission?.let { SavedRows.json("""{"state":"$it"}""") })
            return assertNotNull(assertIs<Entry.Call>(entryOf(row)).toStep(true))
        }
        for (status in listOf("completed", "failed", "in_progress")) {
            val allowed = command("allowed", status)
            assertEquals(Result.Reply(Result.How.Allowed), allowed.result)
            assertEquals(Kind.Approval, allowed.kind)
            assertEquals("ls", allowed.subject)
            assertEquals(command(null, status).boxes, allowed.boxes)
            assertNull(command(null, status).result)
            assertNull(command("waiting", status).result)
        }
        assertEquals(Result.Reply(Result.How.Denied), command("denied", "failed").result)
    }

    @Test
    fun `a command that says what it does has that as its name`() {
        val fields =
            claude("""{"command":"cd apps/ios && pnpm test:ios","description":"Run the iOS tests"}""", "39 passed\n")

        val done = step("execute", "Running cd apps/ios && pnpm test:ios", fields)
        val running = step("execute", "Running cd apps/ios && pnpm test:ios", fields, status = "in_progress")

        assertEquals(Kind.Command to "Ran the iOS tests", done.kind to done.title)
        assertEquals(listOf(Box.Command("cd apps/ios && pnpm test:ios"), Box.Output("39 passed")), done.boxes)
        assertEquals(START to START + 9_000, done.startedAt to done.endedAt)
        assertEquals("Running the iOS tests", running.title)
        assertNull(running.endedAt)
    }

    @Test
    fun `any other command is named by its first line, without the shell around it`() {
        val codex =
            step(
                "execute",
                "Running /bin/zsh -lc 'pnpm lint:ios'",
                """
                {"rawInput":{"command":"/bin/zsh -lc 'pnpm lint:ios'","cwd":"/workspace"},
                "rawOutput":{"exitCode":0,"output":"No problems\n","status":"completed","durationMs":1200}}
                """,
            )
        val cursor = step("execute", "Running git add .", """{"rawInput":{"command":"git add .\ngit commit"}}""")

        assertEquals("pnpm lint:ios", codex.subject)
        assertNull(codex.title)
        assertEquals(listOf(Box.Command("pnpm lint:ios"), Box.Output("No problems")), codex.boxes)
        assertEquals("git add .", cursor.subject)
        assertEquals(listOf<Box>(Box.Command("git add .\ngit commit")), cursor.boxes)
    }

    @Test
    fun `a command shows what it printed so far`() {
        // Codex sends the log as plain text until the command is over.
        val fields = """{"rawInput":{"command":"pnpm test"},"rawOutput":"first line\nsecond line\n"}"""

        val step = step("execute", "Running pnpm test", fields, status = "in_progress")

        assertEquals(State.Running, step.state)
        assertEquals(Box.Output("first line\nsecond line"), step.boxes.last())
    }

    @Test
    fun `a failed command shows the reason and how it ended`() {
        val error = "ActivityLead.swift:59\nerror: variable “waiting” was never used"
        val claude =
            step(
                "execute",
                "Running pnpm lint:ios",
                claude("""{"command":"pnpm lint:ios","description":"Run the lint check"}""", "Exit code 1\n$error"),
                status = "failed",
            )
        val codex =
            step(
                "execute",
                "Running pnpm lint:ios",
                """
                {"rawInput":{"command":"pnpm lint:ios"},"settledAt":${START + 60_000},
                "rawOutput":{"exitCode":1,"output":${JsonPrimitive(error)},"status":"failed","durationMs":62000}}
                """,
                status = "failed",
            )
        val cursor =
            step(
                "execute",
                "Running pnpm lint:ios",
                """
                {"rawInput":{"command":"pnpm lint:ios"},"rawOutput":{"status":"success","value":
                {"exitCode":1,"stdout":"Started","stderr":"Permission denied","executionTime":300}}}
                """,
                status = "failed",
            )

        assertEquals("Ran the lint check" to State.Failed, claude.title to claude.state)
        assertEquals(listOf(Box.Command("pnpm lint:ios"), Box.Error("$error\n\nexit 1 after 9s")), claude.boxes)
        assertEquals(Box.Error("$error\n\nexit 1 after 1m 02s"), codex.boxes.last())
        assertEquals(Box.Error("Started\nPermission denied\n\nexit 1"), cursor.boxes.last())
    }

    @Test
    fun `a step that failed without a word has no reason to show`() {
        val step = step("execute", "Running false", """{"rawInput":{"command":"false"}}""", status = "failed")

        assertEquals(listOf<Box>(Box.Command("false")), step.boxes)
    }

    @Test
    fun `a call without an end has stopped when its turn is over`() {
        val fields = """{"rawInput":{"command":"pnpm dev"}}"""

        assertEquals(State.Running, step("execute", "Running pnpm dev", fields, "in_progress").state)
        assertEquals(State.Stopped, step("execute", "Running pnpm dev", fields, "in_progress", false).state)

        // The agent's program says that it never heard how the call ended.
        val lost = """{"rawInput":{"command":"pnpm dev"},"rawOutput":{"_zerosToolCompletion":"unreported"}}"""
        assertEquals(State.Stopped, step("execute", "Running pnpm dev", lost, "pending").state)
    }

    @Test
    fun `a command that was interrupted has stopped and not failed`() {
        val fields = """{"rawInput":{"command":"pnpm dev"},"rawOutput":{"exitCode":null,"status":"interrupted"}}"""

        assertEquals(State.Stopped, step("execute", "Running pnpm dev", fields, "failed").state)
    }

    @Test
    fun `checks that still run are no failure`() {
        fun checks(command: String) =
            step(
                "execute",
                "Running $command",
                """{"rawInput":{"command":"$command"},"rawOutput":{"exitCode":8,"output":"build\tpending"}}""",
                status = "failed",
            )

        assertEquals(State.Done, checks("gh pr checks 42").state)
        assertEquals(Box.Output("build\tpending"), checks("gh pr checks 42").boxes.last())
        assertEquals(State.Failed, checks("gh pr checks 42 || exit 8").state)
        assertEquals(State.Failed, checks("make").state)
    }

    @Test
    fun `a command that a person said no to was asked for`() {
        val codex =
            step(
                "execute",
                "Running pnpm agent:merge",
                """{"rawInput":{"command":"pnpm agent:merge"},"rawOutput":{"status":"declined"}}""",
                status = "failed",
            )
        val claude =
            step(
                "execute",
                "Running pnpm agent:merge",
                claude("""{"command":"pnpm agent:merge","description":"Merge"}""", "User denied this tool call."),
                status = "failed",
            )

        for (step in listOf(codex, claude)) {
            assertEquals(Kind.Approval to "pnpm agent:merge", step.kind to step.subject)
            assertEquals(Result.Reply(Result.How.Denied), step.result)
            assertEquals(State.Done, step.state)
            assertNull(step.title)
        }
    }

    @Test
    fun `a plain sleep is a wait`() {
        fun sleep(command: String) = step("execute", "Running $command", """{"rawInput":{"command":"$command"}}""")

        assertEquals(Kind.Wait to "30", sleep("sleep 30").let { it.kind to it.subject })
        assertEquals("120", sleep("sleep 2m").subject)
        assertEquals(Kind.Command, sleep("sleep 30 && curl localhost").kind)
        assertEquals(Kind.Command, sleep("sleep soon").kind)
    }

    // Files

    @Test
    fun `a file that was read is named without its folder and shown without the numbers`() {
        val claude =
            step(
                "read",
                "Reading /repo/ios/ActivityLead.swift",
                claude(
                    """{"file_path":"/repo/ios/ActivityLead.swift"}""",
                    "     1→import SwiftUI\n     2→\n     3→struct Lead {}\n" +
                        "\n<system-reminder>\nCareful.\n</system-reminder>\n",
                ),
            )
        val codex =
            step(
                "read",
                "Read /workspace/src/a.ts",
                """
                {"rawInput":{"command":"bash -lc 'cat src/a.ts'","cwd":"/workspace","file_path":"/workspace/src/a.ts"},
                "rawOutput":{"exitCode":0,"output":"const a = 1\n"}}
                """,
            )
        val cursor =
            step(
                "read",
                "Reading src/a.ts",
                """
                {"rawInput":{"path":"src/a.ts"},
                "rawOutput":{"status":"success","value":{"content":"const a = 1"}}}
                """,
            )

        assertEquals(Kind.Read to "ActivityLead.swift", claude.kind to claude.subject)
        assertEquals(listOf<Box>(Box.Output("import SwiftUI\n\nstruct Lead {}")), claude.boxes)
        assertEquals("a.ts", codex.subject)
        assertEquals(listOf(Box.Command("cat src/a.ts"), Box.Output("const a = 1")), codex.boxes)
        assertEquals("a.ts" to listOf<Box>(Box.Output("const a = 1")), cursor.subject to cursor.boxes)
    }

    @Test
    fun `the numbers are taken off lines from Windows too, and stay where they belong to the file`() {
        fun shown(answer: String) =
            step("read", "Reading a.csv", claude("""{"file_path":"a.csv"}""", answer)).boxes.single()

        assertEquals(Box.Output("a\nb"), shown("1→a\r\n2→b\r\n"))
        assertEquals(Box.Output("1\tone\ntwo\nthree"), shown("1\tone\ntwo\nthree"))
    }

    @Test
    fun `a picture is looked at`() {
        val claude =
            step(
                "read",
                "Reading /repo/shots/home.png",
                """
                {"rawInput":{"file_path":"/repo/shots/home.png"},
                "content":[{"type":"content","content":{"type":"image","data":"aGVsbG8=","mimeType":"image/png"}}]}
                """,
            )
        val codex = step("read", "Read image", """{"rawInput":{"path":"/tmp/home.jpg"}}""")

        assertEquals(Kind.Picture, claude.kind)
        assertNull(claude.subject)
        assertEquals(
            listOf<Box>(
                Box.Picture(
                    Attachment(
                        name = "home.png",
                        mimeType = "image/png",
                        kind = Attachment.Kind.Image,
                        thumbnail = "data:image/png;base64,aGVsbG8=",
                        path = "/repo/shots/home.png",
                    ),
                ),
            ),
            claude.boxes,
        )
        assertEquals(Kind.Picture, codex.kind)
        assertEquals("image/jpeg", assertIs<Box.Picture>(codex.boxes.single()).picture.mimeType)
    }

    @Test
    fun `a search says what it looked for`() {
        val claude = step("search", "Grep style: .agent", claude("""{"pattern":"style: .agent"}""", "Row.swift:12"))
        val cursor =
            step(
                "search",
                "Grep waiting",
                """
                {"rawInput":{"pattern":"waiting"},
                "rawOutput":{"status":"success","value":{"workspaceResults":{"/repo":{"type":"content",
                "output":{"matches":[{"file":"Row.swift","lineNumber":59,"line":"let waiting = 1"}]}}}}}}
                """,
            )

        assertEquals(Kind.Search to "style: .agent", claude.kind to claude.subject)
        assertEquals(listOf<Box>(Box.Output("Row.swift:12")), claude.boxes)
        assertEquals(listOf<Box>(Box.Output("Row.swift:59: let waiting = 1")), cursor.boxes)
    }

    @Test
    fun `a search that found nothing did not fail`() {
        fun search(code: Int) =
            step(
                "search",
                "Grep waiting",
                """
                {"rawInput":{"query":"waiting","path":"","command":"rg waiting"},
                "rawOutput":{"exitCode":$code,"output":"","status":"failed"}}
                """,
                status = "failed",
            )

        assertEquals(State.Done, search(1).state)
        assertEquals(State.Failed, search(2).state)
    }

    @Test
    fun `a folder is named from the folder of the workspace, if the agent says which that is`() {
        fun list(input: String) = step("list", "List files", """{"rawInput":$input}""").subject

        assertEquals("app/Sources", list("""{"path":"/workspace/app/Sources","cwd":"/workspace"}"""))
        assertEquals("/workspace/app", list("""{"path":"/workspace/app"}"""))
        assertEquals("app", list("""{"path":"./app/"}"""))
        assertEquals("/", list("""{"path":"/"}"""))
        assertNull(list("""{"path":".","command":"ls"}"""))
        assertNull(list("""{"path":"/workspace","cwd":"/workspace"}"""))
    }

    @Test
    fun `two tools of Cursor are known by their name alone`() {
        val gone = step("other", "delete", """{"rawInput":{"path":"/repo/src/Old.kt"}}""")
        assertEquals(Kind.Delete to "Old.kt", gone.kind to gone.subject)
        val folder = step("other", "ls", """{"rawInput":{"path":"/repo/src"}}""")
        assertEquals(Kind.List to "/repo/src", folder.kind to folder.subject)
    }

    @Test
    fun `a file that is gone is named too`() {
        val step = step("delete", "Deleting src/Old.kt", """{"rawInput":{"path":"src/Old.kt"}}""")

        assertEquals(Kind.Delete to "Old.kt", step.kind to step.subject)
    }

    // The web

    @Test
    fun `a search in the web says what it looked for`() {
        val codex =
            step(
                "web_search",
                "Searching easing curves",
                """
                {"rawInput":{"query":"easing curves","action":{"type":"search","query":"easing curves"}},
                "rawOutput":{"results":[
                {"title":"Example","url":"https://example.com/guide","snippet":"Useful result"}]}}
                """,
            )

        assertEquals(Kind.WebSearch to "easing curves", codex.kind to codex.subject)
        assertEquals(listOf<Box>(Box.Output("Example\nhttps://example.com/guide\nUseful result")), codex.boxes)
        assertNull(step("web_search", "Searching web", """{"rawInput":{"query":""}}""").subject)
    }

    @Test
    fun `a page of the web is named by its host`() {
        val address = "https://user@www.developer.apple.com:443/documentation/swiftui?q=1"
        val claude =
            step("fetch", "Fetching $address", claude("""{"url":"$address","prompt":"What is it?"}""", "A guide."))
        val codex =
            step(
                "web_search",
                "Open web page",
                """{"rawInput":{"query":"","action":{"type":"open_page","url":"$address"}}}""",
            )

        assertEquals(Kind.WebPage to "developer.apple.com", claude.kind to claude.subject)
        assertEquals(listOf(Box.Input(address), Box.Output("A guide.")), claude.boxes)
        assertEquals(Kind.WebPage to "developer.apple.com", codex.kind to codex.subject)
        assertEquals("not a page", step("fetch", "Fetch", """{"rawInput":{"url":"not a page"}}""").subject)
    }

    // Tools

    @Test
    fun `a tool of a service says what it did there`() {
        fun title(
            title: String,
            input: String = "{}",
            status: String = "completed",
        ) = step("mcp", title, """{"rawInput":$input}""", status).also { assertEquals(Kind.Tool, it.kind) }.title

        assertEquals("Created an issue in Linear", title("mcp__linear__create_issue"))
        assertEquals("Creating an issue in Linear", title("mcp__linear__create_issue", status = "in_progress"))
        assertEquals(
            "Created an issue in Linear",
            title("Linear:createIssue", """{"server":"Linear","tool":"createIssue"}"""),
        )
        assertEquals(
            "Searched pages in Notion",
            title("MCP search-pages", """{"providerIdentifier":"notion","toolName":"search-pages","args":{}}"""),
        )
        assertEquals("Created pages in Notion", title("mcp__claude_ai_Notion__notion-create-pages"))
        assertEquals("Read doc in Team docs", title("mcp__Team_docs_33333333333343338333333333333333__get_doc"))
        assertEquals("Listed prs in GitHub", title("mcp__zeros-gateway__github__list_prs"))
        assertEquals("Used code review in Linear", title("mcp__linear__code_review"))
        assertEquals("Added a comment to issue in Linear", title("mcp__linear__add_comment_to_issue"))
        assertEquals("Added labels to issue in Linear", title("mcp__linear__add_labels_to_issue"))
        assertEquals("Used Some tool", title("Some tool"))
    }

    @Test
    fun `a tool is named by its app where the agent knows it`() {
        val step =
            step(
                "mcp",
                "codex_apps:linear.create",
                """
                {"rawInput":{"server":"codex_apps","tool":"linear.create","arguments":{"title":"Rows jump"},
                "appContext":{"connectorId":"linear","appName":"Linear","actionName":"Create issue"}},
                "content":${text("LIN-12")}}
                """,
            )

        assertEquals("Created an issue in Linear", step.title)
        assertEquals(listOf(Box.Input("{\n  \"title\": \"Rows jump\"\n}"), Box.Output("LIN-12")), step.boxes)
    }

    @Test
    fun `a tool that looks at the screen shows what it saw`() {
        val step =
            step(
                "mcp",
                "Inspect Calculator",
                """
                {"rawInput":{"server":"cua_repl","tool":"js","arguments":{"title":"Inspect Calculator","code":"run()"}},
                "content":[{"type":"content","content":{"type":"text","text":"Calculator window"}},
                {"type":"content","content":{"type":"image","mimeType":"image/png","data":"cGl4ZWw="}}]}
                """,
            )

        assertEquals("Inspected Calculator", step.title)
        assertEquals(listOf("Input", "Picture", "Output"), step.boxes.map { it::class.simpleName })
    }

    @Test
    fun `a tool that failed says why`() {
        val step =
            step(
                "mcp",
                "linear:get",
                """{"rawInput":{"server":"linear","tool":"get"},"rawOutput":{"message":"Not found"}}""",
                status = "failed",
            )

        assertEquals(Box.Error("Not found"), step.boxes.last())
    }

    @Test
    fun `an answer in fields is readable and has no bytes in it`() {
        val step =
            step(
                "mcp",
                "linear:get_issue",
                """
                {"rawInput":{"server":"linear","tool":"get_issue","arguments":{}},"rawOutput":
                {"structuredContent":{"id":7,"labels":["ios"],"base64":"AAAA","_zerosSource":"x"}}}
                """,
            )

        assertEquals(
            listOf<Box>(
                Box.Output(
                    """
                    {
                      "structuredContent": {
                        "id": 7,
                        "labels": [
                          "ios"
                        ]
                      }
                    }
                    """.trimIndent(),
                ),
            ),
            step.boxes,
        )
    }

    @Test
    fun `the tools of Zeros are told in plain words`() {
        val local =
            step(
                "mcp",
                "mcp__zeros_workspace__RunLocalCommand",
                """{"rawInput":{"command":"pnpm dev","description":"Start the preview"}}""",
            )
        val diff = step("mcp", "mcp__zeros_workspace__GetWorkspaceDiff", """{"rawInput":{}}""")

        assertEquals(Kind.Command to "Started the preview", local.kind to local.title)
        assertEquals("Read workspace diff", diff.title)
    }

    @Test
    fun `a skill is named`() {
        val claude = step("skill", "Skill /zeros-ui", """{"rawInput":{"skill":"zeros-ui"}}""")

        assertEquals(Kind.Skill to "zeros-ui", claude.kind to claude.subject)
        assertEquals("zeros-ui", step("skill", "Skill", """{"rawInput":{"command":"/zeros-ui"}}""").subject)
    }

    @Test
    fun `a pull request has its number`() {
        val said = "Opened pull request #412: https://github.com/example/project/pull/412"
        val own = step("mcp", "mcp__zeros__open_pull_request", """{"content":${text(said)}}""")
        val command =
            step(
                "execute",
                "Running gh pr create --fill",
                claude("""{"command":"gh pr create --fill"}""", "https://github.com/example/project/pull/412\n"),
            )
        val pushed =
            step(
                "mcp",
                "zeros:open_pull_request",
                """{"content":${text(
                    "Pushed. This branch already has pull request #412, which now has these commits: " +
                        "https://github.com/example/project/pull/412",
                )}}""",
            )

        for (step in listOf(own, command)) {
            assertEquals(Kind.PullRequest to Result.Number("#412"), step.kind to step.result)
            assertNull(step.title)
        }
        assertEquals("Updated the pull request" to Result.Number("#412"), pushed.title to pushed.result)
        // Nothing was opened, so nothing says so.
        assertEquals("Asked for a pull request", step("mcp", "mcp__zeros__open_pull_request", status = "failed").title)
        assertEquals(
            Kind.Command,
            step("execute", "Running gh pr create", claude("""{"command":"gh pr create"}""", "Aborted.")).kind,
        )
    }

    // What an agent does besides

    @Test
    fun `a question says how it ended`() {
        fun question(
            outcome: String,
            status: String,
        ) = step(
            "question",
            "AskUserQuestion",
            """
            {"rawInput":{"questions":[{"question":"Which loader?","options":[{"label":"The stream"}]},
            {"question":"When?","options":[]}]},"rawOutput":{"output":"answered","zerosQuestion":$outcome}}
            """,
            status,
        )

        // Claude's program calls an answered question a failed call.
        val answered =
            question(
                """
                {"outcome":"answered","summary":"The stream · (no answer)","answers":[
                {"prompt":"Which loader?","value":"The stream"},{"prompt":"When?","value":"(no answer)"}]}
                """,
                status = "failed",
            )
        val skipped = question("""{"outcome":"declined"}""", status = "completed")

        assertEquals(Kind.Question to "which loader", answered.kind to answered.subject)
        assertEquals(State.Done to Result.Reply(Result.How.Answered), answered.state to answered.result)
        assertEquals(
            listOf<Box>(Box.Answers(listOf(Answer("Which loader?", "The stream"), Answer("When?", null)))),
            answered.boxes,
        )
        assertEquals(Result.Reply(Result.How.Skipped), skipped.result)
        assertEquals(
            listOf<Box>(Box.Answers(listOf(Answer("Which loader?", null), Answer("When?", null)))),
            skipped.boxes,
        )
    }

    @Test
    fun `a question that waits has no answer yet`() {
        val fields = """{"rawInput":{"questions":[{"question":"iOS or Android first?"}]}}"""

        val waiting = step("question", "AskUserQuestion", fields, status = "in_progress")

        assertEquals("iOS or Android first" to State.Running, waiting.subject to waiting.state)
        assertNull(waiting.result)
        assertEquals(
            "API keys or OAuth",
            step("question", "Ask", fields.replace("iOS or Android first", "API keys or OAuth")).subject,
        )
    }

    @Test
    fun `a task list says how far it is`() {
        val todos =
            """
            [{"content":"Read the source","status":"completed","activeForm":"Reading the source"},
            {"content":"Fix the rows","status":"in_progress","activeForm":"Fixing the rows"},
            {"content":"Run the tests","status":"pending"},{"content":"Old idea","status":"cancelled"}]
            """
        // Claude, Cursor, and the agents that use the plan of the Agent Client Protocol.
        val steps =
            listOf(
                step("other", "Updating plan", """{"rawInput":{"todos":$todos}}"""),
                step("other", "Updating todos", """{"rawInput":{"todos":$todos}}"""),
                step("task", "Updating plan", """{"rawInput":{"acpPlan":true,"todos":$todos}}"""),
            )

        for (step in steps) {
            assertEquals(Kind.Tasks to Result.Progress(done = 1, of = 3), step.kind to step.result)
            assertEquals(
                listOf<Box>(
                    Box.Tasks(
                        listOf(
                            Task("Read the source", Task.State.Done),
                            Task("Fix the rows", Task.State.Running),
                            Task("Run the tests", Task.State.Open),
                        ),
                    ),
                ),
                step.boxes,
            )
        }
    }

    @Test
    fun `a summary of the chat made room`() {
        val done = step("compaction", "Context compacted", """{"rawInput":{"trigger":"auto","preTokens":160000}}""")
        val failed =
            step(
                "compaction",
                "Compacting..",
                """{"rawOutput":{"error":"Not enough messages to compact."}}""",
                status = "failed",
            )

        assertEquals(Kind.MadeRoom to State.Done, done.kind to done.state)
        assertEquals(
            State.Failed to listOf<Box>(Box.Error("Not enough messages to compact.")),
            failed.state to failed.boxes,
        )
    }

    @Test
    fun `work in the background keeps its name and its command`() {
        val fields =
            """
            {"rawInput":{"taskId":"bash_1","name":"Watch the build","taskType":"local_bash",
            "command":"pnpm build --watch"},
            "rawOutput":{"status":"completed","summary":"Built in 4s","durationMs":4000}}
            """

        val step = step("background_task", "Background task", fields)

        assertEquals(Kind.Command to "Watched the build", step.kind to step.title)
        assertEquals(listOf(Box.Command("pnpm build --watch"), Box.Output("Built in 4s")), step.boxes)
    }

    @Test
    fun `a plan unfolds its words`() {
        val step =
            step("switch_mode", "ExitPlanMode", """{"rawInput":{"plan":"1. Move the rows"}}""", status = "failed")

        assertEquals(Kind.Other to "Made a plan", step.kind to step.title)
        assertEquals(State.Done, step.state)
        assertEquals("1. Move the rows", assertIs<Box.Words>(step.boxes.single()).text)
    }

    @Test
    fun `an unknown tool shows its own name`() {
        fun title(
            kind: String?,
            title: String,
        ) = step(kind, title).also { assertEquals(Kind.Other, it.kind) }.title

        assertEquals("Safety review", title("other", "Safety review"))
        assertEquals("Entered worktree", title("other", "EnterWorktree"))
        assertEquals("Stopped a task", title("other", "TaskStop"))
        assertEquals("Read lints", title("other", "Read lints"))
        assertEquals("Hologram", title("hologram", "hologram"))
        assertEquals("Looked around", title(null, "look_around"))
        assertNull(title("other", ""))
    }

    // Nothing to show

    @Test
    fun `a call that nobody described yet is not shown`() {
        val empty = """{"rawInput":{}}"""

        for ((kind, title) in listOf(
            "read" to "Reading file",
            "execute" to "Bash",
            "edit" to "Editing file",
            "search" to "Grep",
        )) {
            assertNull(call(kind, title, empty, status = "in_progress").toStep(isTurnRunning = true), title)
            // When it is over, it happened, described or not.
            assertNotNull(call(kind, title, empty).toStep(isTurnRunning = true), title)
        }
        assertNotNull(call("read", "Reading a.kt", empty, status = "in_progress").toStep(isTurnRunning = true))
    }

    @Test
    fun `what only the agent's program needs is not shown`() {
        val hidden =
            listOf(
                call("other", "Environment connected", """{"rawOutput":{"environment":"cloud","state":"connected"}}"""),
                call(
                    "other",
                    "Sleep",
                    """
                    {"nativeToolCallId":"sleep-1","rawInput":{"type":"sleep","id":"sleep-1","durationMs":45000},
                    "rawOutput":{"type":"sleep","id":"sleep-1","durationMs":45000}}
                    """,
                ),
                call("tool_search", "Finding tools", """{"rawInput":{"query":"linear"}}""", status = "in_progress"),
                call(
                    "tool_search",
                    "Loading mcp__zeros_workspace__NotifyUser",
                    """{"rawInput":{"query":"select:mcp__zeros_workspace__NotifyUser"}}""",
                ),
                call(
                    "tool_search",
                    "Finding tools: diff",
                    """
                    {"rawInput":{"query":"diff"},
                    "rawOutput":[{"type":"tool_reference","tool_name":"mcp__zeros_workspace__GetWorkspaceDiff"}]}
                    """,
                ),
                call("read", "Read", """{"display":"quiet","rawInput":{"file_path":"a.kt"}}"""),
            )

        for (call in hidden) assertNull(call.toStep(isTurnRunning = true), call.title)
    }

    @Test
    fun `a sleep that failed and a search for other tools are shown`() {
        val sleep =
            step(
                "other",
                "Sleep",
                """{"nativeToolCallId":"s","rawInput":{"type":"sleep","id":"s","durationMs":45000}}""",
                status = "failed",
            )
        val search = step("tool_search", "Loading WebFetch", """{"rawInput":{"query":"select:WebFetch"}}""")

        assertEquals(Triple(Kind.Wait, "45", State.Failed), Triple(sleep.kind, sleep.subject, sleep.state))
        assertEquals("Looked for tools", search.title)
    }

    @Test
    fun `helpers and changes of the agent stand in the chat and not in a group`() {
        for (kind in listOf("subagent", "task", "harness_switch", "model_switch")) {
            assertNull(call(kind, "Agent", """{"rawInput":{"description":"Check the rows"}}""").toStep(true), kind)
        }
        val record =
            call("background_task", "Background task", """{"rawInput":{"taskId":"a","taskType":"local_agent"}}""")
        assertNull(record.toStep(isTurnRunning = true))
    }

    // Thoughts

    private fun thought(
        text: String,
        isHidden: Boolean = false,
        duration: Long? = null,
    ) = Entry.Thought("t", START, null, text, isHidden, duration, null, updatedAt = START + 8_000)

    @Test
    fun `a thought is named by its bold beginning or its short first line`() {
        fun title(text: String) = thought(text).toStep(isRunning = false)?.title

        assertEquals(
            "Planning the easing change",
            title("**Planning the easing change**\n\nI need to look at the rows."),
        )
        assertEquals("Which rows move", title("## Which `rows` move:\nThe working ones."))
        assertEquals("Let me read the file", title("Let me read the file."))
        assertEquals("__init__.py and entry_reader.py first", title("__init__.py and entry_reader.py first"))
        assertNull(
            title("The person wants the rows to move as on the Mac, so I should look at " + "each row ".repeat(10)),
        )
        assertNull(title("- first\n- second"))
    }

    @Test
    fun `a thought unfolds its words and says how long it took`() {
        val step = assertNotNull(thought("**Easing**\n\nSlower.", duration = 4_200).toStep(isRunning = false))

        assertEquals(Kind.Thought to State.Done, step.kind to step.state)
        assertEquals(START + 4_200, step.endedAt)
        assertEquals("**Easing**\n\nSlower.", assertIs<Box.Words>(step.boxes.single()).text)
        assertEquals(START + 8_000, thought("Slower.").toStep(isRunning = false)?.endedAt)
    }

    @Test
    fun `a thought gets its name when its first line is whole`() {
        assertNull(thought("Let me read").toStep(isRunning = true)?.title)
        assertEquals("Let me read it", thought("Let me read it\nThen").toStep(isRunning = true)?.title)
        assertEquals("Easing", thought("**Easing**").toStep(isRunning = true)?.title)
        assertEquals(State.Running to null, thought("a").toStep(isRunning = true)?.let { it.state to it.endedAt })
    }

    @Test
    fun `a hidden thought only says that there was one`() {
        val step = assertNotNull(thought("", isHidden = true).toStep(isRunning = false))

        assertNull(step.title)
        assertTrue(step.boxes.isEmpty())
        assertNull(thought("  ").toStep(isRunning = false))
        assertNotNull(thought("").toStep(isRunning = true))
    }

    @Test
    fun `words of a thought are blocks`() {
        val words = assertIs<Box.Words>(thought("Slower.").toStep(isRunning = false)?.boxes?.single())

        assertEquals(listOf<Block>(Block.Paragraph(listOf(Span("Slower.")))), words.blocks)
    }

    // Untrusted data

    @Test
    fun `no input can break a step`() {
        val kinds =
            listOf(
                "read",
                "edit",
                "delete",
                "move",
                "search",
                "list",
                "web_search",
                "execute",
                "think",
                "fetch",
                "switch_mode",
                "mcp",
                "question",
                "skill",
                "tool_search",
                "task_create",
                "task_update",
                "background_task",
                "compaction",
                "budget_stop",
                "other",
                "hologram",
            )
        val deep = """{"a":""".repeat(300) + "1" + "}".repeat(300)
        val odd =
            listOf(
                """{"rawInput":[1,2],"rawOutput":[null,3,"a"]}""",
                """{"rawInput":{"path":7,"command":[1],"todos":7,"questions":"a","action":[],"edits":[{}]}}""",
                """{"rawInput":{"command":["bash","-lc"],"changes":[1,{},{"path":"a","kind":7,"diff":"@@"}]}}""",
                """{"rawInput":{"path":"/","url":"://","query":"  ","skill":"/","arguments":7,"plan":" "}}""",
                """{"rawInput":{"command":"a"},"rawOutput":{"exitCode":1e300,"durationMs":-1e300}}""",
                """{"rawInput":$deep,"rawOutput":$deep}""",
            )

        for (kind in kinds) {
            for (fields in odd) {
                for (status in listOf("pending", "completed", "failed")) {
                    call(kind, "MCP mcp__a__b", fields, status).toSteps(isTurnRunning = false)
                }
            }
        }
    }
}
