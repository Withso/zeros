package build.zeros.core.changes

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure.Reason
import build.zeros.core.FakeSavedReads
import build.zeros.core.HttpResponse
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceRepository
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.AccountKey
import build.zeros.core.home.OpenWorkspace
import build.zeros.core.home.OpenWorkspaces
import build.zeros.core.link.LinkPhone
import build.zeros.core.live.LiveState
import build.zeros.core.rooms.AccountEdits
import build.zeros.core.rooms.NothingWaits
import build.zeros.core.rooms.Rooms
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import java.io.IOException
import java.time.Clock
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** The changes of a workspace over a link to it, as they come from its computer. */
@OptIn(ExperimentalCoroutinesApi::class)
class ChangesLinkTest {
    @Test
    fun `an operation is asked by its name, for the one repository that is meant`() =
        test {
            var repository: String? = null
            val computer = phone.link.computer { repository }
            phone.open()
            val fields = LinkPhone.json("""{"workspaceId":"one","path":"a.txt"}""")

            val first = backgroundScope.async { computer.ask("file.read", fields).toString() }
            val asked = asked().single()
            assertEquals("file.read", asked.text("op"))
            assertEquals(fields, asked["params"])
            phone.machine.result(asked, """{"kind":"text"}""")
            assertEquals("""{"kind":"text"}""", first.await())

            repository = "team/second"
            backgroundScope.async { computer.ask("file.read", fields) }
            assertEquals("team/second", (asked().single()["params"] as JsonObject).text("repository"))
        }

    @Test
    fun `only a workspace of several repositories names one`() {
        val workspace = WORKSPACE

        fun repositories(vararg names: String) =
            workspace.copy(repository = "team/App", repositories = names.map { WorkspaceRepository(it, github = null) })
        assertNull(workspace.copy(repositories = null).mainRepository)
        assertNull(repositories().mainRepository)
        assertNull(repositories("team/app").mainRepository)
        assertEquals("team/app", repositories("team/site", "team/app").mainRepository)
        assertEquals("team/site", repositories("team/site", "team/api").mainRepository)
    }

    @Test
    fun `the list comes over the link, and again after it broke`() =
        test {
            val changes = opened().changes
            phone.open()
            answer(LIST)
            assertEquals(listOf("a.kt", "b.kt"), changes.state.value.names)

            changes.changed()
            wait(1.seconds)
            assertEquals(setOf("git.status", "git.diff"), asked().mapNotNull { it.text("op") }.toSet())
            phone.breaks(IOException())
            assertEquals(
                Reason.Unreachable,
                changes.state.value.failure
                    ?.reason,
            )
            assertEquals(listOf("a.kt", "b.kt"), changes.state.value.names)
            assertEquals(Wakefulness.Awake, changes.state.value.wakefulness, "a link that broke is no sleep")

            wait(2.seconds)
            phone.ready()
            wait(1.seconds)
            answer(LIST + ("git.diff" to ChangesPhone.diff("c.kt +1 -0")))
            assertEquals(listOf("c.kt"), changes.state.value.names)
            assertNull(changes.state.value.failure)
        }

    @Test
    fun `a list that doesn't come says so after a while`() =
        test {
            val changes = opened().changes
            phone.open()
            assertTrue(asked().isNotEmpty())

            wait(34.seconds)
            assertTrue(changes.state.value.isLoading)
            wait(1.seconds)

            assertFalse(changes.state.value.isLoading)
            assertEquals(
                Reason.Unreachable,
                changes.state.value.failure
                    ?.reason,
            )
            assertNull(changes.state.value.files)
        }

    @Test
    fun `a page that opens before the link waits for it`() =
        test {
            val changes = opened().changes
            phone.show()
            wait(5.seconds)
            assertTrue(changes.state.value.isLoading)
            assertEquals(Wakefulness.Awake, changes.state.value.wakefulness)

            phone.ready()
            answer(LIST)

            assertEquals(listOf("a.kt", "b.kt"), changes.state.value.names)
        }

    @Test
    fun `a file that is larger than the link takes is too large, and the others aren't`() =
        test {
            val changes = opened().changes
            phone.open()
            val huge = "x".repeat(4 * 1024 * 1024)
            answer(LIST + ("git.diff a.kt" to """{"patch":"$huge"}""") + ("git.diff b.kt" to PATCH))
            // The list itself never brings lines, so it doesn't grow with them.
            assertEquals("0", listed.single { it.text("op") == "git.diff" }.parameter("summaryLimit"))

            changes.openFile(changes.file("a.kt"))
            answer()
            assertEquals(
                FileContent.TooLarge(bytes = null),
                changes.state.value.file
                    ?.content,
            )
            changes.openFile(changes.file("b.kt"))
            answer()
            assertIs<FileContent.Lines>(
                changes.state.value.file
                    ?.content,
            )
            assertEquals(1, phone.sockets, "the link is the same")
        }

    @Test
    fun `an open file is read again once the link is back`() =
        test {
            val changes = opened().changes
            phone.open()
            val huge = "x".repeat(4 * 1024 * 1024)
            val answers =
                LIST + ("git.status" to ChangesPhone.status(untracked = listOf("docs/a.md", "docs/b.svg"))) +
                    ("file.read docs/a.md" to """{"kind":"text","content":"One"}""") +
                    ("file.read docs/b.svg" to """{"kind":"image","dataUrl":"$huge"}""")
            answer(answers)

            changes.openFile(changes.file("docs/a.md"))
            assertEquals("true", asked().single().parameter("streamMedia"), "a picture isn't sent for nothing")
            phone.breaks(IOException())
            assertEquals(
                Reason.Unreachable,
                changes.state.value.file
                    ?.failure
                    ?.reason,
            )

            wait(2.seconds)
            phone.ready()
            wait(1.seconds)
            answer(answers)
            assertNull(
                changes.state.value.file
                    ?.failure,
            )
            assertEquals(
                listOf<FileRow>(FileRow.Line(LineKind.Added, 1, "One")),
                assertIs<FileContent.Lines>(
                    changes.state.value.file
                        ?.content,
                ).rows,
            )

            changes.openFile(changes.file("docs/b.svg"))
            answer(answers)
            assertEquals(
                FileContent.TooLarge(bytes = null),
                changes.state.value.file
                    ?.content,
            )
            assertNull(listed.single().parameter("streamMedia"), "a drawing is text")
        }

    @Test
    fun `what changes in the workspace is read again`() =
        test {
            val changes = opened().changes
            phone.open()
            answer(LIST)

            for (kinds in listOf("""["messages"]""", """["agents","chats"]""", "null")) {
                phone.say("""{"type":"DB_CHANGED","kinds":$kinds,"workspaceIds":["one"]}""")
                wait(1.seconds)
                assertEquals(emptyList(), asked(), kinds)
            }
            phone.say("""{"type":"DB_CHANGED","kinds":["workspaces"],"workspaceIds":["one"]}""")
            wait(1.seconds)
            answer(LIST + ("git.diff" to ChangesPhone.diff("c.kt +1 -0")))

            assertEquals(listOf("c.kt"), changes.state.value.names)
        }

    @Test
    fun `the page of a sleeping workspace fills itself after a start`() =
        test {
            phone.machine.refusal = 409 to "cloud_workspace_not_running"
            workspace.value = WORKSPACE.copy(state = ServerValue.Known(WorkspaceState.Stopped))
            val opened = opened()
            phone.show()
            assertEquals(Wakefulness.Asleep, opened.changes.state.value.wakefulness)

            val starting = workspace.value.copy(state = ServerValue.Known(WorkspaceState.Starting), updatedAt = LATER)
            answers["start"] = { """{"workspace":${WireJson.encodeToString(starting)}}""" }
            opened.sleep.start()
            runCurrent()
            assertEquals(Wakefulness.Starting, opened.changes.state.value.wakefulness)

            phone.machine.refusal = null
            workspace.value = starting.copy(state = ServerValue.Known(WorkspaceState.Running), updatedAt = LATEST)
            phone.link.retry()
            runCurrent()
            assertEquals(Wakefulness.Starting, opened.changes.state.value.wakefulness)
            phone.ready()
            answer(LIST)

            assertEquals(Wakefulness.Awake, opened.changes.state.value.wakefulness)
            assertEquals(listOf("a.kt", "b.kt"), opened.changes.state.value.names)
        }

    @Test
    fun `an agent at work hides the pull request, and its settings go into the job`() =
        test {
            val opened = opened()
            phone.open()
            answer(LIST)
            assertTrue(opened.changes.state.value.offersPullRequest)
            agents.value = mapOf("chat" to LiveState.Working)
            runCurrent()
            assertFalse(opened.changes.state.value.offersPullRequest)
            agents.value = mapOf("chat" to LiveState.Waiting)
            runCurrent()
            assertFalse(opened.changes.state.value.offersPullRequest, "it is in the middle of its work")
            agents.value = mapOf("chat" to LiveState.Idle)
            runCurrent()

            val (branch, base) = WORKSPACE.branch to WORKSPACE.baseBranch
            val authority = """{"repository":"team/app","branch":"$branch","baseBranch":"$base"}"""
            answers["github"] = { """{"authority":$authority,"result":{"state":"ok"}}""" }
            answers[WORKSPACE.id] = { """{"workspace":${WireJson.encodeToString(workspace.value)}}""" }
            answers["repository-behavior"] =
                { """{"settings":{},"prompts":{"create_pr":"Write in French.","fix_errors":"Run the tests."}}""" }
            var text = ""
            backgroundScope.launch {
                opened.changes.createPullRequest {
                    text = it.text
                    true
                }
            }
            answer()
            assertTrue(text.endsWith("instructions for this action:\nWrite in French."), text)
            assertTrue(posted.last().endsWith("/${WORKSPACE.id}"))
            assertEquals("Run the tests.", opened.instructions.fixErrors())
            assertTrue(
                posted[posted.lastIndex - 1].endsWith(
                    "/repository-behavior?repository=${WORKSPACE.repository.replace("/", "%2F")}",
                ),
            )
        }

    @Test
    fun `a workspace stays the same one until it is gone`() =
        test {
            val opened = opened()
            assertSame(opened, workspaces.open(WORKSPACE.copy(id = WORKSPACE.id.uppercase(), title = "New")))
            phone.open()
            answer(LIST)

            workspaces.remove(WORKSPACE.id)
            workspace.value = WORKSPACE.copy(baseBranch = "develop")
            opened.changes.changed()
            wait(5.seconds)
            assertEquals(emptyList(), asked())
            assertNotSame(opened, workspaces.open(WORKSPACE))
        }

    private fun test(block: suspend Stage.() -> Unit) = runTest { Stage(this).block() }

    /** One workspace of an organization, with its list, its agents and the link. */
    private class Stage(
        val test: TestScope,
    ) {
        val phone = LinkPhone(test)
        val workspace = MutableStateFlow(WORKSPACE)
        val agents = MutableStateFlow(emptyMap<String, LiveState>())
        val backgroundScope get() = test.backgroundScope

        /** What the server answers, by the last part of the path. */
        val answers = mutableMapOf<String, suspend () -> String>()
        val posted = mutableListOf<String>()
        private val account = AccountKey("alpha", ChangesPhone.ME)
        private val client =
            CloudClient("https://api.example.com") { request ->
                posted += request.url
                val route = request.url.substringAfterLast('/').substringBefore('?')
                val body = answers[route]?.invoke() ?: throw IOException()
                HttpResponse(200, emptyMap(), body.encodeToByteArray())
            }
        private val saved = FakeSavedReads()
        private val rooms =
            Rooms(
                account = account,
                organizationId = WORKSPACE.organizationId,
                client = client,
                saved = saved,
                workspace = { workspace },
                agents = { agents },
                waiting = NothingWaits,
                edits = AccountEdits(client, test.backgroundScope),
                scope = test.backgroundScope,
                clock = Clock.systemUTC(),
            )
        val workspaces =
            OpenWorkspaces(
                account = account,
                organizationId = WORKSPACE.organizationId,
                client = client,
                saved = saved,
                link = { phone.link },
                workspace = { workspace },
                rooms = rooms::open,
                agents = { agents },
                onChange = {},
                scope = test.backgroundScope,
                clock = Clock.systemUTC(),
                parsing = StandardTestDispatcher(test.testScheduler),
                delivered = { _, _, _ -> true },
            )

        /** What was answered last. */
        var listed = emptyList<JsonObject>()
        private var results = emptyMap<String, String>()

        fun opened(): OpenWorkspace =
            checkNotNull(workspaces.open(WORKSPACE)).also {
                it.changes.open()
                runCurrent()
            }

        fun runCurrent() = test.runCurrent()

        fun wait(time: Duration) {
            test.advanceTimeBy(time)
            test.runCurrent()
        }

        fun asked(): List<JsonObject> {
            runCurrent()
            return phone.received()
        }

        /** Answers everything that is asked, by the operation and the file or by the operation alone. */
        fun answer(results: Map<String, String> = this.results) {
            this.results = results
            listed = emptyList()
            while (true) {
                val asked = asked().ifEmpty { return }
                listed += asked
                for (request in asked) {
                    val name = request.text("op")
                    val file = request.parameter("filePath") ?: request.parameter("path")
                    phone.machine.result(request, results["$name $file"] ?: results.getValue("$name"))
                }
            }
        }
    }

    private companion object {
        const val LATER = "2036-01-01T00:00:05.000Z"
        const val LATEST = "2036-01-01T00:00:09.000Z"
        val WORKSPACE = ChangesPhone(TestScope()).workspace.value
        val LIST =
            mapOf(
                "git.status" to ChangesPhone.status(),
                "git.diff" to ChangesPhone.diff("a.kt +1 -0", "b.kt +2 -2"),
                "git.hasChanges" to """{"hasChanges":true}""",
                "git.changeCounts" to """{"uncommitted":2}""",
            )
        val PATCH = ChangesPhone.patch("@@ -1 +1 @@", "-a", "+b")

        fun JsonObject.parameter(name: String): String? = (this["params"] as JsonObject).text(name)

        fun WorkspaceChanges.file(path: String): ChangedFile =
            checkNotNull(
                state.value.files
                    ?.files
                    ?.find { it.path == path },
            )
    }
}
