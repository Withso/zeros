package build.zeros.core.composer

import build.zeros.core.CloudFailure
import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds

@OptIn(ExperimentalCoroutinesApi::class)
class ChatToolsTest {
    private val workspace = ToolsOfAgent()

    private fun TestScope.tools(toolSwitch: ToolSwitch? = null) = ChatTools(workspace, CHAT, "codex", this, toolSwitch)

    @Test
    fun `the tools of the running agent are read`() =
        runTest {
            val tools = tools()

            tools.load()
            assertTrue(tools.state.value.isLoading)
            runCurrent()

            assertEquals(
                ChatTools.State(
                    listOf(
                        ConnectedTool("linear", "Linear", ConnectedTool.State.Connected, 12),
                        ConnectedTool("figma", "Figma", ConnectedTool.State.SignIn),
                    ),
                ),
                tools.state.value,
            )
            assertEquals(listOf("codex chat true", "repositoryInventory WORKSPACE codex session-1"), workspace.asked)
        }

    @Test
    fun `an older workspace is asked in the way it knows and that is remembered`() =
        runTest {
            workspace.unknown = setOf("repositoryInventory", "labeledInventory")
            val tools = tools()

            tools.load()
            runCurrent()
            workspace.asked.clear()
            tools.load()
            runCurrent()

            assertEquals(listOf("countedInventory WORKSPACE codex session-1"), workspace.asked)
            assertEquals(
                2,
                tools.state.value.tools
                    ?.size,
            )
        }

    @Test
    fun `a workspace that knows none of the ways is a failure`() =
        runTest {
            workspace.unknown =
                setOf("repositoryInventory", "labeledInventory", "countedInventory", "scopedInventory", "inventory")
            val tools = tools()

            tools.load()
            runCurrent()

            assertEquals(ChatTools.State(hasFailed = true), tools.state.value)
        }

    @Test
    fun `an agent that started anew is found again`() =
        runTest {
            val tools = tools()
            tools.load()
            runCurrent()
            workspace.session = "session-2"

            tools.load()
            runCurrent()

            assertEquals("repositoryInventory WORKSPACE codex session-2", workspace.asked.last())
            assertFalse(tools.state.value.hasFailed)
        }

    @Test
    fun `an agent that does not run is no failure and what was known stays`() =
        runTest {
            val tools = tools()
            workspace.session = null
            tools.load()
            runCurrent()
            assertEquals(ChatTools.State(waitsForAgent = true), tools.state.value)

            workspace.session = "session-1"
            tools.load()
            runCurrent()
            assertFalse(tools.state.value.waitsForAgent)

            workspace.session = null
            tools.load()
            runCurrent()
            assertEquals(
                2,
                tools.state.value.tools
                    ?.size,
            )
            assertTrue(tools.state.value.waitsForAgent)
        }

    @Test
    fun `nothing named by an agent that has not started does not mean that there is nothing`() =
        runTest {
            val tools = tools()
            workspace.answer = """{"state":"partial","entries":[]}"""
            tools.load()
            runCurrent()
            assertEquals(ChatTools.State(waitsForAgent = true), tools.state.value)

            workspace.answer = """{"state":"ready","entries":[]}"""
            tools.load()
            runCurrent()
            assertEquals(ChatTools.State(emptyList()), tools.state.value)
        }

    @Test
    fun `a failed read keeps what was there`() =
        runTest {
            val tools = tools()
            tools.load()
            runCurrent()

            workspace.failure = CloudFailure(CloudFailure.Reason.Unreachable)
            tools.load()
            runCurrent()
            assertTrue(tools.state.value.hasFailed)
            assertEquals(
                2,
                tools.state.value.tools
                    ?.size,
            )

            workspace.failure = null
            workspace.answer = "[]"
            tools.load()
            runCurrent()
            assertTrue(tools.state.value.hasFailed)
            assertEquals(
                2,
                tools.state.value.tools
                    ?.size,
            )
        }

    @Test
    fun `an open list stays current without looking busy`() =
        runTest {
            val tools = tools()
            val open = launch { tools.stayCurrent() }
            runCurrent()
            workspace.answer = """{"state":"ready","entries":[{"name":"figma","status":"connected"}]}"""

            advanceTimeBy(5.seconds)
            assertEquals(
                2,
                tools.state.value.tools
                    ?.size,
            )
            runCurrent()

            assertEquals(
                listOf("figma"),
                tools.state.value.tools
                    ?.map { it.name },
            )
            assertFalse(tools.state.value.isLoading)
            open.cancel()
            runCurrent()
            val asked = workspace.asked.size
            advanceTimeBy(30.seconds)
            assertEquals(asked, workspace.asked.size)
        }

    @Test
    fun `without a way to switch nothing can be switched`() =
        runTest {
            val tools = tools()
            tools.load()
            runCurrent()

            tools.switch("linear", isOn = false)
            runCurrent()

            assertTrue(
                tools.state.value.tools
                    .orEmpty()
                    .all { it.isOn && !it.canSwitch },
            )
        }

    @Test
    fun `a switch shows at once and the last of several wins`() =
        runTest {
            val slow = SlowSwitch()
            val tools = tools(slow)
            tools.load()
            runCurrent()

            tools.switch("linear", isOn = false)
            assertFalse(tools.isOn("linear"))
            runCurrent()
            tools.switch("linear", isOn = true)
            tools.switch("linear", isOn = false)
            tools.switch("linear", isOn = true)
            slow.answers.complete(Unit)
            runCurrent()

            assertTrue(tools.isOn("linear"))
            assertEquals(listOf("linear false", "linear true"), slow.asked)
        }

    @Test
    fun `a refused switch goes back`() =
        runTest {
            val tools = tools { _, _ -> throw CloudFailure(CloudFailure.Reason.Refused) }
            tools.load()
            runCurrent()

            tools.switch("linear", isOn = false)
            runCurrent()

            assertTrue(tools.isOn("linear"))
        }

    @Test
    fun `an answer from before a switch does not undo it`() =
        runTest {
            val tools = tools(SlowSwitch().apply { answers.complete(Unit) })
            tools.load()
            runCurrent()
            workspace.answers = CompletableDeferred()
            tools.load()
            runCurrent()

            tools.switch("linear", isOn = false)
            runCurrent()
            workspace.answers.complete(Unit)
            runCurrent()

            assertFalse(tools.isOn("linear"))
            assertFalse(tools.state.value.isLoading)
        }

    @Test
    fun `what is off for the repository can not be switched`() =
        runTest {
            workspace.answer = """{"state":"ready","entries":[{"name":"linear","status":"excluded"}]}"""
            val slow = SlowSwitch()
            val tools = tools(slow)
            tools.load()
            runCurrent()

            tools.switch("linear", isOn = true)
            runCurrent()

            assertFalse(tools.isOn("linear"))
            assertEquals(emptyList(), slow.asked)
        }

    private fun ChatTools.isOn(id: String) =
        state.value.tools
            .orEmpty()
            .first { it.id == id }
            .isOn

    private class SlowSwitch : ToolSwitch {
        val asked = mutableListOf<String>()
        val answers = CompletableDeferred<Unit>()

        override suspend fun set(
            toolId: String,
            isOn: Boolean,
        ) {
            asked += "$toolId $isOn"
            answers.await()
        }
    }

    private companion object {
        val CHAT = ChatAddress(WorkspaceAddress(Placement.Cloud, "org", "WORKSPACE"), "chat")
    }
}
