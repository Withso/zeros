package build.zeros.core.above

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import build.zeros.core.live.text
import build.zeros.core.send.CancelCause
import build.zeros.core.send.MessageContent
import build.zeros.core.send.PermissionMode
import build.zeros.core.send.PromptPart
import build.zeros.core.send.PromptSpeed
import build.zeros.core.send.PromptState
import build.zeros.core.send.SendOptions
import build.zeros.core.trouble.LostWork
import build.zeros.core.trouble.Trouble
import build.zeros.core.trouble.Trouble.Action
import build.zeros.core.trouble.TroubledChat
import build.zeros.core.trouble.TroubledChat.Companion.provider
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

private val FAILED: TroubledChat.() -> Unit = {
    prompt("u1", status = "failed")
    failure("u1")
}

private val TOO_LONG: TroubledChat.() -> Unit = { prompt("u1", stopReason = "prompt_too_long") }

/** What a tap on the card does. */
class HelpTest {
    @Test
    fun theSecondModelGetsTheLongRequestAfterRestart() =
        desk { phone ->
            val words = "x".repeat(140_000) + "Review both"
            val screen =
                phone.shown {
                    row(
                        "u1",
                        "text",
                        """{"role":"user","text":"Review both","retryText":"$words",
                            "turnSummary":{"status":"failed","agentId":"claude"}}""",
                    )
                    failure("u1", provider("model-unavailable"))
                }
            phone.taps(screen, Action.TryAgain)
            val first =
                phone.chat.prompts.items
                    .single()
            assertEquals(words.length, first.text.length)
            val bubble = first.request.getValue("bubble") as JsonObject
            assertEquals("Continue", bubble.text("displayText"))
            first.state = PromptState.Failed
            first.begun = true
            phone.shows {
                row(
                    first.id,
                    "text",
                    """{"role":"user","text":"Continue","turnSummary":{"status":"failed","agentId":"claude"}}""",
                )
                failure(first.id, provider("model-unavailable"))
            }
            phone.pass(1.minutes)
            screen.leaves()
            phone.start()
            phone.live(LiveState.Idle)
            val again = phone.opens()
            phone.pass(1.minutes)
            phone.taps(again, Action.TryAgain)
            assertEquals(2, phone.chat.prompts.items.size)
            val second =
                phone.chat.prompts.items
                    .last()
            assertEquals(words.length, second.text.length)
            assertEquals(true, second.text == words)
        }

    @Test
    fun aFailedManualCompactionSupersedesTheProviderFailure() =
        desk { phone ->
            val screen =
                phone.shown {
                    prompt("u1", status = "failed")
                    failure("u1", provider("provider-error"))
                    tool("compaction", "failed", extra = ""","rawInput":{"trigger":"manual"}""", at = now + 120_000)
                }
            val card = assertIs<Trouble.TooLong>(screen.trouble)
            assertEquals(true, card.failed)
            assertEquals(listOf(Action.Compact), card.actions)
        }

    @Test
    fun aLongPromptStillFitsAfterChoosingAModel() =
        desk { phone ->
            val words = "abc ".repeat(35000)
            val screen =
                phone.shown {
                    row(
                        "u1",
                        "text",
                        """{"id":"u1","role":"user","text":"$words","createdAt":$now,
                "turnSummary":{"status":"failed","agentId":"claude","endedAt":$now}}""",
                    )
                    failure("u1", provider("model-unavailable"))
                }
            phone.taps(screen, Action.TryAgain)
            assertEquals(1, phone.chat.prompts.items.size)
            assertEquals(
                words,
                phone.chat.prompts.texts
                    .single(),
            )
        }

    private fun DeskPhone.shown(
        options: () -> SendOptions? = { null },
        build: TroubledChat.() -> Unit,
    ): DeskPhone.Screen {
        start()
        live(LiveState.Idle)
        shows(build = build)
        return opens(options = options)
    }

    private fun DeskPhone.taps(
        screen: DeskPhone.Screen,
        action: Action,
    ) {
        screen.desk.act(assertNotNull(screen.trouble), action)
        pass()
    }

    @Test
    fun `trying again sends the same words as a new message, once`() =
        desk { phone ->
            val screen = phone.shown(build = FAILED)
            val trouble = assertNotNull(screen.trouble)
            screen.desk.act(trouble, Action.TryAgain)
            screen.desk.act(trouble, Action.TryAgain)
            phone.pass()
            val message =
                phone.chat.prompts.items
                    .single()
            assertEquals("Fix the tests", message.text)
            assertNotEquals("u1", message.id)
            assertEquals(
                "claude" to "claude-opus-5-6",
                message.request.text("agentId") to message.request.text("model"),
            )
            assertNull(message.request["permissionMode"])
            assertNull(screen.trouble)
            assertEquals(emptyList(), screen.events)
        }

    @Test
    fun `it runs with what the composer shows now`() =
        desk { phone ->
            val options = SendOptions(AgentId.Claude, "claude-sonnet-5", "high", PermissionMode.Plan)
            val screen = phone.shown({ options }, FAILED)
            phone.taps(screen, Action.TryAgain)
            val request =
                phone.chat.prompts.items
                    .single()
                    .request
            assertEquals(
                listOf("claude-sonnet-5", "high", "plan"),
                listOf("model", "effort", "permissionMode").map { request.text(it) },
            )
        }

    @Test
    fun `a message of this phone goes again with the files that the session doesn't have`() =
        desk { phone ->
            phone.start()
            phone.live(LiveState.Idle)
            val screen = phone.opens()
            val image = PromptPart.Image("aGk=", "image/png")
            val content = MessageContent("Look", listOf(PromptPart.Text("Look"), image), draft = "the composer's")
            screen.desk.sender.send(content, SendOptions(AgentId.Claude))
            phone.pass()
            val first = phone.chat.prompts["Look"]
            first.state = PromptState.Failed
            first.begun = true
            phone.shows {
                prompt(first.id, status = "failed")
                failure(first.id)
            }
            phone.pass(1.minutes)
            phone.taps(screen, Action.TryAgain)
            val (before, after) = phone.chat.prompts.items
            assertEquals(before.request["prompt"], after.request["prompt"])
            assertNotEquals(before.id, after.id)
        }

    @Test
    fun `files that nobody here has go back to the message field with the words`() =
        desk { phone ->
            val files = """"attachments":[{"name":"a.png","mimeType":"image/png","kind":"image"}]"""
            val screen =
                phone.shown {
                    row("u1", "text", """{"role":"user","text":"Look",$files,"turnSummary":{"status":"failed"}}""")
                    failure("u1")
                }
            phone.taps(screen, Action.TryAgain)
            assertEquals(listOf<DeskEvent>(DeskEvent.Returned("Look", hadFiles = true)), screen.events)
            assertEquals(emptyList(), phone.chat.prompts.items)
        }

    @Test
    fun `an answer that stopped in the middle goes on`() =
        desk { phone ->
            val screen = phone.shown { prompt("u1", stopReason = "max_tokens") }
            assertIs<Trouble.CutOff>(screen.trouble)
            phone.taps(screen, Action.Continue)
            assertEquals(listOf("Continue"), phone.chat.prompts.texts)
            assertNotEquals(
                "0e8c9e0b-2dcf-5750-96e5-166e1d702164",
                phone.chat.prompts.items
                    .single()
                    .id,
            )
        }

    @Test
    fun retryingAnUnrecognizedSpeedDoesNotSubstituteTheCurrentChoice() =
        desk { phone ->
            val screen =
                phone.shown({ SendOptions(AgentId.Claude, "other", speed = PromptSpeed.Fast) }) {
                    row(
                        "u1",
                        "text",
                        """{"role":"user","text":"Fix the tests",
                            "turnSummary":{"status":"failed","agentId":"claude","run":{"model":"old","speed":"ultrafast"}}}""",
                    )
                    failure("u1")
                }
            phone.taps(screen, Action.TryAgain)
            assertNull(
                phone.chat.prompts.items
                    .single()
                    .request["speed"],
            )
        }

    @Test
    fun aReplacementModelDoesNotInheritTheUnavailableModelsSpeed() =
        desk { phone ->
            var choice: SendOptions? = null
            val screen =
                phone.shown({ choice }) {
                    row(
                        "u1",
                        "text",
                        """{"role":"user","text":"Fix the tests",
                            "turnSummary":{"status":"failed","agentId":"claude","run":{"model":"old","speed":"fast"}}}""",
                    )
                    failure("u1", provider("model-unavailable"))
                }
            phone.taps(screen, Action.ChooseModel)
            choice = SendOptions(AgentId.Claude, "claude-sonnet-5")
            phone.taps(screen, Action.TryAgain)
            assertEquals(
                "off",
                phone.chat.prompts.items
                    .single()
                    .request
                    .text("speed"),
            )
        }

    @Test
    fun `what only the screen can do is handed to it`() =
        desk { phone ->
            val screen =
                phone.shown {
                    prompt("u1", status = "failed")
                    failure("u1", provider("model-unavailable"))
                }
            val trouble = assertIs<Trouble.ModelUnavailable>(screen.trouble)
            phone.taps(screen, Action.ChooseModel)
            assertEquals(listOf<DeskEvent>(DeskEvent.Asked(trouble, Action.ChooseModel)), screen.events)
            assertEquals(emptyList(), phone.chat.prompts.items)
            // The person chose one.
            phone.taps(screen, Action.TryAgain)
            assertEquals(listOf("Fix the tests"), phone.chat.prompts.texts)
        }

    @Test
    fun `signing in to a tool opens the page that the server names, with the settings as they are`() =
        desk { phone ->
            val screen = phone.shown { prompt("u1").signIn("mcp-tool-call").answer() }
            val trouble = assertIs<Trouble.ToolSignIn>(screen.trouble)
            val config = """{"url":"https://mcp.example.com","headers":{}}"""
            phone.tools +=
                """{"extensions":[{"id":"${trouble.serverId}","revision":4,"config":$config,"name":"Linear"}]}"""
            phone.tools +=
                """{"attemptId":"a","authorizationUrl":"https://example.com/sign-in?state=1","expiresAt":1}"""
            phone.taps(screen, Action.SignIn)
            assertEquals(listOf<DeskEvent>(DeskEvent.OpenPage("https://example.com/sign-in?state=1")), screen.events)
            assertEquals(
                """{"config":$config,"extensionId":"${trouble.serverId}","expectedRevision":4}""",
                phone.asked
                    .last()
                    .body
                    ?.decodeToString(),
            )
            assertEquals(trouble, screen.trouble)
        }

    @Test
    fun `a tool that is gone, or a page that isn't safe, opens nothing`() =
        desk { phone ->
            val screen = phone.shown { prompt("u1").signIn("mcp-tool-call").answer() }
            val trouble = assertIs<Trouble.ToolSignIn>(screen.trouble)
            phone.tools += """{"extensions":[]}"""
            phone.taps(screen, Action.SignIn)
            phone.tools += """{"extensions":[{"id":"${trouble.serverId}","revision":4,"config":{}}]}"""
            phone.tools += """{"authorizationUrl":"http://example.com/sign-in"}"""
            phone.taps(screen, Action.SignIn)
            assertEquals(List<DeskEvent>(2) { DeskEvent.NotDone(trouble, Action.SignIn) }, screen.events)
        }

    @Test
    fun `lost work that the person has seen is forgotten on the server as well`() =
        desk { phone ->
            val lost = LostWork(ServerValue.Known(LostWork.Restored.Nothing), "2026-12-24T18:20:00.000Z")
            phone.workspace = phone.workspace?.copy(lostWork = lost)
            val screen = phone.shown { prompt("u1").answer() }
            assertIs<Trouble.WorkLost>(screen.trouble)
            phone.taps(screen, Action.Dismiss)
            assertNull(screen.trouble)
            assertEquals(listOf("lost-work"), phone.starts)
        }

    @Test
    fun `an action that the card doesn't have, or of a card that is gone, does nothing`() =
        desk { phone ->
            val screen = phone.shown(build = FAILED)
            val trouble = assertNotNull(screen.trouble)
            screen.desk.act(trouble, Action.Recover)
            screen.desk.act(trouble, Action.Dismiss)
            screen.desk.act(Trouble.CutOff("u1", listOf(Action.Continue)), Action.Continue)
            phone.pass()
            assertEquals(emptyList(), phone.starts)
            assertEquals(emptyList(), phone.chat.prompts.items)
            assertEquals(trouble, screen.trouble)
        }

    @Test
    fun `a message that can't be saved leaves the card, and the screen hears of it`() =
        desk { phone ->
            val screen = phone.shown(build = FAILED)
            val trouble = assertNotNull(screen.trouble)
            phone.savedSends.isFull = true
            phone.taps(screen, Action.TryAgain)
            assertEquals(listOf<DeskEvent>(DeskEvent.NotDone(trouble, Action.TryAgain)), screen.events)
            assertEquals(trouble, screen.trouble)
            phone.savedSends.isFull = false
            phone.taps(screen, Action.TryAgain)
            assertEquals(1, phone.chat.prompts.items.size)
        }

    @Test
    fun `another model doesn't send again what another chat wrote`() =
        desk { phone ->
            val screen =
                phone.shown {
                    prompt("u1", status = "failed", isFromOtherChat = true)
                    failure("u1", cloud = provider("model-unavailable"))
                }
            phone.taps(screen, Action.TryAgain)
            assertEquals(emptyList(), phone.chat.prompts.items)
            assertEquals(emptyList(), screen.events)
        }

    @Test
    fun `a workspace that failed is recovered, and the message that it lost goes again`() =
        desk { phone ->
            phone.workspace =
                phone.workspace?.copy(state = ServerValue.Known(WorkspaceState.Failed), recoverable = true)
            phone.chat.prompts.others("u1").apply {
                state = PromptState.Cancelled
                startFailed = true
            }
            phone.start()
            phone.live(LiveState.Idle)
            phone.shows {
                prompt("u0")
                prompt("other-u1", status = null)
            }
            val screen = phone.opens()
            phone.pass(10.seconds)
            assertEquals(Trouble.DidNotStart(true, "other-u1", listOf(Action.Recover)), screen.trouble)
            screen.desk.act(assertNotNull(screen.trouble), Action.Recover)
            phone.pass()
            assertEquals(listOf("recover"), phone.starts)
            assertEquals(setOf(null, Action.Recover), screen.states.map { it.doing }.toSet())
            assertNull(screen.state.doing)
            assertEquals(
                "Fix the tests",
                phone.chat.prompts.texts
                    .last(),
            )
            assertEquals(2, phone.chat.prompts.items.size)
        }

    @Test
    fun `a second tap while the first one works does nothing`() =
        desk { phone ->
            phone.workspace =
                phone.workspace?.copy(state = ServerValue.Known(WorkspaceState.Failed), recoverable = true)
            val screen = phone.shown { prompt("u1") }
            val starting = CompletableDeferred<Unit>()
            phone.holdStart = starting
            phone.taps(screen, Action.Recover)
            assertEquals(Action.Recover, screen.state.doing)
            phone.taps(screen, Action.Recover)
            starting.complete(Unit)
            phone.pass(3.minutes)
            assertEquals(listOf("recover"), phone.starts)
            assertEquals(emptyList(), screen.events)
        }

    @Test
    fun `a start that is refused, or that nothing follows, leaves the card`() =
        desk { phone ->
            phone.workspace =
                phone.workspace?.copy(
                    state = ServerValue.Known(WorkspaceState.Failed),
                    errorCode = "checkpoint_restore_failed",
                )
            val screen = phone.shown { prompt("u1") }
            val trouble = Trouble.DidNotStart(true, null, listOf(Action.Start))
            assertEquals(trouble, screen.trouble)
            phone.startRefusal = 409
            phone.taps(screen, Action.Start)
            assertEquals(listOf<DeskEvent>(DeskEvent.NotDone(trouble, Action.Start)), screen.events)
            assertNull(screen.state.doing)
            assertEquals(trouble, screen.trouble)

            phone.startRefusal = null
            phone.taps(screen, Action.Start)
            assertNull(screen.trouble)
            assertEquals(listOf("start", "start"), phone.starts)
        }

    @Test
    fun `a workspace that is just being stopped is started after that`() =
        desk { phone ->
            phone.isStopping = true
            phone.workspace =
                phone.workspace?.copy(
                    state = ServerValue.Known(WorkspaceState.Failed),
                    errorCode = "checkpoint_restore_failed",
                )
            val screen = phone.shown { prompt("u1") }
            phone.taps(screen, Action.Start)
            assertNull(screen.trouble)
            assertEquals(listOf("start", "restart"), phone.starts)
        }

    @Test
    fun `a session that got too long makes room and then takes the message`() =
        desk { phone ->
            val screen = phone.shown(build = TOO_LONG)
            phone.connects()
            assertIs<Trouble.TooLong>(screen.trouble)
            phone.taps(screen, Action.Compact)
            phone.hears("AGENT_LOAD_SESSION", """"sessionId":"exec-1","executionId":"exec-1"""", "AGENT_SESSION_LOADED")
            val request = phone.hears("AGENT_COMPACT")
            assertEquals(
                listOf("claude", "exec-1", "exec-1"),
                listOf("agentId", "sessionId", "executionId").map { request.text(it) },
            )
            phone.shows {
                TOO_LONG()
                tool("compaction", "in_progress", at = now + 120_000)
            }
            assertEquals(Action.Compact, screen.state.doing)
            assertNull(screen.trouble)
            // Also when the person doesn't wait for it.
            screen.leaves()
            phone.pass(5.minutes)
            assertEquals(emptyList(), phone.chat.prompts.items)
            phone.shows {
                TOO_LONG()
                tool("compaction", "completed", at = now + 120_000)
            }
            phone.pass()
            assertEquals(listOf("Fix the tests"), phone.chat.prompts.texts)
            assertEquals(
                "0e8c9e0b-2dcf-5750-96e5-166e1d702164",
                phone.chat.prompts.items
                    .single()
                    .id,
            )
            assertNull(screen.state.doing)
        }

    @Test
    fun `a workspace that sleeps is woken to make room`() =
        desk { phone ->
            phone.workspace = phone.workspace?.copy(state = ServerValue.Known(WorkspaceState.Stopped))
            phone.machine.refusal = 409 to "cloud_workspace_not_running"
            val screen = phone.shown(build = TOO_LONG)
            assertIs<Trouble.TooLong>(screen.trouble)
            phone.taps(screen, Action.Compact)
            assertEquals(listOf("start"), phone.starts)
            assertEquals(Action.Compact, screen.state.doing)
            phone.pass(20.seconds)
            phone.machine.refusal = null
            phone.changes(WorkspaceState.Running)
            phone.pass()
            phone.connects()
            phone.hears("AGENT_LOAD_SESSION", """"sessionId":"exec-1","executionId":"exec-1"""", "AGENT_SESSION_LOADED")
            phone.hears("AGENT_COMPACT")
            phone.shows {
                TOO_LONG()
                tool("compaction", "completed", at = now + 120_000)
            }
            phone.pass()
            assertEquals(listOf("Fix the tests"), phone.chat.prompts.texts)
            assertEquals(emptyList(), screen.events)
        }

    @Test
    fun `room that couldn't be made leaves the card`() =
        desk { phone ->
            val screen = phone.shown(build = TOO_LONG)
            phone.connects()
            val trouble = assertIs<Trouble.TooLong>(screen.trouble)
            phone.taps(screen, Action.Compact)
            phone.hears("AGENT_LOAD_SESSION", """"code":"session-expired","message":"Over"""", "AGENT_ERROR")
            phone.pass()
            assertEquals(listOf<DeskEvent>(DeskEvent.NotDone(trouble, Action.Compact)), screen.events)

            phone.taps(screen, Action.Compact)
            phone.hears("AGENT_LOAD_SESSION", """"sessionId":"exec-1","executionId":"exec-1"""", "AGENT_SESSION_LOADED")
            phone.hears("AGENT_COMPACT", """"code":"VALIDATION_FAILED","message":"Nothing to compact"""", "AGENT_ERROR")
            phone.pass()
            assertEquals(1, screen.events.size)
            assertEquals(trouble.copy(failed = true), screen.trouble)

            // A workspace that says nothing.
            phone.taps(screen, Action.Compact)
            phone.hears("AGENT_LOAD_SESSION", """"sessionId":"exec-1","executionId":"exec-1"""", "AGENT_SESSION_LOADED")
            phone.pass(2.minutes)
            assertEquals(2, screen.events.size)
            assertEquals(trouble.copy(failed = true), screen.trouble)
            assertEquals(emptyList(), phone.chat.prompts.items)
        }

    @Test
    fun `a message that someone sent while room was made isn't followed by the old one`() =
        desk { phone ->
            val screen = phone.shown(build = TOO_LONG)
            phone.connects()
            phone.taps(screen, Action.Compact)
            phone.hears("AGENT_LOAD_SESSION", """"sessionId":"exec-1","executionId":"exec-1"""", "AGENT_SESSION_LOADED")
            phone.shows {
                TOO_LONG()
                tool("compaction", "completed", at = now + 120_000)
                prompt("u2", status = "running")
            }
            phone.pass()
            assertEquals(emptyList(), phone.chat.prompts.items)
            assertEquals(emptyList(), screen.events)
            assertNull(screen.state.doing)
        }

    @Test
    fun `a turn that the workspace lost goes on with Continue`() =
        desk { phone ->
            phone.chat.prompts.others("u1").apply {
                state = PromptState.Cancelled
                cause = CancelCause.WorkspaceSlept
            }
            val screen = phone.shown { prompt("other-u1", status = "running") }
            phone.pass(3.seconds)
            assertIs<Trouble.FellAsleep>(screen.trouble)
            phone.taps(screen, Action.Continue)
            assertEquals(
                "Continue",
                phone.chat.prompts.texts
                    .last(),
            )
        }
}
