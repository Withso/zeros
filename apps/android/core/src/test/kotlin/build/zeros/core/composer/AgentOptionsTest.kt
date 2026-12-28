package build.zeros.core.composer

import build.zeros.core.CloudFailure
import build.zeros.core.FakeSavedReads
import build.zeros.core.Fixtures
import build.zeros.core.Placement
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.send.PromptSpeed
import build.zeros.core.send.choice
import build.zeros.core.send.options
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.time.Clock
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class AgentOptionsTest {
    private val firstChat =
        ChatAddress(
            WorkspaceAddress(Placement.Cloud, "org", "workspace"),
            "chat-1",
        )
    private val options = Fixtures.read<AgentOptions>("workspace-agent-options-response")
    private val claude = AgentChoice("claude", "claude-opus-5-5[1m]", "medium", "bypass")

    @Test
    fun `Fast belongs to the supported model and survives editing a saved message`() {
        val fast = claude.copy(speed = PromptSpeed.Fast)
        val capable =
            options.copy(
                agents =
                    options.agents.map { agent ->
                        agent.copy(models = agent.models.map { it.copy(supportsFast = it.id == claude.model) })
                    },
            )
        assertEquals(fast, capable.choice(fast.options?.choice))
        assertEquals(claude, options.choice(fast))
        assertNull(capable.choice(fast.copy(model = "claude-sonnet-5-5"))?.speed)
        assertEquals(PromptSpeed.Fast, capable.withPlan(fast, true).speed)
    }

    @Test
    fun `a chat keeps what it ran with while the workspace still offers it`() {
        val preferred = AgentChoice("cursor", "grok-4.7", "high", "plan")

        assertEquals(preferred, options.choice(preferred))
        assertEquals(preferred, options.choice(preferred, keeps = "cursor"))
    }

    @Test
    fun `a chat keeps the agent it began with`() {
        val picked = AgentChoice("claude", "claude-sonnet-5-5", permissionMode = "plan")

        assertEquals(AgentChoice("cursor", "grok-4.7", "xhigh", "plan"), options.choice(picked, keeps = "cursor"))
        assertEquals("cursor", options.choice(null, keeps = "cursor")?.agent)
        assertEquals(options.choice(picked), options.choice(picked, keeps = "claude"))
        // An agent that is no longer offered can't go on with the chat.
        assertNull(options.choice(null, keeps = "codex"))
    }

    @Test
    fun `without a wish the first agent and its defaults are taken`() {
        assertEquals(claude, options.choice(null))
    }

    @Test
    fun `an agent that is not set up is never chosen`() {
        assertEquals(listOf("claude", "cursor"), options.offered.map { it.id })
        assertEquals(listOf("codex"), options.notSetUp.map { it.id })
        assertEquals(
            claude.copy(permissionMode = "plan"),
            options.choice(AgentChoice("codex", "gpt-6", "high", "plan")),
        )
    }

    @Test
    fun `a model, an effort or a mode that is gone falls back to the default`() {
        assertEquals(claude, options.choice(AgentChoice("claude", "auto", "max", "ask")))
        assertEquals("low", options.choice(claude.copy(effort = "low"))?.effort)
        assertEquals("medium", options.choice(claude.copy(effort = "extreme"))?.effort)
        // This model knows no effort.
        assertNull(options.choice(claude.copy(model = "claude-haiku-4-5", effort = "high"))?.effort)
        // This one has no default, so the server takes its own.
        assertNull(options.choice(claude.copy(model = "claude-sonnet-5-5[1m]", effort = "ultracode"))?.effort)
        // Another model keeps the effort when it knows it.
        assertEquals("max", options.choice(claude.copy(model = "claude-sonnet-5-5[1m]", effort = "max"))?.effort)
    }

    @Test
    fun `without an agent there is no choice`() {
        val none =
            WireJson.decodeFromString<AgentOptions>(
                """{"workspaceId":"w","agents":[
                    {"id":"claude","name":"Claude","available":false,"defaultModel":null,"models":[]},
                    {"id":"newagent","name":"New","available":true,"defaultModel":"m",
                     "models":[{"id":"m","label":"M","effortLevels":[]}]}],
                    "permissionModes":[{"id":"bypass","label":"Full access"}],"defaultPermissionMode":"bypass"}""",
            )

        assertTrue(none.offered.isEmpty())
        assertNull(none.choice(claude))
        assertNull(AgentNames.button(none.choice(claude), none))
    }

    @Test
    fun `plan and ultracode change only the next message`() {
        val plan = checkNotNull(options.after(CommandAct.Plan, claude))
        assertTrue(plan.isPlan)
        assertEquals(claude, options.after(CommandAct.Plan, plan))
        assertEquals("ultracode", options.after(CommandAct.Ultracode, claude)?.effort)
        assertNull(options.after(CommandAct.Ultracode, claude.copy(model = "claude-haiku-4-5")))
        assertNull(options.after(CommandAct.Compact, claude))
    }

    @Test
    fun `the button names the model and the effort`() {
        assertEquals("Opus 5.5 High", AgentNames.button(claude.copy(effort = "high"), options))
        assertEquals("Haiku 4.5", AgentNames.button(claude.copy(model = "claude-haiku-4-5", effort = null), options))
        assertEquals(
            "Grok 4.7 Extra High",
            AgentNames.button(AgentChoice("cursor", "grok-4.7", "xhigh", "bypass"), options),
        )
        // The list of models couldn't load.
        assertEquals(
            "Opus 5.6 High",
            AgentNames.button(claude.copy(model = "claude-opus-5-6[1m]", effort = "high"), null),
        )
    }

    @Test
    fun `agents, models and efforts have the names of the frames`() {
        assertEquals(
            listOf("Claude Code", "Codex", "Cursor", "Gemini"),
            listOf("claude" to "Claude", "codex" to "Codex", "cursor" to "Cursor", "gemini" to "Gemini")
                .map { (id, name) -> AgentNames.agent(id, name) },
        )
        assertEquals(
            listOf("Low", "Medium", "High", "Extra High", "Max", "Ultracode", "newest"),
            listOf(
                "low",
                "medium",
                "high",
                "xhigh",
                "max",
                "ultracode",
                "newest",
            ).map { AgentNames.effort(it, "claude") },
        )
        assertEquals("Ultra", AgentNames.effort("ultracode", "codex"))
        assertEquals("Opus 5.5", AgentNames.model("Claude Opus 5.5", "Claude"))
        assertEquals("Claude Opus 5.5", AgentNames.model("Claude Opus 5.5", "Cursor"))
        assertEquals("Claude", AgentNames.model("Claude", "Claude"))
        assertEquals("Claudette 1", AgentNames.model("Claudette 1", "Claude"))
    }

    @Test
    fun `the id of a model reads as its name`() {
        mapOf(
            "claude-opus-5-5" to "Opus 5.5",
            "claude-opus-5-5[1m]" to "Opus 5.5",
            "claude-opus-5" to "Opus 5",
            "claude-haiku-4-5-20251001" to "Haiku 4.5",
            "claude-3-5-sonnet-20241022" to "Sonnet 3.5",
            "claude-next" to "claude-next",
            "gpt-6.2-sol" to "gpt-6.2-sol",
            "default" to "default",
        ).forEach { (id, name) -> assertEquals(name, AgentNames.model(id)) }
    }

    @Test
    fun `models that can't load leave the last ones and can be tried again`() =
        runTest {
            var answer = CompletableDeferred<AgentOptions>()
            val offered = OfferedAgents(options.workspaceId.uppercase(), backgroundScope) { answer.await() }

            fun load(finish: CompletableDeferred<AgentOptions>.() -> Unit): OfferedAgents.State {
                answer = CompletableDeferred()
                offered.load()
                runCurrent()
                assertTrue(offered.state.value.isLoading)
                answer.finish()
                runCurrent()
                return offered.state.value
            }
            val failure = CloudFailure(CloudFailure.Reason.Unreachable)

            assertEquals(OfferedAgents.State(hasFailed = true), load { completeExceptionally(failure) })
            assertEquals(OfferedAgents.State(options), load { complete(options) })
            assertEquals(OfferedAgents.State(options, hasFailed = true), load { completeExceptionally(failure) })
            // The answer for another workspace is none.
            assertTrue(load { complete(options.copy(workspaceId = "other")) }.hasFailed)
        }

    @Test
    fun `what a person chose stays for the next message and the next chat`() =
        runTest {
            val account = AccountKey("alpha", "me")
            val saved = FakeSavedReads()
            val high = claude.copy(effort = "high")

            fun start() = AgentChoices(account, saved, backgroundScope, Clock.systemUTC()).also { runCurrent() }
            val choices = start()
            assertNull(choices.last.value)
            choices.choose(firstChat, high)
            runCurrent()
            assertEquals(mapOf(firstChat to high), choices.chats.value)

            // The next start of the app.
            assertEquals(high, start().last.value)

            // Plan stays with its chat.
            choices.choose(firstChat, high.copy(permissionMode = "plan"))
            assertEquals(high, options.choice(choices.last.value))
            // The server takes no empty mode, and a new chat can begin before the list of agents is there.
            assertEquals(AgentChoice.FULL, choices.last.value?.permissionMode)
            assertEquals(true, choices.chats.value[firstChat]?.isPlan)

            choices.sent(firstChat)
            assertEquals(emptyMap(), choices.chats.value)
        }

    @Test
    fun `a choice made before the saved one was read is kept`() =
        runTest {
            val account = AccountKey("alpha", "me")
            val saved = FakeSavedReads()
            AgentChoices(account, saved, backgroundScope, Clock.systemUTC()).choose(firstChat, claude)
            runCurrent()

            val choices = AgentChoices(account, saved, backgroundScope, Clock.systemUTC())
            choices.choose(firstChat.copy(chatId = "chat-2"), claude.copy(effort = "max"))
            runCurrent()

            assertEquals("max", choices.last.value?.effort)
        }
}
