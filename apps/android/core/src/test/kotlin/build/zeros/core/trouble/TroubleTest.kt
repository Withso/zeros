package build.zeros.core.trouble

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import build.zeros.core.trouble.Trouble.Action
import build.zeros.core.trouble.TroubledChat.Companion.LINEAR
import build.zeros.core.trouble.TroubledChat.Companion.ME
import build.zeros.core.trouble.TroubledChat.Companion.SENTRY
import build.zeros.core.trouble.TroubledChat.Companion.START
import build.zeros.core.trouble.TroubledChat.Companion.at
import build.zeros.core.trouble.TroubledChat.Companion.chat
import build.zeros.core.trouble.TroubledChat.Companion.end
import build.zeros.core.trouble.TroubledChat.Companion.provider
import build.zeros.core.trouble.TroubledChat.Companion.workspace
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull

/** Each trouble by itself. [TroubleOrderTest] has what happens when several come together. */
class TroubleTest {
    @Test
    fun `a full context can offer compact only with the current capability`() {
        val input = facts { prompt("u7", "failed", agent = "cursor") }
        val history = checkNotNull(input.transcript)
        val row = history.messages.single().copy(contextFull = true)
        val marked = input.copy(transcript = history.copy(messages = listOf(row)))
        val unavailable = Trouble.TooLong("u7", false, listOf(Action.NewChat))
        assertEquals(unavailable, trouble(marked))
        assertEquals(unavailable, trouble(marked.copy(canCompact = false)))
        assertEquals(Trouble.TooLong("u7", true, listOf(Action.Compact)), trouble(marked.copy(canCompact = true)))
        val full = facts { prompt("u7", stopReason = "prompt_too_long") }
        assertEquals(unavailable, trouble(full.copy(canCompact = false)))
        val shared = workspace { copy(following = false) }
        assertEquals(unavailable, trouble(full.copy(workspace = shared, canCompact = true)))
    }

    @Test
    fun `only a marked failure of this turn offers another model`() {
        val overloaded = end("u7", TurnEnd.State.Failed).copy(modelOverloaded = true)
        assertIs<Trouble.ModelUnavailable>(ended(overloaded, "failed"))
        assertNull(ended(overloaded.copy(state = ServerValue.Known(TurnEnd.State.Completed)), "completed"))
        assertIs<Trouble.StoppedWorking>(ended(overloaded.copy(modelOverloaded = false), "failed"))
    }

    private val claude: ServerValue<AgentId> = ServerValue.Known(AgentId.Claude)

    private fun facts(build: TroubledChat.() -> Unit) =
        TroubleFacts(ME, chat(build).transcript, LiveState.Idle, workspace())

    private fun failed(
        cloud: String?,
        message: String = "The agent could not complete this request.",
        code: String? = null,
        change: TroubleFacts.() -> TroubleFacts = { this },
    ) = trouble(facts { prompt("u7", "failed").answer("I'll look.").failure("u7", cloud, message, code) }.change())

    private fun ended(
        end: TurnEnd,
        status: String = "running",
        change: TroubleFacts.() -> TroubleFacts = { this },
    ) = trouble(facts { prompt("u7", status).answer("I'll look.") }.copy(ends = listOf(end)).change())

    private fun stopped(words: String? = null) = Trouble.StoppedWorking("u7", words, listOf(Action.TryAgain))

    @Test
    fun `a failed turn says what the agent said, or nothing more`() {
        assertEquals(stopped(), failed(null))
        assertEquals(stopped(), failed(null, "The turn failed."))
        assertEquals(stopped(), failed(null, "Codex: "))
        assertEquals(stopped("Effort max is not supported."), failed(null, "Codex: Effort max is not supported."))
        assertEquals(stopped("The folder is gone."), failed(null, "\u2237 Claude Code error: The folder is gone."))
        assertEquals(stopped("x".repeat(2_000)), failed(null, "x".repeat(50_000)))
        val unreachable = "The provider could not be reached or is temporarily unavailable. Try again later."
        assertEquals(stopped(unreachable), failed(provider("provider-unavailable"), unreachable))
    }

    @Test
    fun `a failed turn without a notice is the plain card`() {
        assertEquals(stopped(), trouble(facts { prompt("u7", "failed").answer() }))
        assertEquals(stopped(), trouble(facts { prompt("u7", "failed", "max_turn_requests").answer() }))
    }

    @Test
    fun `a reason of a newer server is never guessed`() {
        assertEquals(stopped("The moon is full."), failed(provider("moon-phase"), "The moon is full."))
        assertEquals(stopped("It rains."), failed("""{"source":"weather","reason":"rate-limited"}""", "It rains."))
        assertEquals(stopped("Hm."), failed("""{"source":"provider"}""", "Hm."))
    }

    @Test
    fun `a passing problem with the login asks for no sign-in`() {
        val message = "The cloud provider connection is unavailable. Zeros is waiting for renewed credentials."
        assertEquals(stopped(), failed(provider("credentials-unavailable"), message))
    }

    @Test
    fun `trying again is not offered where only an admin can help`() {
        val advice = "This organization reached its spending limit. Review the organization budget."
        val expected = Trouble.StoppedWorking("u7", advice, emptyList())
        assertEquals(expected, failed(null, advice, "organizationSpendLimitExceeded"))
    }

    @Test
    fun `a message from another chat isn't sent again from here`() {
        fun failed(cloud: String? = null) =
            facts { prompt("u7", "failed", isFromOtherChat = true).failure(cloud = cloud) }.let(::trouble)
        assertEquals(emptyList(), assertIs<Trouble.StoppedWorking>(failed()).actions)
        assertEquals(emptyList(), assertIs<Trouble.UsageLimit>(failed(provider("rate-limited"))).actions)
        val model = assertIs<Trouble.ModelUnavailable>(failed(provider("model-unavailable")))
        assertEquals(listOf(Action.ChooseModel), model.actions)
        val end = end("u7", TurnEnd.State.Failed)
        val undelivered = facts { prompt("u7", status = null, isFromOtherChat = true) }.copy(ends = listOf(end))
        assertEquals(Trouble.NotDelivered("u7", emptyList()), trouble(undelivered))
        assertEquals(
            listOf(Action.Continue),
            facts {
                prompt("u7", stopReason = "max_tokens", isFromOtherChat = true)
            }.let(::trouble)?.actions,
        )
    }

    @Test
    fun `a machine that started again in the middle stopped the agent`() {
        assertEquals(stopped(), ended(end("u7", TurnEnd.State.Interrupted)))
        assertEquals(stopped(), ended(end("u7", TurnEnd.State.Interrupted), "failed"))
        assertNull(ended(end("u7", TurnEnd.State.Interrupted), "completed"), "the agent was done before")
    }

    @Test
    fun `a message that no agent got was not delivered`() {
        val lost = end("u8", TurnEnd.State.Failed)
        val expected = Trouble.NotDelivered("u8", listOf(Action.TryAgain))
        assertEquals(expected, ended(lost, "completed"))
        assertEquals(expected, trouble(TroubleFacts(ME, ends = listOf(lost))), "the first message of a chat")
        assertEquals(stopped().copy(turnId = "u8"), ended(lost.copy(begun = true), "completed"))
        val recorded = facts { prompt("u7", status = null) }.copy(ends = listOf(end("u7", TurnEnd.State.Failed)))
        assertEquals(expected.copy(turnId = "u7"), trouble(recorded))
    }

    @Test
    fun `background work that fails after a complete answer can be continued`() {
        val message = "Claude disconnected before its background work finished."
        val chat: TroubledChat.() -> Unit = {
            prompt("u7").answer().failure(message = message, code = "claude-background-transport-closed")
        }
        assertEquals(Trouble.StoppedWorking("u7", message, listOf(Action.Continue)), trouble(facts(chat)))
        val login: TroubledChat.() -> Unit = {
            prompt("u7").answer().failure(cloud = provider("rate-limited"), code = "claude-background-failed")
        }
        assertEquals(Trouble.UsageLimit("u7", null, listOf(Action.Continue)), trouble(facts(login)))
        val recovered: TroubledChat.() -> Unit = {
            chat()
            warning("claude-background-recovered", "Claude continued successfully.")
        }
        assertNull(trouble(facts(recovered)))
    }

    @Test
    fun `a usage limit is known by how the turn ended or by its failure`() {
        val named =
            facts {
                prompt("u7", stopReason = "blocking_limit").answer()
                warning(
                    "claude-rate-limit:five_hour",
                    "Claude has reached its usage limit. Wait for the limit to reset.",
                )
            }
        assertEquals(Trouble.UsageLimit("u7", null, listOf(Action.Continue)), trouble(named))
        assertEquals(Trouble.UsageLimit("u7", null, listOf(Action.TryAgain)), failed(provider("rate-limited")))
        val until = at(1_798_297_200_000)
        val timed = failed(provider("rate-limited", ""","retryAt":1798297200000"""))
        assertEquals(Trouble.UsageLimit("u7", until, listOf(Action.TryAgain)), timed)
        for (broken in listOf("0", "-5", "\"4 PM\"", "null", "1.5", "99999999999999999999")) {
            val limit = failed(provider("rate-limited", ""","retryAt":$broken"""))
            assertEquals(Trouble.UsageLimit("u7", null, listOf(Action.TryAgain)), limit, broken)
        }
    }

    @Test
    fun `a usage limit that is only a warning is no trouble`() {
        val warned = facts { prompt("u7").warning("claude-rate-limit:five_hour", "Extra usage is available.").answer() }
        assertNull(trouble(warned))
    }

    @Test
    fun `the time of a warning counts once the server keeps it`() {
        val named =
            facts {
                prompt("u7", stopReason = "blocking_limit")
                warning("claude-rate-limit:five_hour", "Limit.", extra = ""","retryAt":1798297200000""")
            }
        assertEquals(at(1_798_297_200_000), assertIs<Trouble.UsageLimit>(trouble(named)).until)
    }

    @Test
    fun `a missing login belongs to the creator, whoever sent the message`() {
        val own = Trouble.SignedOut("u7", claude, Trouble.Login.Own, false, emptyList())
        val theirs = own.copy(login = Trouble.Login.Creators)
        val auth = provider("auth-required")
        assertEquals(own, failed(auth))
        assertEquals(own, failed(provider("auth-required", ""","loginRequiredFrom":"creator"""")))
        val shared: TroubleFacts.() -> TroubleFacts = {
            copy(workspace = workspace { copy(creatorUserId = "maya", canExecute = true) })
        }
        assertEquals(theirs, failed(auth, change = shared))
        assertEquals(theirs, failed(provider("auth-required", ""","loginRequiredFrom":"self""""), change = shared))
        assertEquals(own.copy(login = null), failed(auth, change = { copy(workspace = null) }))
        val said =
            failed(provider("auth-required", ""","loginRequiredFrom":"creator""""), change = { copy(workspace = null) })
        assertEquals(theirs, said)
        assertEquals(own.copy(needsVerification = true), failed(provider("verification-required")))
    }

    @Test
    fun `one can try again as soon as the login is back`() {
        val auth = provider("auth-required")
        val back = failed(auth, change = { copy(availableAgents = setOf(AgentId.Claude)) })
        assertEquals(listOf(Action.TryAgain), back?.actions)
        assertEquals(emptyList(), failed(auth, change = { copy(availableAgents = setOf(AgentId.Codex)) })?.actions)
        val unnamed = """{"source":"provider","reason":"auth-required"}"""
        assertEquals(claude, assertIs<Trouble.SignedOut>(failed(unnamed)).agent, "the turn names it")
        val future = """{"source":"provider","provider":"grok","reason":"auth-required"}"""
        val grok = failed(future, change = { copy(availableAgents = AgentId.entries.toSet()) })
        assertEquals(ServerValue.Unknown("grok"), assertIs<Trouble.SignedOut>(grok).agent)
        assertEquals(emptyList(), grok.actions)
    }

    @Test
    fun `a model that isn't available is named by the turn`() {
        val expected = Trouble.ModelUnavailable("u7", "claude-opus-5-6", listOf(Action.ChooseModel))
        assertEquals(expected, failed(provider("model-unavailable")))
        val cloud = provider("model-unavailable")
        val end = end("u7", TurnEnd.State.Failed).copy(begun = true)
        val nameless = facts { prompt("u7", status = null).failure(cloud = cloud) }.copy(ends = listOf(end))
        assertEquals(expected.copy(model = null), trouble(nameless))
    }

    @Test
    fun `a lost session needs a new chat, and a missing creator an admin`() {
        assertEquals(Trouble.ChatLost("u7", listOf(Action.NewChat)), failed(provider("session-expired")))
        assertEquals(Trouble.CreatorMissing("u7", listOf(Action.TryAgain)), failed(provider("creator-required")))
        val without =
            failed(
                provider("creator-required"),
                change = { copy(workspace = workspace { copy(creatorUserId = null) }) },
            )
        assertEquals(Trouble.CreatorMissing("u7", emptyList()), without, "nobody can send before there is one")
    }

    private fun tooLong(
        agent: String = "claude",
        workspace: Workspace? = workspace(),
        after: TroubledChat.() -> Unit = {},
    ) = trouble(
        facts { prompt("u7", stopReason = "prompt_too_long", agent = agent).after() }.copy(workspace = workspace),
    )

    @Test
    fun `a chat that is too long can be made shorter where the server does that`() {
        val compact = Trouble.TooLong("u7", true, listOf(Action.Compact))
        val new = Trouble.TooLong("u7", false, listOf(Action.NewChat))
        assertEquals(compact, tooLong())
        assertEquals(compact, tooLong("codex"))
        assertEquals(compact, tooLong(workspace = workspace(WorkspaceState.Stopped)))
        assertEquals(new, tooLong("cursor"))
        assertEquals(new, tooLong("grok"))
        assertEquals(new, tooLong(workspace = workspace { copy(canExecute = true) }), "several people can write")
        assertEquals(new, tooLong(workspace = null))
        val message = "Codex: Codex ran out of room in the model's context window."
        val codex =
            facts {
                prompt("u7", "failed", "max_turn_requests", agent = "codex")
                failure(message = message, code = "contextWindowExceeded")
            }
        assertEquals(compact, trouble(codex))
    }

    @Test
    fun `once room is made the message can go again`() {
        val later = START + 90_000
        val compact = Trouble.TooLong("u7", true, listOf(Action.Compact))
        assertNull(tooLong { tool("compaction", "in_progress", at = later) }, "the chat shows that by itself")
        assertEquals(stopped(), tooLong { tool("compaction", at = later) })
        assertEquals(compact.copy(failed = true), tooLong { tool("compaction", "failed", at = later) })
        assertEquals(compact, tooLong { tool("compaction") }, "the agent tried before it gave up")
        val asleep = workspace(WorkspaceState.Stopped)
        assertEquals(compact, tooLong(workspace = asleep) { tool("compaction", "in_progress", at = later) })
        val failure =
            facts {
                prompt("u7", "failed", agent = "codex", endedAt = null).failure(code = "contextWindowExceeded")
                tool("compaction", at = later)
            }
        assertEquals(stopped(), trouble(failure))
    }

    @Test
    fun `an answer that was cut off can be continued`() {
        val expected = Trouble.CutOff("u7", listOf(Action.Continue))
        assertEquals(
            expected,
            trouble(facts { prompt("u7", stopReason = "max_tokens").answer("The preview of the desi") }),
        )
        assertEquals(expected, trouble(facts { prompt("u7", stopReason = "budget_exhausted").answer() }))
        for (reason in listOf("end_turn", "refusal", "max_turn_requests", "out_of_cookies")) {
            assertNull(trouble(facts { prompt("u7", stopReason = reason).answer() }), reason)
        }
    }

    private fun cancelled(cause: TurnEnd.CancelCause?) =
        end("u7", TurnEnd.State.Cancelled).copy(cancelCause = cause?.let { ServerValue.Known(it) })

    @Test
    fun `a workspace that fell asleep or stopped answering lets the agent go on`() {
        val asleep = Trouble.FellAsleep("u7", listOf(Action.Continue))
        val silent = Trouble.StoppedAnswering("u7", listOf(Action.Continue))
        assertEquals(asleep, ended(cancelled(TurnEnd.CancelCause.Sleep), "cancelled"))
        assertEquals(asleep, ended(cancelled(TurnEnd.CancelCause.Sleep)), "the machine had no time to write it down")
        assertEquals(silent, ended(cancelled(TurnEnd.CancelCause.SilentMachine)))
        val waited = cancelled(TurnEnd.CancelCause.Sleep).copy(messageId = "u8")
        assertEquals(Trouble.FellAsleep("u8", listOf(Action.TryAgain)), ended(waited, "completed"))
        assertEquals(
            Trouble.StoppedAnswering("u8", listOf(Action.TryAgain)),
            ended(waited.copy(cancelCause = ServerValue.Known(TurnEnd.CancelCause.SilentMachine)), "completed"),
        )
    }

    @Test
    fun `a turn in a sleeping workspace fell asleep, though the server doesn't say why yet`() {
        val running = end("u7", TurnEnd.State.Accepted)
        val expected = Trouble.FellAsleep("u7", listOf(Action.Continue))

        fun asleep(
            live: LiveState?,
            state: WorkspaceState = WorkspaceState.Stopped,
            here: Set<String> = emptySet(),
            end: TurnEnd = running,
        ) = ended(end, change = { copy(live = live, workspace = workspace(state), stoppedHere = here) })

        assertEquals(expected, asleep(LiveState.Stopping))
        assertEquals(expected, asleep(null))
        assertEquals(expected, asleep(null, end = running.copy(state = ServerValue.Known(TurnEnd.State.Dispatching))))
        val unseen = asleep(null, end = running.copy(messageId = "u8"))
        assertEquals(Trouble.FellAsleep("u8", listOf(Action.TryAgain)), unseen)

        assertNull(asleep(LiveState.Working), "one of both is old")
        assertNull(asleep(LiveState.Idle), "the turn is over, and the cause comes")
        assertNull(asleep(LiveState.Stopping, WorkspaceState.Stopping), "the end may still be written")
        assertNull(asleep(LiveState.Stopping, WorkspaceState.Running))
        assertNull(asleep(null, here = setOf("u7")), "this phone stopped it")
        assertNull(asleep(null, end = running.copy(state = ServerValue.Known(TurnEnd.State.Queued))))
        assertNull(asleep(null, end = running.copy(state = ServerValue.Unknown("deferred"))))
    }

    @Test
    fun `what a person stopped is no trouble`() {
        assertNull(ended(cancelled(TurnEnd.CancelCause.Person), "cancelled"))
        assertNull(ended(cancelled(null), "cancelled"))
        assertNull(ended(cancelled(null)))
        assertNull(trouble(facts { prompt("u7", "cancelled", "cancelled") }), "the cause was not read yet")
        assertNull(ended(end("u7", TurnEnd.State.Interrupted), "cancelled"))
    }

    @Test
    fun `a cause of a newer server is the plain card`() {
        assertEquals(stopped(), ended(cancelled(null).copy(cancelCause = ServerValue.Unknown("moved")), "cancelled"))
    }

    private fun broken(
        state: WorkspaceState = WorkspaceState.Failed,
        code: String? = "worker_boot_timeout",
        isRecoverable: Boolean = false,
        vararg ends: TurnEnd,
    ) = trouble(
        facts { prompt("u7").answer() }.copy(
            workspace = workspace(state) { copy(errorCode = code) },
            isRecoverable = isRecoverable,
            ends = ends.toList(),
        ),
    )

    @Test
    fun `a workspace that didn't start offers only what can work`() {
        assertEquals(Trouble.DidNotStart(true, null, listOf(Action.Recover)), broken(isRecoverable = true))
        assertEquals(Trouble.DidNotStart(false, null, emptyList()), broken())
        assertEquals(Trouble.DidNotStart(false, null, emptyList()), broken(code = null))
        for (code in listOf("checkpoint_restore_failed", "execution_first_boot_failed")) {
            assertEquals(Trouble.DidNotStart(true, null, listOf(Action.Start)), broken(code = code), code)
        }
    }

    @Test
    fun `the message that a failed start ended has to be sent again, one that waits doesn't`() {
        val ended = end("u8", TurnEnd.State.Cancelled).copy(startFailed = true)
        val waits = end("u8", TurnEnd.State.Queued)
        assertEquals("u8", assertIs<Trouble.DidNotStart>(broken(isRecoverable = true, ends = arrayOf(ended))).unsentId)
        assertNull(assertIs<Trouble.DidNotStart>(broken(isRecoverable = true, ends = arrayOf(waits))).unsentId)
        val again = Trouble.DidNotStart(true, "u8", listOf(Action.TryAgain))
        assertEquals(again, broken(WorkspaceState.Stopped, null, ends = arrayOf(ended)), "sending starts it")
        assertEquals(again, trouble(TroubleFacts(ME, ends = listOf(ended))), "nothing else is known")
    }

    @Test
    fun `a message that still waits in a workspace that went back to sleep needs a start`() {
        fun waiting(
            acceptedAt: String?,
            state: TurnEnd.State = TurnEnd.State.Queued,
        ): Trouble? {
            val end = end("u8", state).copy(acceptedAt = acceptedAt?.let(Instant::parse))
            return broken(WorkspaceState.Stopped, null, ends = arrayOf(end))
        }

        val expected = Trouble.DidNotStart(true, null, listOf(Action.Start))
        assertEquals(expected, waiting("2026-12-26T13:50:00Z"))
        assertEquals(expected, waiting("2026-12-26T13:50:00Z", TurnEnd.State.Inboxed))
        assertNull(waiting("2026-12-26T14:00:01Z"), "what is known of the workspace is from before")
        assertNull(waiting(null))
        assertNull(waiting("2026-12-26T13:50:00Z", TurnEnd.State.Completed))
    }

    @Test
    fun `a tool that needs a sign-in is named and can be put away`() {
        val expected =
            Trouble.ToolSignIn(LINEAR, "Linear", false, "tool:$LINEAR", listOf(Action.SignIn, Action.Dismiss))
        val facts = facts { prompt("u7", "running").signIn("mcp-tool-call").answer() }.copy(live = LiveState.Working)
        assertEquals(expected, trouble(facts))
        assertNull(trouble(facts.copy(dismissed = setOf(expected.key))))
        assertEquals(expected, trouble(facts { prompt("u7").signIn("mcp-tool-call").answer() }), "for the next message")
        val cloud = """{"source":"mcp","serverId":"$LINEAR","reason":"sign-in-required"}"""
        val message = "This MCP server requires sign-in. Connect the server to continue."
        val unnamed = facts { prompt("u7").warning("mcp-tool-call", message, cloud) }
        assertEquals(expected.copy(tool = null), trouble(unnamed))
    }

    @Test
    fun `an agent waits for a tool until it goes on or ends`() {
        fun waiting(
            live: LiveState?,
            after: TroubledChat.() -> Unit = {},
        ) = trouble(facts { prompt("u7", "running").signIn("mcp-sign-in-wait").after() }.copy(live = live))

        val expected =
            Trouble.ToolSignIn(LINEAR, "Linear", true, "tool:$LINEAR:wait", listOf(Action.SignIn, Action.Dismiss))
        assertEquals(expected, waiting(LiveState.Working))
        assertEquals(expected, waiting(LiveState.Waiting))
        assertEquals(expected, waiting(LiveState.Working) { prompt("u8", status = null, steers = "u7") })
        assertEquals(expected, waiting(LiveState.Working) { answer(extra = ""","parentToolId":"task-1"""") })
        assertNull(waiting(LiveState.Working) { answer("Found 3 issues.") })
        assertNull(waiting(LiveState.Working) { tool(extra = "") })
        assertNull(waiting(LiveState.Working) { row("t", "thinking", """{"text":"Hm."}""") })
        for (live in listOf(LiveState.Stopping, LiveState.Idle, null)) assertNull(waiting(live), "$live")
    }

    @Test
    fun `of several tools the one the agent waits for comes first, then the oldest`() {
        val facts =
            facts {
                prompt("u7", "running")
                signIn("mcp-tool-call", SENTRY, "Sentry").signIn("mcp-tool-call").signIn("mcp-sign-in-wait")
            }.copy(live = LiveState.Working)

        fun next(vararg dismissed: String) =
            (trouble(facts.copy(dismissed = dismissed.toSet())) as Trouble.ToolSignIn?)?.let { it.tool to it.isWaiting }
        assertEquals("Linear" to true, next())
        assertEquals("Sentry" to false, next("tool:$LINEAR:wait"), "not the same tool once more")
        assertNull(next("tool:$LINEAR:wait", "tool:$SENTRY"))
        assertEquals("Linear" to true, next("tool:$LINEAR"), "a later wait is news")
    }

    @Test
    fun `other problems of a tool are no sign-in`() {
        for (reason in listOf("sign-in-refused", "server-error", "unreachable", "removed", "bored")) {
            assertNull(trouble(facts { prompt("u7").signIn("mcp-tool-call", reason = reason) }), reason)
        }
        assertNull(trouble(facts { prompt("u7").signIn("mcp-removed") }))
        assertNull(trouble(facts { prompt("u7").signIn("mcp_startup_status") }), "it was not used yet")
        val old = facts { prompt("u6").signIn("mcp-tool-call").prompt("u7").answer() }
        assertNull(trouble(old), "the next message ends it")
    }

    @Test
    fun `lost work stays until it is put away, and new losses show again`() {
        fun lost(
            json: String,
            vararg dismissed: String,
        ) = trouble(
            facts { prompt("u7").answer() }
                .copy(lostWork = WireJson.decodeFromString<LostWork>(json), dismissed = dismissed.toSet()),
        )

        val json = """{"restored":"none","stoppedAt":"2026-12-24T18:20:00.000Z"}"""
        val key = "lost:2026-12-24T18:20:00.000Z"
        val expected =
            Trouble.WorkLost(
                ServerValue.Known(LostWork.Restored.Nothing),
                Instant.parse("2026-12-24T18:20:00Z"),
                key,
                listOf(Action.Dismiss),
            )
        assertEquals(expected, lost(json))
        assertNull(lost(json, key))
        assertIs<Trouble.WorkLost>(lost(json.replace("24T", "25T"), key))
        val backup = lost("""{"restored":"earlier","stoppedAt":"yesterday"}""")
        assertEquals(ServerValue.Known(LostWork.Restored.Earlier), assertIs<Trouble.WorkLost>(backup).restored)
        assertNull(backup.stoppedAt)
        val future = lost("""{"restored":"half"}""")
        assertEquals(ServerValue.Unknown("half"), assertIs<Trouble.WorkLost>(future).restored)
    }

    @Test
    fun `cloud that is off has nothing to press`() {
        val off = trouble(facts { prompt("u7", "failed") }.copy(isCloudOff = true))
        assertEquals(Trouble.CloudIsOff, off)
        assertEquals(emptyList(), off?.actions)
    }

    @Test
    fun `someone who only reads sees what is wrong but no button that needs to write`() {
        val reads: TroubleFacts.() -> TroubleFacts = {
            copy(
                workspace = workspace { copy(creatorUserId = "maya", canExecute = false, readOnly = true) },
                availableAgents = setOf(AgentId.Claude),
            )
        }
        assertEquals(stopped().copy(actions = emptyList()), failed(null, change = reads))
        for (reason in listOf(
            "auth-required",
            "rate-limited",
            "model-unavailable",
            "session-expired",
            "creator-required",
        )) {
            assertEquals(emptyList(), failed(provider(reason), change = reads)?.actions, reason)
        }
        val sleep = ended(cancelled(TurnEnd.CancelCause.Sleep), change = reads)
        assertEquals(Trouble.FellAsleep("u7", emptyList()), sleep)
        assertNull(trouble(facts { prompt("u7").signIn("mcp-tool-call") }.reads()), "it isn't theirs to connect")
    }
}
